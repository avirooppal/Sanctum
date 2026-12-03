import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  Routine,
  RoutineRun,
  RoutineRunOutcome,
  RoutineTriggerType,
  TriggerKind,
} from '@sanctum/contracts';
import { StorageError, StorageRepositories } from '../storage/index.js';
import type { AgentHarness, RunHandle } from '../harness/index.js';
import { type AuditLog, wrapUntrustedContent } from '../security/index.js';
import {
  computeMissedOccurrences,
  computeNextRun,
  normalizeWebhookPath,
  parseRoutineSchedule,
  type RoutineScheduleInput,
} from './schedule.js';
import {
  DEFAULT_WAKE_LOCK_LEAD_MINUTES,
  WakeLockGuard,
  WindowsPowerMonitor,
  WindowsWakeLockProvider,
  type IPowerMonitor,
  type IWakeLockProvider,
  type WakeLockEvaluationResult,
} from './wake-lock.js';

const HOUR_MS = 3_600_000;
const ON_TIME_GRACE_MS = 60_000;
export const DEFAULT_CATCHUP_LIMIT_HOURS = 12;
export const DEFAULT_APPROVAL_EXPIRY_HOURS = 24;

export interface UpsertRoutineInput {
  readonly id?: string;
  readonly botId: string;
  readonly name: string;
  readonly prompt: string;
  readonly triggerType: RoutineTriggerType;
  readonly schedule?: RoutineScheduleInput | Record<string, unknown>;
  readonly scheduleJson?: string;
  readonly keepAwakeAc?: boolean;
  readonly catchupLimitHours?: number;
  readonly enabled?: boolean;
}

export interface RoutineExecutionRequest {
  readonly routine: Routine;
  readonly prompt: string;
  readonly triggerKind: TriggerKind;
  readonly scheduledFor: string;
  readonly isCatchup: boolean;
  readonly taintRun: boolean;
}

export type RoutineRunExecutor = (req: RoutineExecutionRequest) => Promise<RunHandle>;

export interface RoutineExecutionResult {
  readonly routine: Routine;
  readonly routineRun: RoutineRun;
  readonly runHandle: RunHandle;
}

export interface WebhookDispatchResult {
  readonly status: 202 | 401 | 404;
  readonly routineRun?: RoutineRun;
  readonly runHandle?: RunHandle;
  readonly error?: string;
}

export interface TickSummary {
  readonly now: string;
  readonly executed: RoutineExecutionResult[];
  readonly skippedMissed: RoutineRun[];
  readonly expiredApprovalIds: string[];
  readonly wakeLock: WakeLockEvaluationResult;
}

export interface RoutineEngineOptions {
  readonly db: Database.Database;
  readonly harness?: AgentHarness;
  readonly runExecutor?: RoutineRunExecutor;
  readonly auditLog?: AuditLog;
  readonly powerMonitor?: IPowerMonitor;
  readonly wakeLockProvider?: IWakeLockProvider;
  readonly now?: () => Date;
  readonly approvalExpiryHours?: number;
  readonly wakeLockLeadMinutes?: number;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function matchesEventFilter(
  filter: Record<string, unknown> | undefined,
  payload: Record<string, unknown> | undefined,
): boolean {
  if (!filter) return true;
  if (!payload) return false;
  for (const [key, expected] of Object.entries(filter)) {
    if (payload[key] !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * Routines Engine (REQ-009, REQ-010, 03-architecture.md §2.4).
 *
 * Manages:
 * - All 6 trigger types (`once`, `daily_weekdays`, `interval_window`, `cron`, `app_event`, `webhook`)
 * - AC-only Windows wake-lock 5 minutes pre-run
 * - Sleep/wake 12-hour coalesced catch-up vs `skipped_missed`
 * - 24-hour unattended approval auto-cancel (`expired_unanswered`)
 */
export class RoutineEngine {
  public readonly repos: StorageRepositories;
  public readonly wakeLockGuard: WakeLockGuard;

  private readonly harness?: AgentHarness;
  private readonly runExecutor?: RoutineRunExecutor;
  private readonly auditLog?: AuditLog;
  private readonly nowFn: () => Date;
  private readonly approvalExpiryHours: number;

  private readonly activeRoutineRuns = new Map<string, { routineId: string; runId: string; keepAwakeAc: boolean }>();
  private readonly activeKeepAwakeRoutineIds = new Set<string>();
  private readonly expiredRunIds = new Set<string>();

  constructor(options: RoutineEngineOptions) {
    this.repos = new StorageRepositories(options.db);
    this.harness = options.harness;
    this.runExecutor = options.runExecutor;
    this.auditLog = options.auditLog ?? options.harness?.auditLog;
    this.nowFn = options.now ?? (() => new Date());
    this.approvalExpiryHours = options.approvalExpiryHours ?? DEFAULT_APPROVAL_EXPIRY_HOURS;

    const powerMonitor = options.powerMonitor ?? new WindowsPowerMonitor();
    const wakeLockProvider = options.wakeLockProvider ?? new WindowsWakeLockProvider();
    this.wakeLockGuard = new WakeLockGuard(
      powerMonitor,
      wakeLockProvider,
      options.wakeLockLeadMinutes ?? DEFAULT_WAKE_LOCK_LEAD_MINUTES,
    );
  }

  public now(): Date {
    return this.nowFn();
  }

  // --- CRUD ---

  public upsert(input: UpsertRoutineInput): Routine {
    const bot = this.repos.bots.getById(input.botId);
    if (!bot) {
      throw new StorageError('not_found', `Bot ${input.botId} not found.`);
    }

    const existing = input.id ? this.repos.routines.getById(input.id) : null;
    const rawScheduleObj = this.resolveScheduleObject(input, existing);
    const parsed = parseRoutineSchedule(input.triggerType, rawScheduleObj);
    const scheduleJson = JSON.stringify(parsed.schedule);

    const enabled = input.enabled ?? existing?.enabled ?? true;
    const keepAwakeAc = input.keepAwakeAc ?? existing?.keepAwakeAc ?? false;
    const catchupLimitHours =
      input.catchupLimitHours ?? existing?.catchupLimitHours ?? DEFAULT_CATCHUP_LIMIT_HOURS;

    const currentTime = this.now();
    const nextRunAt = enabled
      ? computeNextRun(input.triggerType, parsed.schedule as Record<string, unknown>, currentTime)
      : null;

    const saved = this.repos.routines.upsert({
      id: input.id,
      botId: input.botId,
      name: input.name.trim(),
      prompt: input.prompt.trim(),
      triggerType: input.triggerType,
      scheduleJson,
      keepAwakeAc,
      catchupLimitHours,
      enabled,
      nextRunAt,
      createdAt: currentTime.toISOString(),
    });

    this.auditLog?.append(
      'routine_upserted',
      {
        routineId: saved.id,
        name: saved.name,
        triggerType: saved.triggerType,
        enabled: saved.enabled,
        keepAwakeAc: saved.keepAwakeAc,
        catchupLimitHours: saved.catchupLimitHours,
        nextRunAt: saved.nextRunAt,
      },
      { botId: saved.botId },
    );

    return saved;
  }

  public getById(id: string): Routine | null {
    return this.repos.routines.getById(id);
  }

  public listForBot(botId: string): Routine[] {
    return this.repos.routines.listByBot(botId);
  }

  public listAll(): Routine[] {
    return this.repos.routines.listAll();
  }

  public listRuns(routineId: string, limit = 100): RoutineRun[] {
    return this.repos.routineRuns.listByRoutine(routineId, limit);
  }

  public toggle(id: string, enabled: boolean): Routine | null {
    const existing = this.repos.routines.getById(id);
    if (!existing) return null;

    const nextRunAt = enabled
      ? computeNextRun(existing.triggerType, existing.scheduleJson, this.now())
      : null;

    const updated = this.repos.routines.setEnabled(id, enabled, nextRunAt);
    if (updated) {
      this.auditLog?.append(
        'routine_toggled',
        { routineId: id, enabled, nextRunAt },
        { botId: updated.botId },
      );
    }
    return updated;
  }

  public delete(id: string): boolean {
    const existing = this.repos.routines.getById(id);
    const deleted = this.repos.routines.delete(id);
    if (deleted && existing) {
      this.auditLog?.append('routine_deleted', { routineId: id }, { botId: existing.botId });
    }
    return deleted;
  }

  // --- Direct, Event & Webhook Triggers ---

  public async triggerNow(id: string): Promise<RoutineExecutionResult> {
    const routine = this.repos.routines.getById(id);
    if (!routine) {
      throw new StorageError('not_found', `Routine ${id} not found.`);
    }
    const nowIso = this.now().toISOString();
    this.repos.routines.updateScheduleState(routine.id, { lastRunAt: nowIso });
    return this.executeRoutine(routine, {
      prompt: routine.prompt,
      triggerKind: 'routine',
      scheduledFor: nowIso,
      isCatchup: false,
      taintRun: false,
    });
  }

  public async emitAppEvent(
    eventName: string,
    payload?: Record<string, unknown>,
  ): Promise<RoutineExecutionResult[]> {
    const nowIso = this.now().toISOString();
    const enabledRoutines = this.repos.routines.listEnabled();
    const results: RoutineExecutionResult[] = [];

    for (const routine of enabledRoutines) {
      if (routine.triggerType !== 'app_event') continue;
      const parsed = parseRoutineSchedule('app_event', routine.scheduleJson);
      if (parsed.triggerType !== 'app_event') continue;
      if (parsed.schedule.eventName !== eventName) continue;
      if (!matchesEventFilter(parsed.schedule.filter, payload)) continue;

      const payloadSuffix = payload
        ? `\n\nEvent "${eventName}" payload:\n${wrapUntrustedContent('mcp', `app_event:${eventName}`, JSON.stringify(payload))}`
        : '';

      this.repos.routines.updateScheduleState(routine.id, { lastRunAt: nowIso });
      const res = await this.executeRoutine(routine, {
        prompt: `${routine.prompt}${payloadSuffix}`,
        triggerKind: 'routine',
        scheduledFor: nowIso,
        isCatchup: false,
        taintRun: payload !== undefined,
      });
      results.push(res);
    }

    return results;
  }

  public async handleWebhook(
    path: string,
    bearerToken: string,
    payload?: unknown,
  ): Promise<WebhookDispatchResult> {
    const normalizedPath = normalizeWebhookPath(path);
    const enabledWebhooks = this.repos.routines
      .listEnabled()
      .filter((r) => r.triggerType === 'webhook');

    const pathMatches: Array<{ routine: Routine; expectedToken: string }> = [];
    for (const routine of enabledWebhooks) {
      const parsed = parseRoutineSchedule('webhook', routine.scheduleJson);
      if (parsed.triggerType === 'webhook' && parsed.schedule.path === normalizedPath) {
        pathMatches.push({ routine, expectedToken: parsed.schedule.bearerToken });
      }
    }

    if (pathMatches.length === 0) {
      return { status: 404, error: `No enabled webhook routine registered for "${normalizedPath}".` };
    }

    if (!bearerToken) {
      return { status: 401, error: 'Missing Authorization Bearer token.' };
    }

    const matched = pathMatches.find((m) => timingSafeStringEqual(bearerToken, m.expectedToken));
    if (!matched) {
      return { status: 401, error: 'Invalid webhook bearer token.' };
    }

    const nowIso = this.now().toISOString();
    const payloadBlock =
      payload !== undefined
        ? `\n\nWebhook payload:\n${wrapUntrustedContent('web', `webhook:${normalizedPath}`, typeof payload === 'string' ? payload : JSON.stringify(payload))}`
        : '';

    this.repos.routines.updateScheduleState(matched.routine.id, { lastRunAt: nowIso });
    const exec = await this.executeRoutine(matched.routine, {
      prompt: `${matched.routine.prompt}${payloadBlock}`,
      triggerKind: 'webhook',
      scheduledFor: nowIso,
      isCatchup: false,
      taintRun: true,
    });

    return {
      status: 202,
      routineRun: exec.routineRun,
      runHandle: exec.runHandle,
    };
  }

  // --- Scheduler Tick & Sleep/Wake Catch-Up (REQ-010) ---

  public async onSystemResume(): Promise<TickSummary> {
    return this.runTick(true);
  }

  public async tick(): Promise<TickSummary> {
    return this.runTick(false);
  }

  public async shutdown(): Promise<void> {
    await this.wakeLockGuard.release();
  }

  private async runTick(isResume: boolean): Promise<TickSummary> {
    const currentTime = this.now();
    const nowMs = currentTime.getTime();
    const nowIso = currentTime.toISOString();

    // 1. Ensure any active routine run waiting for approval has expires_at set, then expire >= 24h
    const expiredApprovalIds = await this.processApprovalExpirations(currentTime);

    // 2. Evaluate all enabled scheduled routines whose next_run_at <= now
    const executed: RoutineExecutionResult[] = [];
    const skippedMissed: RoutineRun[] = [];
    const enabledRoutines = this.repos.routines.listEnabled();

    for (const routine of enabledRoutines) {
      if (
        routine.triggerType === 'app_event' ||
        routine.triggerType === 'webhook' ||
        !routine.nextRunAt
      ) {
        continue;
      }

      const dueMs = Date.parse(routine.nextRunAt);
      if (Number.isNaN(dueMs) || dueMs > nowMs) {
        continue;
      }

      // Compute all missed occurrences in [dueMs, nowMs]
      const missed = computeMissedOccurrences(
        routine.triggerType,
        routine.scheduleJson,
        new Date(dueMs - 1),
        currentTime,
      );
      const effectiveMissed = missed.length > 0 ? missed : [routine.nextRunAt];
      const latestMissedIso = effectiveMissed[effectiveMissed.length - 1]!;
      const latestMissedMs = Date.parse(latestMissedIso);

      // Compute next future run strictly after now
      const nextFutureRunAt = computeNextRun(
        routine.triggerType,
        routine.scheduleJson,
        currentTime,
      );

      const isOnTimeNormal =
        !isResume && effectiveMissed.length === 1 && nowMs - dueMs <= ON_TIME_GRACE_MS;

      if (isOnTimeNormal) {
        this.repos.routines.updateScheduleState(routine.id, {
          nextRunAt: nextFutureRunAt,
          lastRunAt: nowIso,
        });
        const result = await this.executeRoutine(routine, {
          prompt: routine.prompt,
          triggerKind: 'routine',
          scheduledFor: latestMissedIso,
          isCatchup: false,
          taintRun: false,
        });
        executed.push(result);
        continue;
      }

      // Missed / wake catch-up evaluation (REQ-010)
      const catchupLimitMs = routine.catchupLimitHours * HOUR_MS;
      const ageMs = Math.max(0, nowMs - latestMissedMs);

      if (catchupLimitMs > 0 && ageMs <= catchupLimitMs) {
        // Coalesce all missed occurrences into at most 1 [Catch-up] execution
        this.repos.routines.updateScheduleState(routine.id, {
          nextRunAt: nextFutureRunAt,
          lastRunAt: nowIso,
        });
        const result = await this.executeRoutine(routine, {
          prompt: `[Catch-up] ${routine.prompt}`,
          triggerKind: 'catchup',
          scheduledFor: latestMissedIso,
          isCatchup: true,
          taintRun: false,
        });
        executed.push(result);
      } else {
        // Missed age exceeds catchup_limit_hours -> do NOT execute, log skipped_missed, advance next_run_at
        this.repos.routines.updateScheduleState(routine.id, {
          nextRunAt: nextFutureRunAt,
        });
        const skipped = this.repos.routineRuns.create({
          routineId: routine.id,
          runId: null,
          scheduledFor: latestMissedIso,
          outcome: 'skipped_missed',
          createdAt: nowIso,
        });
        skippedMissed.push(skipped);

        this.repos.activityEvents.append({
          botId: routine.botId,
          kind: 'routine',
          summary: `Skipped missed routine "${routine.name}" (older than ${routine.catchupLimitHours}h catch-up limit).`,
          detailJson: JSON.stringify({
            routineId: routine.id,
            routineRunId: skipped.id,
            scheduledFor: latestMissedIso,
            missedCount: effectiveMissed.length,
            catchupLimitHours: routine.catchupLimitHours,
          }),
        });
        this.auditLog?.append(
          'routine_skipped_missed',
          {
            routineId: routine.id,
            routineRunId: skipped.id,
            scheduledFor: latestMissedIso,
            missedCount: effectiveMissed.length,
          },
          { botId: routine.botId },
        );
      }
    }

    // 3. Evaluate AC-only wake-lock guard
    const refreshedEnabled = this.repos.routines.listEnabled();
    const wakeLock = await this.wakeLockGuard.evaluate({
      now: currentTime,
      routines: refreshedEnabled,
      activeKeepAwakeRoutineIds: this.activeKeepAwakeRoutineIds,
    });

    return {
      now: nowIso,
      executed,
      skippedMissed,
      expiredApprovalIds,
      wakeLock,
    };
  }

  private async processApprovalExpirations(currentTime: Date): Promise<string[]> {
    const nowIso = currentTime.toISOString();
    const expiryIso = new Date(
      currentTime.getTime() + this.approvalExpiryHours * HOUR_MS,
    ).toISOString();

    // Defensive check: ensure all pending approvals belonging to active routine runs have expires_at
    for (const active of this.activeRoutineRuns.values()) {
      const approvals = this.repos.approvals.listByRun(active.runId);
      for (const approval of approvals) {
        if (approval.status === 'pending' && !approval.expiresAt) {
          this.repos.approvals.setExpiresAt(approval.id, expiryIso);
        }
      }
    }

    const expiredApprovals = this.repos.approvals.listExpiredPending(nowIso);
    const expiredIds: string[] = [];

    for (const approval of expiredApprovals) {
      this.repos.approvals.expire(approval.id, nowIso);
      this.expiredRunIds.add(approval.runId);
      expiredIds.push(approval.id);

      // Stop the run (in-memory via harness if running, and in SQLite)
      if (this.harness) {
        await this.harness.stopRun(approval.runId);
      }
      this.repos.runs.updateStatus(approval.runId, 'stopped');
      this.repos.bots.update(approval.botId, { status: 'idle' });

      // Mark associated routine_runs row as expired_unanswered
      this.repos.routineRuns.updateOutcomeByRunId(approval.runId, 'expired_unanswered');

      this.repos.activityEvents.append({
        botId: approval.botId,
        runId: approval.runId,
        kind: 'approval',
        summary: `Routine approval expired after ${this.approvalExpiryHours}h unanswered: ${approval.summaryText}`,
        detailJson: JSON.stringify({ approvalId: approval.id, toolName: approval.toolName }),
      });
      this.auditLog?.append(
        'routine_approval_expired',
        { approvalId: approval.id, toolName: approval.toolName },
        { botId: approval.botId, runId: approval.runId },
      );
    }

    return expiredIds;
  }

  private async executeRoutine(
    routine: Routine,
    params: {
      prompt: string;
      triggerKind: TriggerKind;
      scheduledFor: string;
      isCatchup: boolean;
      taintRun: boolean;
    },
  ): Promise<RoutineExecutionResult> {
    const startTime = this.now();
    const startIso = startTime.toISOString();

    if (routine.keepAwakeAc) {
      this.activeKeepAwakeRoutineIds.add(routine.id);
    }

    const req: RoutineExecutionRequest = {
      routine,
      prompt: params.prompt,
      triggerKind: params.triggerKind,
      scheduledFor: params.scheduledFor,
      isCatchup: params.isCatchup,
      taintRun: params.taintRun,
    };

    const runHandle = await this.dispatchRun(req);
    const runId = runHandle.run.id;

    if (params.taintRun) {
      this.repos.runs.markTainted(runId);
    }

    // Backfill expires_at if an approval was already created synchronously
    const expiryIso = new Date(
      startTime.getTime() + this.approvalExpiryHours * HOUR_MS,
    ).toISOString();
    for (const approval of this.repos.approvals.listByRun(runId)) {
      if (approval.status === 'pending' && !approval.expiresAt) {
        this.repos.approvals.setExpiresAt(approval.id, expiryIso);
      }
    }

    const routineRun = this.repos.routineRuns.create({
      routineId: routine.id,
      runId,
      scheduledFor: params.scheduledFor,
      outcome: params.isCatchup ? 'catchup_completed' : 'completed',
      createdAt: startIso,
    });

    this.activeRoutineRuns.set(runId, {
      routineId: routine.id,
      runId,
      keepAwakeAc: routine.keepAwakeAc,
    });

    this.repos.activityEvents.append({
      botId: routine.botId,
      runId,
      kind: 'routine',
      summary: params.isCatchup
        ? `Started [Catch-up] routine "${routine.name}".`
        : `Started routine "${routine.name}" (${params.triggerKind}).`,
      detailJson: JSON.stringify({
        routineId: routine.id,
        routineRunId: routineRun.id,
        scheduledFor: params.scheduledFor,
        triggerKind: params.triggerKind,
      }),
    });

    // Track completion to finalize routine_runs outcome and release wake-lock
    void runHandle.done
      .then((finalRun) => {
        if (!this.expiredRunIds.has(runId)) {
          let outcome: RoutineRunOutcome;
          if (finalRun.status === 'completed') {
            outcome = params.isCatchup ? 'catchup_completed' : 'completed';
          } else if (finalRun.status === 'stopped') {
            outcome = 'stopped';
          } else {
            outcome = 'failed';
          }
          this.repos.routineRuns.updateOutcome(routineRun.id, outcome);
        }
      })
      .catch(() => {
        if (!this.expiredRunIds.has(runId)) {
          this.repos.routineRuns.updateOutcome(routineRun.id, 'failed');
        }
      })
      .finally(() => {
        this.activeRoutineRuns.delete(runId);
        if (routine.keepAwakeAc) {
          const stillActiveForRoutine = [...this.activeRoutineRuns.values()].some(
            (r) => r.routineId === routine.id && r.keepAwakeAc,
          );
          if (!stillActiveForRoutine) {
            this.activeKeepAwakeRoutineIds.delete(routine.id);
          }
          void this.wakeLockGuard.evaluate({
            now: this.now(),
            routines: this.repos.routines.listEnabled(),
            activeKeepAwakeRoutineIds: this.activeKeepAwakeRoutineIds,
          });
        }
      });

    return { routine, routineRun, runHandle };
  }

  private async dispatchRun(req: RoutineExecutionRequest): Promise<RunHandle> {
    if (this.runExecutor) {
      return this.runExecutor(req);
    }

    if (!this.harness) {
      throw new StorageError(
        'internal_error',
        'RoutineEngine requires either a harness or a custom runExecutor.',
      );
    }

    const thread = this.getOrCreateBotDirectThread(req.routine.botId);

    // Listen for approval_requested on this thread so we immediately stamp expires_at = created_at + 24h
    let targetRunId: string | null = null;
    const bufferedApprovals: Array<{ approvalId: string; runId: string }> = [];

    const stampExpiry = (approvalId: string): void => {
      const expiresAt = new Date(
        this.now().getTime() + this.approvalExpiryHours * HOUR_MS,
      ).toISOString();
      this.repos.approvals.setExpiresAt(approvalId, expiresAt);
    };

    const unsubscribe = this.harness.addThreadEventListener(thread.id, (ev) => {
      if (ev.type === 'approval_requested') {
        if (targetRunId === null) {
          bufferedApprovals.push({ approvalId: ev.approval.id, runId: ev.approval.runId });
        } else if (ev.approval.runId === targetRunId) {
          stampExpiry(ev.approval.id);
        }
      }
    });

    const { runHandle } = await this.harness.sendUserMessage(thread.id, req.prompt, {
      triggerKind: req.triggerKind,
      botId: req.routine.botId,
      initialTainted: Boolean(req.taintRun),
    });

    targetRunId = runHandle.run.id;
    for (const item of bufferedApprovals) {
      if (item.runId === targetRunId) {
        stampExpiry(item.approvalId);
      }
    }

    void runHandle.done.finally(() => {
      unsubscribe();
    });

    return runHandle;
  }

  private getOrCreateBotDirectThread(botId: string) {
    const existing = this.repos.threads
      .listByBot(botId)
      .find((t) => t.kind === 'direct');
    if (existing) return existing;

    const bot = this.repos.bots.getById(botId);
    return this.repos.threads.create({
      kind: 'direct',
      title: bot ? `${bot.name}` : 'Routine Thread',
      primaryBotId: botId,
    });
  }

  private resolveScheduleObject(
    input: UpsertRoutineInput,
    existing: Routine | null,
  ): Record<string, unknown> {
    let rawObj: Record<string, unknown>;
    if (input.schedule) {
      rawObj = { ...input.schedule };
    } else if (input.scheduleJson) {
      const parsed = JSON.parse(input.scheduleJson) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new StorageError('validation_error', 'scheduleJson must be a JSON object.');
      }
      rawObj = { ...(parsed as Record<string, unknown>) };
    } else {
      throw new StorageError('validation_error', 'Either schedule or scheduleJson is required.');
    }

    if (input.triggerType === 'webhook') {
      const token = rawObj.bearerToken;
      if (typeof token !== 'string' || token.trim().length === 0) {
        // Preserve existing token if updating same webhook routine; otherwise generate a random 256-bit token
        let preservedToken: string | undefined;
        if (existing && existing.triggerType === 'webhook') {
          try {
            const prev = JSON.parse(existing.scheduleJson) as { bearerToken?: string };
            if (typeof prev.bearerToken === 'string' && prev.bearerToken.length > 0) {
              preservedToken = prev.bearerToken;
            }
          } catch {
            // ignore
          }
        }
        rawObj.bearerToken = preservedToken ?? crypto.randomBytes(32).toString('hex');
      }
    }

    return rawObj;
  }
}
