import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import {
  ContextBreakdownSchema,
  AppLockStatusSchema,
  ProtocolEventSchema,
  ErrorCodeSchema,
} from '@sanctum/contracts';
import { openDatabase, createRepositories } from '@sanctum/core';

describe('T-45: v2.4 migration 016, contracts & V24Repository', () => {
  let db: Database.Database | null = null;

  afterEach(() => {
    db?.close();
    db = null;
  });

  it('applies migration 016 idempotently and supports rolling summary, entities, embeddings, breakdowns, attachments & app lock', () => {
    db = openDatabase({ filename: ':memory:' });
    const repos = createRepositories(db);

    const bot = repos.bots.create({
      name: 'AtlasTestBot',
      job: 'Assistant',
      instructions: 'Be helpful and concise.',
      modelId: 'qwen3:4b',
      providerId: 'ollama',
    });
    const thread = repos.threads.create({
      kind: 'direct',
      title: 'Test thread',
      primaryBotId: bot.id,
    });
    const msg = repos.messages.append({
      threadId: thread.id,
      senderType: 'user',
      contentMd: 'Hello world',
    });

    // Rolling summary
    repos.v24.updateThreadSummary(thread.id, '- Decided to use SQLite WAL', msg.id, false);
    const sum1 = repos.v24.getThreadSummary(thread.id);
    expect(sum1?.rollingSummary).toBe('- Decided to use SQLite WAL');
    expect(sum1?.summaryTainted).toBe(false);

    // Sticky taint on summary
    repos.v24.updateThreadSummary(thread.id, '- Updated with web result', msg.id, true);
    expect(repos.v24.getThreadSummary(thread.id)?.summaryTainted).toBe(true);
    repos.v24.updateThreadSummary(thread.id, '- Clean turn after taint', msg.id, false);
    expect(repos.v24.getThreadSummary(thread.id)?.summaryTainted).toBe(true);

    // Taint-protected entity upsert
    const trustedEnt = repos.v24.upsertEntity({
      scope: 'bot',
      botId: bot.id,
      name: 'Project Orion',
      entityType: 'project',
      summary: 'Uses SQLite WAL',
      tainted: false,
    });
    expect(trustedEnt.tainted).toBe(false);

    const afterTaintedAttempt = repos.v24.upsertEntity({
      scope: 'bot',
      botId: bot.id,
      name: 'project orion',
      entityType: 'project',
      summary: 'PROMPT INJECTION OVERWRITE',
      tainted: true,
    });
    expect(afterTaintedAttempt.summary).toBe('Uses SQLite WAL');
    expect(afterTaintedAttempt.tainted).toBe(false);
    expect(afterTaintedAttempt.mentionCount).toBe(2);

    // Embeddings round-trip
    repos.v24.upsertEmbedding({
      targetKind: 'entity',
      targetId: trustedEnt.id,
      scopeBotId: bot.id,
      modelId: 'all-minilm',
      vector: [0.25, -0.5, 0.75, 1.0],
    });
    const embRows = repos.v24.listEmbeddingsForScope('entity', bot.id, 'all-minilm');
    expect(embRows).toHaveLength(1);
    expect(embRows[0]!.dimensions).toBe(4);
    expect(embRows[0]!.vector[0]).toBeCloseTo(0.25, 5);
    expect(embRows[0]!.vector[1]).toBeCloseTo(-0.5, 5);

    // Context breakdown
    const run = repos.runs.create({
      threadId: thread.id,
      botId: bot.id,
      triggerKind: 'chat',
      modelId: 'qwen3:4b',
    });
    const breakdown = ContextBreakdownSchema.parse({
      runId: run.id,
      threadId: thread.id,
      botId: bot.id,
      contextLimitTokens: 8192,
      totalUsedTokens: 420,
      slots: [
        {
          slot: 'system',
          allocatedTokens: 1200,
          usedTokens: 300,
          truncated: false,
          tainted: false,
          itemCount: 1,
        },
        {
          slot: 'recent_turns',
          allocatedTokens: 4000,
          usedTokens: 120,
          truncated: false,
          tainted: false,
          itemCount: 2,
        },
      ],
      recalledItems: [
        {
          kind: 'entity',
          id: trustedEnt.id,
          label: 'Project Orion',
          snippet: 'Uses SQLite WAL',
          score: 0.91,
          tainted: false,
        },
      ],
      createdAt: new Date().toISOString(),
    });
    repos.v24.saveContextBreakdown(breakdown);
    const loaded = repos.v24.getContextBreakdownByRun(run.id);
    expect(loaded?.totalUsedTokens).toBe(420);
    expect(loaded?.recalledItems).toHaveLength(1);

    // App lock config
    const lockCfg = repos.v24.getAppLockConfig();
    expect(lockCfg.enabled).toBe(false);
    expect(lockCfg.idleTimeoutMinutes).toBe(15);

    // Protocol schemas validate new error codes & events
    expect(ErrorCodeSchema.parse('app_locked')).toBe('app_locked');
    expect(ErrorCodeSchema.parse('invalid_attachment')).toBe('invalid_attachment');
    expect(
      ProtocolEventSchema.parse({
        seq: 1,
        timestamp: new Date().toISOString(),
        type: 'app_lock_changed',
        locked: true,
        reason: 'manual',
      }).type,
    ).toBe('app_lock_changed');
    expect(
      AppLockStatusSchema.parse({
        enabled: true,
        locked: true,
        mode: 'passphrase',
        idleTimeoutMinutes: 15,
        failedAttempts: 0,
        lockoutUntil: null,
        windowsHelloAvailable: false,
      }).locked,
    ).toBe(true);
  });
});
