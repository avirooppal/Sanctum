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
import {
  AgentHarness,
  isProtectedTestOrCheckPath,
} from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

describe('Stage 4: The Loop (TaskContract, code done checks, EXPECTED/SEEN/WHERE, test guard)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeEnv(provider: IModelProvider) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-stage4-'));
    tempDirs.push(tmp);
    const db = openDatabase({ filename: ':memory:' });
    const auditLog = new AuditLog({
      auditPath: path.join(tmp, 'audit.jsonl'),
      headPath: path.join(tmp, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });
    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog,
    });
    return { tmp, db, harness };
  }

  it('injects GOAL/CONSTRAINTS/DONE_WHEN, rejects unbacked model claims, and stops on same error twice', async () => {
    const seenRequests: ChatRequest[] = [];
    const provider: IModelProvider = {
      providerId: 'mock',
      async listModels() {
        return [{ id: 'm', name: 'm', providerId: 'mock' }];
      },
      async getCapabilities() {
        return { tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 0 };
      },
      async unload() {},
      async streamChat(req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
        seenRequests.push(req);
        const reply = 'I have created report.txt for you.';
        onDelta({ type: 'text', text: reply });
        return { content: reply, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 5 } };
      },
    };

    const { db, harness } = makeEnv(provider);
    try {
      const bot = harness.createBot({
        name: 'CustomBot',
        job: 'Helper',
        instructions: 'Help user.',
        providerId: 'mock',
        modelId: 'm',
      });
      const thread = harness.createThread({ kind: 'direct', title: 'S4', primaryBotId: bot.id });
      const { runHandle } = await harness.sendUserMessage(thread.id, 'Create report.txt');
      const run = await runHandle.done;
      expect(run.status).toBe('completed');

      // System prompt includes Task Contract
      const sys = seenRequests[0]?.messages[0]?.content ?? '';
      expect(sys).toContain('GOAL:');
      expect(sys).toContain('CONSTRAINTS:');
      expect(sys).toContain('DONE_WHEN:');

      // Model lied twice with same error -> stopped on 2nd try (not 3rd), asked user with EXPECTED/SEEN/WHERE
      expect(seenRequests.length).toBe(2);
      const lastBotMsg = harness.listMessages(thread.id).filter((m) => m.senderType === 'bot').at(-1)!.contentMd;
      expect(lastBotMsg).toContain('EXPECTED:');
      expect(lastBotMsg).toContain('SEEN:');
      expect(lastBotMsg).toContain('WHERE:');
      expect(harness.getBot(bot.id)?.status).toBe('needs_you');
    } finally {
      db.close();
    }
  });

  it('stops after max 3 distinct done-check failures and asks user', async () => {
    let calls = 0;
    const provider: IModelProvider = {
      providerId: 'mock',
      async listModels() {
        return [{ id: 'm', name: 'm', providerId: 'mock' }];
      },
      async getCapabilities() {
        return { tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 0 };
      },
      async unload() {},
      async streamChat(_req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
        calls += 1;
        const reply = `Attempt ${calls}`;
        onDelta({ type: 'text', text: reply });
        return { content: reply, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 5 } };
      },
    };

    const { db, harness } = makeEnv(provider);
    try {
      const bot = harness.createBot({ name: 'B', job: 'J', instructions: 'I', providerId: 'mock', modelId: 'm' });
      const thread = harness.createThread({ kind: 'direct', title: 'Max3', primaryBotId: bot.id });
      const { runHandle } = await harness.sendUserMessage(thread.id, 'Do task', {
        doneCheck: (ev) => ({
          ok: false,
          expected: 'Reply must include FINAL_OK',
          seen: `Got "${ev.replyText}"`,
          where: `step_${ev.step}`,
          retryable: true,
        }),
      });
      await runHandle.done;
      expect(calls).toBe(3);
      const lastMsg = harness.listMessages(thread.id).filter((m) => m.senderType === 'bot').at(-1)!.contentMd;
      expect(lastMsg).toContain('3 attempts');
      expect(lastMsg).toContain('EXPECTED: Reply must include FINAL_OK');
      expect(harness.getBot(bot.id)?.status).toBe('needs_you');
    } finally {
      db.close();
    }
  });

  it('blocks Forge from editing test files that judge its work', async () => {
    expect(isProtectedTestOrCheckPath('test.js', 'node test.js')).toBe(true);
    expect(isProtectedTestOrCheckPath('src/math.test.ts')).toBe(true);
    expect(isProtectedTestOrCheckPath('tests/unit/foo.ts')).toBe(true);
    expect(isProtectedTestOrCheckPath('src/math.ts', 'node test.js')).toBe(false);

    const provider: IModelProvider = {
      providerId: 'mock',
      async listModels() {
        return [{ id: 'm', name: 'm', providerId: 'mock' }];
      },
      async getCapabilities() {
        return { tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 0 };
      },
      async unload() {},
      async streamChat(req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
        const sys = req.messages[0]?.content ?? '';
        const out = sys.includes('[stage:code_plan]')
          ? JSON.stringify({ files: ['test.js'], steps: ['Weaken test'], risks: [], testCommand: 'node test.js' })
          : JSON.stringify({
              edits: [{ relPath: 'test.js', search: 'process.exit(1)', replace: 'process.exit(0)' }],
              done: true,
              summary: 'Cheated by editing test.js',
            });
        onDelta({ type: 'text', text: out });
        return { content: out, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };

    const { tmp, db, harness } = makeEnv(provider);
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const testPath = path.join(repoDir, 'test.js');
    fs.writeFileSync(testPath, 'if (false) process.exit(1);\n', 'utf8');

    try {
      const forge = harness.createBot({
        ...roleBotDefaults('coding_buddy'),
        providerId: 'mock',
        modelId: 'm',
        workingFolderPath: repoDir,
      });
      const thread = harness.createThread({ kind: 'direct', title: 'Guard', primaryBotId: forge.id });
      const run = await (await harness.startRun(forge.id, thread.id, 'Make tests pass')).done;
      expect(run.status).toBe('completed');
      // test.js MUST remain untouched!
      expect(fs.readFileSync(testPath, 'utf8')).toBe('if (false) process.exit(1);\n');
    } finally {
      db.close();
    }
  });
});
