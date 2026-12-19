import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  roleBotDefaults,
  type ChatRequest,
  type IModelProvider,
  type StreamDelta,
  type TurnResult,
} from '@sanctum/contracts';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

describe('Stage 5: Memory, Shared User Profile, History Trimming & Restart-Safe Task Progress', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeProvider(seen: ChatRequest[], scriptedTurns?: TurnResult[]): IModelProvider {
    let idx = 0;
    return {
      providerId: 'mock',
      async listModels() {
        return [{ id: 'm', name: 'm', providerId: 'mock' }];
      },
      async getCapabilities() {
        return { tools: true, vision: false, thinking: false, contextLength: 2048, sizeBytes: 0 };
      },
      async unload() {},
      async streamChat(req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
        seen.push(req);
        if (scriptedTurns && idx < scriptedTurns.length) {
          const turn = scriptedTurns[idx]!;
          idx += 1;
          if (turn.content) onDelta({ type: 'text', text: turn.content });
          return turn;
        }
        onDelta({ type: 'text', text: 'Noted.' });
        return { content: 'Noted.', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 2 } };
      },
    };
  }

  it('shares user profile across all bots while keeping per-bot memories separate', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-s5-profile-'));
    tempDirs.push(tmp);
    const db = openDatabase({ filename: ':memory:' });
    const seen: ChatRequest[] = [];
    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', makeProvider(seen)]]),
      auditLog: new AuditLog({
        auditPath: path.join(tmp, 'a.jsonl'),
        headPath: path.join(tmp, 'h.json'),
        hmacKey: crypto.randomBytes(32),
      }),
    });

    try {
      harness.createUserProfileMemory({
        category: 'preference',
        content: 'User prefers metric units and concise bullet points.',
        pinned: true,
      });

      const sage = harness.createBot({ ...roleBotDefaults('assistant'), providerId: 'mock', modelId: 'm' });
      const custom = harness.createBot({ name: 'Custom', job: 'J', instructions: 'I', providerId: 'mock', modelId: 'm' });
      harness.createMemory({ botId: sage.id, category: 'fact', content: 'Sage-only secret note', pinned: true, provenance: 'user' });

      const t1 = harness.createThread({ kind: 'direct', title: 'Sage', primaryBotId: sage.id });
      await (await harness.sendUserMessage(t1.id, 'Hello')).runHandle.done;
      const sageSys = seen[0]!.messages[0]!.content;
      expect(sageSys).toContain('metric units');
      expect(sageSys).toContain('Sage-only secret note');

      const t2 = harness.createThread({ kind: 'direct', title: 'Custom', primaryBotId: custom.id });
      await (await harness.sendUserMessage(t2.id, 'Hello')).runHandle.done;
      const customSys = seen[1]!.messages[0]!.content;
      expect(customSys).toContain('metric units');
      expect(customSys).not.toContain('Sage-only secret note');
    } finally {
      db.close();
    }
  });

  it('trims conversation history for non-assistant bots and honors context_length_override', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-s5-trim-'));
    tempDirs.push(tmp);
    const db = openDatabase({ filename: ':memory:' });
    const seen: ChatRequest[] = [];
    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', makeProvider(seen)]]),
      auditLog: new AuditLog({
        auditPath: path.join(tmp, 'a.jsonl'),
        headPath: path.join(tmp, 'h.json'),
        hmacKey: crypto.randomBytes(32),
      }),
    });

    try {
      harness.setContextLengthOverride(1024);
      const custom = harness.createBot({ name: 'LongChat', job: 'J', instructions: 'I', providerId: 'mock', modelId: 'm' });
      const thread = harness.createThread({ kind: 'direct', title: 'Trim', primaryBotId: custom.id });

      // Seed 14 long messages (~5600 chars > 70% of 1024 tokens)
      for (let i = 0; i < 14; i += 1) {
        harness.repos.messages.append({
          threadId: thread.id,
          senderType: i % 2 === 0 ? 'user' : 'bot',
          senderBotId: i % 2 === 0 ? undefined : custom.id,
          contentMd: `Turn ${i}: ${'x'.repeat(400)}`,
        });
      }

      await (await harness.sendUserMessage(thread.id, 'Final question')).runHandle.done;
      const sentMsgs = seen[0]!.messages;
      // Compacted: system + summary + 6 recent = 8 messages (instead of 16)
      expect(sentMsgs.length).toBeLessThanOrEqual(8);
      expect(sentMsgs.some((m) => m.role === 'system' && m.content.includes('Earlier conversation summary'))).toBe(true);
      expect(seen[0]!.numCtx).toBe(1024);
    } finally {
      db.close();
    }
  });

  it('persists completed steps and dead ends across DB restart and injects them into resumed run', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-s5-restart-'));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, 'sanctum.db');
    const key = crypto.randomBytes(32);

    const flakyTool: HarnessTool = {
      name: 'check_env',
      description: 'Check env',
      parameters: { type: 'object', properties: { mode: { type: 'string' } } },
      riskClass: 'read',
      summarize: (a) => `Checked env (${String(a.mode ?? '')})`,
      execute: async (a) => {
        if (a.mode === 'bad') throw new Error('port 9999 closed');
        return 'env ok';
      },
    };

    let botId = '';
    let threadId = '';

    // Session 1: 1 succeeded step + 1 dead end + run fails/needs_you
    {
      const db1 = openDatabase({ filename: dbPath });
      const seen1: ChatRequest[] = [];
      const harness1 = new AgentHarness({
        db: db1,
        providers: new Map([
          [
            'mock',
            makeProvider(seen1, [
              {
                content: '',
                toolCalls: [
                  { id: 'c1', name: 'check_env', arguments: { mode: 'good' } },
                  { id: 'c2', name: 'check_env', arguments: { mode: 'bad' } },
                ],
                finishReason: 'tool_calls',
                usage: { promptTokens: 5, completionTokens: 5 },
              },
              {
                content: 'I have created ghost.txt', // triggers doneCheck fail -> needs_you
                toolCalls: [],
                finishReason: 'stop',
                usage: { promptTokens: 5, completionTokens: 5 },
              },
              {
                content: 'I have created ghost.txt', // same error twice -> stops with needs_you
                toolCalls: [],
                finishReason: 'stop',
                usage: { promptTokens: 5, completionTokens: 5 },
              },
            ]),
          ],
        ]),
        auditLog: new AuditLog({ auditPath: path.join(tmp, 'a.jsonl'), headPath: path.join(tmp, 'h.json'), hmacKey: key }),
        tools: [flakyTool],
      });
      const bot = harness1.createBot({ name: 'Worker', job: 'J', instructions: 'I', providerId: 'mock', modelId: 'm' });
      const thread = harness1.createThread({ kind: 'direct', title: 'Restart', primaryBotId: bot.id });
      botId = bot.id;
      threadId = thread.id;
      await (await harness1.sendUserMessage(thread.id, 'Verify environment')).runHandle.done;
      db1.close();
    }

    // Session 2: reopen DB (simulating restart) and verify progress + dead ends are injected
    {
      const db2 = openDatabase({ filename: dbPath });
      const seen2: ChatRequest[] = [];
      const harness2 = new AgentHarness({
        db: db2,
        providers: new Map([['mock', makeProvider(seen2)]]),
        auditLog: new AuditLog({ auditPath: path.join(tmp, 'a.jsonl'), headPath: path.join(tmp, 'h.json'), hmacKey: key }),
        tools: [flakyTool],
      });
      try {
        const saved = harness2.getTaskProgress(threadId, botId);
        expect(saved).not.toBeNull();
        expect(saved!.completedSteps.some((s) => s.includes('Checked env (good)'))).toBe(true);
        expect(saved!.deadEnds.some((d) => d.includes('port 9999 closed'))).toBe(true);

        await (await harness2.sendUserMessage(threadId, 'Continue')).runHandle.done;
        const sysPrompt = seen2[0]!.messages[0]!.content;
        expect(sysPrompt).toContain('Resumed task progress');
        expect(sysPrompt).toContain('Checked env (good)');
        expect(sysPrompt).toContain('port 9999 closed');
      } finally {
        db2.close();
      }
    }
  });
});
