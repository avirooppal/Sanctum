import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Bot, IModelProvider, ProviderId } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import {
  RoutineEngine,
  RoutineWebhookServer,
  computeMissedOccurrences,
  computeNextRun,
  createRoutineTool,
  type IPowerMonitor,
  type IWakeLockProvider,
} from '@sanctum/core/routines';

class FakeClock {
  private currentMs: number;

  constructor(initialIso: string) {
    this.currentMs = Date.parse(initialIso);
  }

  public now = (): Date => new Date(this.currentMs);

  public set(iso: string): void {
    this.currentMs = Date.parse(iso);
  }

  public advanceMs(ms: number): void {
    this.currentMs += ms;
  }

  public advanceMinutes(minutes: number): void {
    this.currentMs += minutes * 60_000;
  }

  public advanceHours(hours: number): void {
    this.currentMs += hours * 3_600_000;
  }
}

class FakePowerMonitor implements IPowerMonitor {
  public onAc: boolean;

  constructor(onAc = true) {
    this.onAc = onAc;
  }

  public async isOnAcPower(): Promise<boolean> {
    return this.onAc;
  }
}

class FakeWakeLockProvider implements IWakeLockProvider {
  public held = false;
  public acquireCount = 0;
  public releaseCount = 0;

  public async acquire(): Promise<void> {
    if (!this.held) {
      this.held = true;
      this.acquireCount += 1;
    }
  }

  public async release(): Promise<void> {
    if (this.held) {
      this.held = false;
      this.releaseCount += 1;
    }
  }

  public isHeld(): boolean {
    return this.held;
  }
}

function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

interface TestContext {
  tmpDir: string;
  clock: FakeClock;
  powerMonitor: FakePowerMonitor;
  wakeLock: FakeWakeLockProvider;
  mockProvider: MockModelProvider;
  harness: AgentHarness;
  engine: RoutineEngine;
  bot: Bot;
  cleanup: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function createTestContext(options?: {
  initialIso?: string;
  onAc?: boolean;
  autonomyLevel?: Bot['autonomyLevel'];
  tools?: HarnessTool[];
}): TestContext {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t05-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditLog = new AuditLog({
    auditPath: path.join(tmpDir, 'audit.jsonl'),
    headPath: path.join(tmpDir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });
  const mockProvider = new MockModelProvider();
  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    tools: options?.tools,
  });

  const clock = new FakeClock(options?.initialIso ?? '2026-12-07T08:00:00.000Z'); // Monday
  const powerMonitor = new FakePowerMonitor(options?.onAc ?? true);
  const wakeLock = new FakeWakeLockProvider();

  const engine = new RoutineEngine({
    db,
    harness,
    auditLog,
    powerMonitor,
    wakeLockProvider: wakeLock,
    now: clock.now,
  });

  const bot = harness.createBot({
    name: 'Nova',
    job: 'Automates scheduled checks',
    instructions: 'Run routines reliably.',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: options?.autonomyLevel ?? 'auto_read_only',
  });

  const cleanup = async () => {
    await engine.shutdown();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);

  return {
    tmpDir,
    clock,
    powerMonitor,
    wakeLock,
    mockProvider,
    harness,
    engine,
    bot,
    cleanup,
  };
}

describe('T-05: Routines Engine (Schedules, AC Wake-Lock, 12h Catch-Up & Local Webhooks)', () => {
  it('supports all 6 trigger types (once, daily_weekdays, interval_window, cron, app_event, webhook)', async () => {
    // 2026-12-04 is a Friday
    const ctx = createTestContext({ initialIso: '2026-12-04T08:00:00.000Z' });

    // 1. once
    const onceRoutine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'One-off check',
      prompt: 'Run one-off check',
      triggerType: 'once',
      schedule: { runAt: '2026-12-04T08:30:00.000Z' },
    });
    expect(onceRoutine.nextRunAt).toBe('2026-12-04T08:30:00.000Z');

    ctx.clock.set('2026-12-04T08:30:00.000Z');
    const onceTick = await ctx.engine.tick();
    expect(onceTick.executed).toHaveLength(1);
    expect(onceTick.executed[0]!.routine.id).toBe(onceRoutine.id);
    await onceTick.executed[0]!.runHandle.done;

    const onceAfter = ctx.engine.getById(onceRoutine.id)!;
    expect(onceAfter.nextRunAt).toBeNull();
    expect(ctx.engine.listRuns(onceRoutine.id)[0]!.outcome).toBe('completed');

    // 2. daily_weekdays (Mon-Fri 09:00 UTC): Friday 09:00 -> next is Monday 09:00 (skips Sat/Sun)
    const weekdayRoutine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Weekday standup',
      prompt: 'Prepare weekday standup',
      triggerType: 'daily_weekdays',
      schedule: { days: [1, 2, 3, 4, 5], hour: 9, minute: 0 },
    });
    expect(weekdayRoutine.nextRunAt).toBe('2026-12-04T09:00:00.000Z');

    ctx.clock.set('2026-12-04T09:00:00.000Z');
    const weekdayTick = await ctx.engine.tick();
    expect(weekdayTick.executed).toHaveLength(1);
    await weekdayTick.executed[0]!.runHandle.done;
    // Monday 2026-12-07T09:00:00.000Z (skips Sat Dec 5 & Sun Dec 6)
    expect(ctx.engine.getById(weekdayRoutine.id)!.nextRunAt).toBe('2026-12-07T09:00:00.000Z');

    // 3. interval_window (every 30 min strictly inside 10:00..11:00 UTC)
    const windowRoutine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Market pulse',
      prompt: 'Check market pulse',
      triggerType: 'interval_window',
      schedule: { intervalMinutes: 30, windowStart: '10:00', windowEnd: '11:00' },
    });
    expect(windowRoutine.nextRunAt).toBe('2026-12-04T10:00:00.000Z');

    ctx.clock.set('2026-12-04T10:00:00.000Z');
    const w1 = await ctx.engine.tick();
    await w1.executed[0]!.runHandle.done;
    expect(ctx.engine.getById(windowRoutine.id)!.nextRunAt).toBe('2026-12-04T10:30:00.000Z');

    ctx.clock.set('2026-12-04T10:30:00.000Z');
    const w2 = await ctx.engine.tick();
    await w2.executed[0]!.runHandle.done;
    expect(ctx.engine.getById(windowRoutine.id)!.nextRunAt).toBe('2026-12-04T11:00:00.000Z');

    ctx.clock.set('2026-12-04T11:00:00.000Z');
    const w3 = await ctx.engine.tick();
    await w3.executed[0]!.runHandle.done;
    // Jumps to next day's windowStart 10:00
    expect(ctx.engine.getById(windowRoutine.id)!.nextRunAt).toBe('2026-12-05T10:00:00.000Z');

    // 4. cron (5-field: ranges, steps, lists -> 15 12 * * 1-5)
    const cronRoutine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Cron digest',
      prompt: 'Generate cron digest',
      triggerType: 'cron',
      schedule: { expression: '15 12 * * 1-5' },
    });
    expect(cronRoutine.nextRunAt).toBe('2026-12-04T12:15:00.000Z');

    ctx.clock.set('2026-12-04T12:15:00.000Z');
    const cronTick = await ctx.engine.tick();
    expect(cronTick.executed).toHaveLength(1);
    expect(cronTick.executed[0]!.routine.id).toBe(cronRoutine.id);
    await cronTick.executed[0]!.runHandle.done;
    expect(ctx.engine.getById(cronRoutine.id)!.nextRunAt).toBe('2026-12-07T12:15:00.000Z');

    // Verify cron step & list syntax directly
    expect(
      computeNextRun('cron', { expression: '*/15 14,16 * * *' }, new Date('2026-12-04T14:00:00.000Z')),
    ).toBe('2026-12-04T14:15:00.000Z');

    // 5. app_event (next_run_at = null; matches eventName + filter)
    const eventRoutine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Issue triage',
      prompt: 'Triage urgent issue',
      triggerType: 'app_event',
      schedule: { eventName: 'linear.issue.created', filter: { priority: 'urgent' } },
    });
    expect(eventRoutine.nextRunAt).toBeNull();

    // Non-matching filter -> does not fire
    const noMatch = await ctx.engine.emitAppEvent('linear.issue.created', { priority: 'low' });
    expect(noMatch).toHaveLength(0);

    // Matching filter -> fires
    const matched = await ctx.engine.emitAppEvent('linear.issue.created', {
      priority: 'urgent',
      issueId: 'LIN-42',
    });
    expect(matched).toHaveLength(1);
    expect(matched[0]!.routine.id).toBe(eventRoutine.id);
    await matched[0]!.runHandle.done;

    // 6. webhook (127.0.0.1 HTTP server + timing-safe bearer token)
    const webhookRoutine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Price alert hook',
      prompt: 'Analyze price drop payload',
      triggerType: 'webhook',
      schedule: { path: '/hooks/price-drop' },
    });
    expect(webhookRoutine.nextRunAt).toBeNull();
    const webhookSchedule = JSON.parse(webhookRoutine.scheduleJson) as {
      path: string;
      bearerToken: string;
    };
    expect(webhookSchedule.bearerToken.length).toBeGreaterThanOrEqual(32);

    const webhookServer = new RoutineWebhookServer(ctx.engine);
    const addr = await webhookServer.start(0);
    cleanups.push(() => webhookServer.stop());
    expect(addr.host).toBe('127.0.0.1');

    // Missing token -> 401
    const resMissing = await postJson(`${addr.url}/hooks/price-drop`, { sku: 'A1' });
    expect(resMissing.status).toBe(401);

    // Wrong token -> 401
    const resWrong = await postJson(
      `${addr.url}/hooks/price-drop`,
      { sku: 'A1' },
      { Authorization: 'Bearer wrong-token' },
    );
    expect(resWrong.status).toBe(401);

    // Valid token -> 202 and run is tainted with untrusted webhook payload
    const resValid = await postJson(
      `${addr.url}/hooks/price-drop`,
      { sku: 'A1', price: 19.99 },
      { Authorization: `Bearer ${webhookSchedule.bearerToken}` },
    );
    expect(resValid.status).toBe(202);
    expect(resValid.json.ok).toBe(true);
    const runId = resValid.json.runId as string;
    expect(runId).toBeTruthy();

    // Verify run is marked tainted and payload wrapped in untrusted delimiter
    const webhookRun = ctx.harness.getRun(runId)!;
    expect(webhookRun.triggerKind).toBe('webhook');
    expect(webhookRun.tainted).toBe(true);
    const threadMessages = ctx.harness.listMessages(webhookRun.threadId);
    const lastUserMsg = [...threadMessages].reverse().find((m) => m.senderType === 'user');
    expect(lastUserMsg?.contentMd).toContain('<untrusted_web_content');
  });

  it('coalesces <=12h missed runs into 1 [Catch-up] execution and logs skipped_missed for >12h misses', async () => {
    const ctx = createTestContext({ initialIso: '2026-12-07T08:00:00.000Z' });

    // Hourly routine starting at 09:00 (will miss 09:00, 10:00, 11:00, 12:00, 13:00 -> 5 runs within 6h)
    const hourlyRoutine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Hourly status',
      prompt: 'Check system status',
      triggerType: 'cron',
      schedule: { expression: '0 * * * *' },
      catchupLimitHours: 12,
    });
    expect(hourlyRoutine.nextRunAt).toBe('2026-12-07T09:00:00.000Z');

    // Verify missed calculation sees all 5 missed hourly slots
    const missed = computeMissedOccurrences(
      'cron',
      hourlyRoutine.scheduleJson,
      new Date('2026-12-07T08:59:59.000Z'),
      new Date('2026-12-07T13:30:00.000Z'),
    );
    expect(missed).toHaveLength(5);

    // Jump clock forward 5.5 hours (machine wakes at 13:30)
    ctx.clock.set('2026-12-07T13:30:00.000Z');
    const resumeSummary = await ctx.engine.onSystemResume();

    // Coalesced into AT MOST 1 execution tagged [Catch-up]
    expect(resumeSummary.executed).toHaveLength(1);
    expect(resumeSummary.skippedMissed).toHaveLength(0);
    const exec = resumeSummary.executed[0]!;
    const completedRun = await exec.runHandle.done;
    expect(completedRun.triggerKind).toBe('catchup');
    expect(completedRun.status).toBe('completed');

    // Prompt was prefixed with "[Catch-up] "
    const msgs = ctx.harness.listMessages(completedRun.threadId);
    const catchupUserMsg = [...msgs].reverse().find((m) => m.senderType === 'user');
    expect(catchupUserMsg?.contentMd).toBe('[Catch-up] Check system status');

    // Routine run outcome is catchup_completed and next_run_at advanced to 14:00
    const hourlyRuns = ctx.engine.listRuns(hourlyRoutine.id);
    expect(hourlyRuns).toHaveLength(1);
    expect(hourlyRuns[0]!.outcome).toBe('catchup_completed');
    expect(ctx.engine.getById(hourlyRoutine.id)!.nextRunAt).toBe('2026-12-07T14:00:00.000Z');

    // Now test > 12h missed run -> must log skipped_missed and NOT execute
    const dailyRoutine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Morning brief',
      prompt: 'Summarize morning news',
      triggerType: 'daily_weekdays',
      schedule: { days: [1, 2, 3, 4, 5], hour: 14, minute: 0 },
      catchupLimitHours: 12,
    });
    expect(dailyRoutine.nextRunAt).toBe('2026-12-07T14:00:00.000Z');

    // Disable hourly so only daily is evaluated
    ctx.engine.toggle(hourlyRoutine.id, false);

    // Jump clock to 13 hours after 14:00 -> 2026-12-08T03:00:00.000Z (Tuesday 03:00)
    ctx.clock.set('2026-12-08T03:00:00.000Z');
    const staleSummary = await ctx.engine.onSystemResume();

    expect(staleSummary.executed).toHaveLength(0);
    expect(staleSummary.skippedMissed).toHaveLength(1);
    expect(staleSummary.skippedMissed[0]!.routineId).toBe(dailyRoutine.id);
    expect(staleSummary.skippedMissed[0]!.outcome).toBe('skipped_missed');
    expect(staleSummary.skippedMissed[0]!.runId).toBeNull();
    // Next run advanced to Tuesday 14:00
    expect(ctx.engine.getById(dailyRoutine.id)!.nextRunAt).toBe('2026-12-08T14:00:00.000Z');
  });

  it('enforces AC-only wake-lock guard (5 min pre-run on AC, never on battery, releases on battery drop & finish)', async () => {
    const ctx = createTestContext({
      initialIso: '2026-12-07T09:45:00.000Z',
      onAc: true,
    });

    const routine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Keep-awake backup',
      prompt: 'Run backup',
      triggerType: 'once',
      schedule: { runAt: '2026-12-07T10:00:00.000Z' },
      keepAwakeAc: true,
    });

    // 10 minutes before due time (09:50): NOT acquired
    ctx.clock.set('2026-12-07T09:50:00.000Z');
    const t1 = await ctx.engine.tick();
    expect(t1.wakeLock.held).toBe(false);
    expect(ctx.wakeLock.isHeld()).toBe(false);
    expect(ctx.wakeLock.acquireCount).toBe(0);

    // 5 minutes before due time (09:55) on BATTERY: NEVER acquired
    ctx.powerMonitor.onAc = false;
    ctx.clock.set('2026-12-07T09:55:00.000Z');
    const t2 = await ctx.engine.tick();
    expect(t2.wakeLock.held).toBe(false);
    expect(t2.wakeLock.reason).toBe('skipped_battery');
    expect(ctx.wakeLock.acquireCount).toBe(0);

    // Plug in AC at 09:56 (4 min before due): ACQUIRED
    ctx.powerMonitor.onAc = true;
    ctx.clock.set('2026-12-07T09:56:00.000Z');
    const t3 = await ctx.engine.tick();
    expect(t3.wakeLock.held).toBe(true);
    expect(t3.wakeLock.reason).toBe('acquired_pre_run');
    expect(ctx.wakeLock.acquireCount).toBe(1);

    // Drop to battery at 09:57: RELEASED immediately
    ctx.powerMonitor.onAc = false;
    ctx.clock.set('2026-12-07T09:57:00.000Z');
    const t4 = await ctx.engine.tick();
    expect(t4.wakeLock.held).toBe(false);
    expect(t4.wakeLock.reason).toBe('released_battery');
    expect(ctx.wakeLock.releaseCount).toBe(1);

    // Plug AC back in at 09:58 -> re-acquired; then run at 10:00 and finish -> released
    ctx.powerMonitor.onAc = true;
    ctx.clock.set('2026-12-07T09:58:00.000Z');
    await ctx.engine.tick();
    expect(ctx.wakeLock.isHeld()).toBe(true);

    ctx.clock.set('2026-12-07T10:00:00.000Z');
    const tRun = await ctx.engine.tick();
    expect(tRun.executed).toHaveLength(1);
    await tRun.executed[0]!.runHandle.done;

    // Allow microtask finally() wake-lock release to settle
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.wakeLock.isHeld()).toBe(false);
    expect(ctx.engine.getById(routine.id)!.nextRunAt).toBeNull();
  });

  it('auto-cancels unattended routine approvals after 24 hours (expired, stopped, expired_unanswered)', async () => {
    const riskyTool: HarnessTool = {
      name: 'delete_temp_files',
      description: 'Delete temporary files',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      zodSchema: z.object({ path: z.string().min(1) }),
      riskClass: 'delete', // Always-Ask floor
      execute: async () => 'deleted',
    };

    const ctx = createTestContext({
      initialIso: '2026-12-07T09:00:00.000Z',
      tools: [riskyTool],
    });

    // Script MockModelProvider to call the risky tool
    ctx.mockProvider.enqueueTurn({
      content: '',
      toolCalls: [{ id: 'call_del_1', name: 'delete_temp_files', arguments: { path: '/tmp/a' } }],
      finishReason: 'tool_calls',
    });

    const routine = ctx.engine.upsert({
      botId: ctx.bot.id,
      name: 'Nightly cleanup',
      prompt: 'Clean temp files',
      triggerType: 'once',
      schedule: { runAt: '2026-12-07T10:00:00.000Z' },
    });

    ctx.clock.set('2026-12-07T10:00:00.000Z');
    const tickRun = await ctx.engine.tick();
    expect(tickRun.executed).toHaveLength(1);
    const { routineRun, runHandle } = tickRun.executed[0]!;

    // Wait briefly for AgentHarness to reach waiting_approval
    for (let i = 0; i < 30; i++) {
      if (ctx.harness.getRun(runHandle.run.id)?.status === 'waiting_approval') break;
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(ctx.harness.getRun(runHandle.run.id)?.status).toBe('waiting_approval');
    const pending = ctx.harness.listPendingApprovals(ctx.bot.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.expiresAt).toBe('2026-12-08T10:00:00.000Z');

    // At +23h: still pending
    ctx.clock.advanceHours(23);
    const t23 = await ctx.engine.tick();
    expect(t23.expiredApprovalIds).toHaveLength(0);
    expect(ctx.harness.getApproval(pending[0]!.id)!.status).toBe('pending');
    expect(ctx.harness.getRun(runHandle.run.id)!.status).toBe('waiting_approval');

    // At +24h: approval expired, run stopped, routine_run marked expired_unanswered
    ctx.clock.advanceHours(1);
    const t24 = await ctx.engine.tick();
    expect(t24.expiredApprovalIds).toEqual([pending[0]!.id]);

    const finalRun = await runHandle.done;
    expect(finalRun.status).toBe('stopped');
    expect(ctx.harness.getApproval(pending[0]!.id)!.status).toBe('expired');
    expect(ctx.harness.getRun(runHandle.run.id)!.status).toBe('stopped');
    expect(ctx.engine.repos.routineRuns.getById(routineRun.id)!.outcome).toBe('expired_unanswered');
    expect(ctx.harness.getBot(ctx.bot.id)!.status).toBe('idle');
    expect(ctx.engine.getById(routine.id)!.nextRunAt).toBeNull();
  });

  it('registers create_routine chat tool and persists routines created by a bot', async () => {
    const ctx = createTestContext({
      initialIso: '2026-12-07T08:00:00.000Z',
      autonomyLevel: 'full_access',
    });

    const tool = createRoutineTool(ctx.engine);
    expect(tool.riskClass).toBe('routine_create');
    ctx.harness.registerTool(tool);

    // Verify tainted run STILL forces approval for routine_create
    const taintedDecision = ctx.harness.securityGate.evaluateCall({
      autonomyLevel: 'full_access',
      allowSendAsUser: true,
      runTainted: true,
      riskClass: tool.riskClass,
      toolName: tool.name,
      args: { name: 'Injected' },
    });
    expect(taintedDecision.decision).toBe('ask');

    // Enqueue model turn calling create_routine, then final reply
    ctx.mockProvider.enqueueTurn({
      content: '',
      toolCalls: [
        {
          id: 'call_rtn_1',
          name: 'create_routine',
          arguments: {
            name: 'Weekday report',
            prompt: 'Send daily KPI report',
            triggerType: 'daily_weekdays',
            schedule: { days: [1, 2, 3, 4, 5], hour: 17, minute: 30 },
            keepAwakeAc: true,
          },
        },
      ],
      finishReason: 'tool_calls',
    });
    ctx.mockProvider.enqueueTurn({
      content: 'Created your Weekday report routine for 17:30 UTC on weekdays.',
      toolCalls: [],
      finishReason: 'stop',
    });

    const thread = ctx.harness.createThread({
      kind: 'direct',
      title: 'Nova',
      primaryBotId: ctx.bot.id,
    });

    const { runHandle } = await ctx.harness.sendUserMessage(
      thread.id,
      'Create a weekday report routine at 17:30 UTC',
    );
    const finished = await runHandle.done;
    expect(finished.status).toBe('completed');

    const routines = ctx.engine.listForBot(ctx.bot.id);
    expect(routines).toHaveLength(1);
    expect(routines[0]!.name).toBe('Weekday report');
    expect(routines[0]!.triggerType).toBe('daily_weekdays');
    expect(routines[0]!.keepAwakeAc).toBe(true);
    expect(routines[0]!.nextRunAt).toBe('2026-12-07T17:30:00.000Z');

    // Verify triggerNow, toggle, and delete
    const manualExec = await ctx.engine.triggerNow(routines[0]!.id);
    await manualExec.runHandle.done;
    expect(ctx.engine.listRuns(routines[0]!.id)).toHaveLength(1);

    const disabled = ctx.engine.toggle(routines[0]!.id, false);
    expect(disabled?.enabled).toBe(false);
    expect(disabled?.nextRunAt).toBeNull();

    expect(ctx.engine.delete(routines[0]!.id)).toBe(true);
    expect(ctx.engine.listForBot(ctx.bot.id)).toHaveLength(0);
  });
});
