import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import {
  compileContext,
  PriorityInferenceQueue,
  ThreadWriteMutex,
  openDatabase,
  createRepositories,
  AuditLog,
  AgentHarness,
  MockModelProvider,
} from '@sanctum/core';

describe('T-46: ContextCompiler, PriorityInferenceQueue, ThreadWriteMutex & Rolling Summary', () => {
  let db: Database.Database | null = null;

  afterEach(() => {
    db?.close();
    db = null;
  });

  it('compiles deterministic token budgets, wraps tainted items, and rolls unused tokens into recent_turns', () => {
    const out = compileContext({
      runId: 'run_1',
      threadId: 'th_1',
      botId: 'bot_1',
      contextLimitTokens: 4096,
      profileTier: 'standard',
      systemBaseText: 'You are Sage.',
      userProfileItems: [
        { id: 'up_1', category: 'preference', content: 'Prefers concise TS.', tainted: false },
      ],
      botMemoryItems: [
        { id: 'mem_1', category: 'fact', content: 'Imported note', tainted: true, score: 0.8 },
      ],
      entityItems: [
        {
          id: 'ent_1',
          name: 'Orion',
          entityType: 'project',
          summary: 'Uses SQLite WAL',
          relations: ['uses -> SQLite'],
          tainted: false,
          score: 0.9,
        },
      ],
      rollingSummary: { text: '- Decided on WAL mode', tainted: true },
      recentMessages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
      ],
    });

    expect(out.breakdown.slots).toHaveLength(7);
    const sysMsg = out.messages[0]!.content;
    expect(sysMsg).toContain('## User Profile (Global)');
    expect(sysMsg).toContain('<untrusted_memory_content source="bot-memory">');
    expect(sysMsg).toContain('<untrusted_memory_content source="rolling-summary">');
    expect(sysMsg).toContain('Orion [project]: Uses SQLite WAL');
    expect(out.recalledItems).toHaveLength(3);
    const recentSlot = out.breakdown.slots.find((s) => s.slot === 'recent_turns')!;
    // Unused tokens from small earlier slots rolled into recent_turns
    expect(recentSlot.allocatedTokens).toBeGreaterThan(1000);
  });

  it('preempts an active P1 background job within <250ms when a P0 interactive job arrives', async () => {
    const queue = new PriorityInferenceQueue({ maxConcurrent: 1, p1IdleDelayMs: 0 });
    const p1Ext = new AbortController();
    const p0Ext = new AbortController();

    const p1Slot = await queue.acquire('p1_job', p1Ext.signal, 'p1');
    expect(p1Slot.acquired).toBe(true);
    expect(p1Slot.preemptSignal).toBeDefined();

    let preemptedAt = 0;
    p1Slot.preemptSignal!.addEventListener('abort', () => {
      preemptedAt = Date.now();
      queue.release('p1_job', 'p1');
    });

    const p0Start = Date.now();
    const p0Slot = await queue.acquire('p0_turn', p0Ext.signal, 'p0');
    const elapsedMs = Date.now() - p0Start;

    expect(p0Slot.acquired).toBe(true);
    expect(preemptedAt).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(250);
    queue.release('p0_turn', 'p0');
    queue.dispose();
  });

  it('serializes writes per threadId while allowing parallel work across distinct threads', async () => {
    const mutex = new ThreadWriteMutex();
    const order: string[] = [];

    const p1 = mutex.withLock('th_a', async () => {
      order.push('a1_start');
      await new Promise((r) => setTimeout(r, 30));
      order.push('a1_end');
    });
    const p2 = mutex.withLock('th_a', async () => {
      order.push('a2_start');
      order.push('a2_end');
    });
    const p3 = mutex.withLock('th_b', async () => {
      order.push('b1');
    });

    await Promise.all([p1, p2, p3]);
    expect(order.indexOf('a1_end')).toBeLessThan(order.indexOf('a2_start'));
    expect(order).toContain('b1');
  });

  it('summarizes older thread slice while keeping last 4 messages verbatim and preserving taint', async () => {
    db = openDatabase({ filename: ':memory:' });
    const repos = createRepositories(db);
    const provider = new MockModelProvider({
      scriptedTurns: [{ content: '- Decision: use SQLite WAL\n- Task: build ContextCompiler' }],
    });
    const harness = new AgentHarness({
      db,
      providers: new Map([['ollama', provider]]),
      auditLog: new AuditLog({
        auditPath: path.join(os.tmpdir(), `sanctum-t46-audit-${Date.now()}.jsonl`),
        hmacKey: Buffer.from('0123456789abcdef0123456789abcdef'),
      }),
    });

    const bot = repos.bots.create({
      name: 'Sage',
      job: 'Helper',
      instructions: 'Be brief.',
      modelId: 'qwen3:4b',
      providerId: 'ollama',
    });
    const thread = repos.threads.create({
      kind: 'direct',
      title: 'Long chat',
      primaryBotId: bot.id,
    });
    const taintedRun = repos.runs.create({
      threadId: thread.id,
      botId: bot.id,
      triggerKind: 'chat',
      modelId: 'qwen3:4b',
      tainted: true,
    });

    for (let i = 0; i < 8; i++) {
      repos.messages.append({
        threadId: thread.id,
        runId: i === 2 ? taintedRun.id : null,
        senderType: i % 2 === 0 ? 'user' : 'bot',
        senderBotId: i % 2 === 1 ? bot.id : null,
        contentMd: `Turn ${i} content`,
      });
    }

    const ok = await harness.summarizeThreadSlice(
      thread.id,
      bot.id,
      'qwen3:4b',
      provider,
      new AbortController().signal,
    );
    expect(ok).toBe(true);

    const summary = repos.v24.getThreadSummary(thread.id);
    expect(summary?.rollingSummary).toContain('SQLite WAL');
    expect(summary?.summaryTainted).toBe(true);
  });
});
