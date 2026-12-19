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
  assessModelSuitabilityForBot,
  effectiveProfileConfig,
} from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

describe('Stage 6: Model Profiles (empirical probe, Basic/Standard/Advanced, warnings, shared queue)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeHarness(provider: IModelProvider) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-s6-'));
    tempDirs.push(tmp);
    const db = openDatabase({ filename: ':memory:' });
    const auditLog = new AuditLog({
      auditPath: path.join(tmp, 'a.jsonl'),
      headPath: path.join(tmp, 'h.json'),
      hmacKey: crypto.randomBytes(32),
    });
    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog,
      maxConcurrentInferences: 1,
    });
    return { db, harness };
  }

  it('probes a weak vs strong model purely by test results, saves profile, supports user override, and warns plainly', async () => {
    const provider: IModelProvider = {
      providerId: 'mock',
      async listModels() {
        return [
          { id: 'weak-model', name: 'Weak', providerId: 'mock' },
          { id: 'strong-model', name: 'Strong', providerId: 'mock' },
        ];
      },
      async getCapabilities(model) {
        return {
          tools: model === 'strong-model',
          vision: false,
          thinking: false,
          contextLength: model === 'strong-model' ? 16384 : 4096,
          sizeBytes: 0,
        };
      },
      async unload() {},
      async streamChat(req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
        if (req.model === 'weak-model') {
          onDelta({ type: 'text', text: 'uhh hello' });
          return { content: 'uhh hello', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 2 } };
        }
        const last = req.messages[req.messages.length - 1]?.content ?? '';
        if (last.includes('"ok": true')) {
          return { content: '{"ok":true,"n":42}', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 5 } };
        }
        if (req.tools && req.tools.length > 0) {
          return {
            content: '',
            toolCalls: [{ id: 't1', name: 'add_numbers', arguments: { a: 2, b: 3 } }],
            finishReason: 'tool_calls',
            usage: { promptTokens: 5, completionTokens: 5 },
          };
        }
        if (last.includes('READY')) {
          return { content: 'READY', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 1 } };
        }
        if (last.includes('doubled')) {
          return { content: '{"doubled":42}', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 5 } };
        }
        return { content: 'ok', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 1 } };
      },
    };

    const { db, harness } = makeHarness(provider);
    try {
      const weak = await harness.testAndSaveModelProfile('mock', 'weak-model');
      expect(weak.tier).toBe('basic');
      expect(weak.contextLength).toBe(4096);
      expect(effectiveProfileConfig(weak).maxTools).toBe(4);
      expect(assessModelSuitabilityForBot(weak, 'coding_buddy')).toContain('too weak for Forge');

      const strong = await harness.testAndSaveModelProfile('mock', 'strong-model');
      expect(strong.tier).toBe('advanced');
      expect(strong.contextLength).toBe(16384);
      expect(effectiveProfileConfig(strong).maxTools).toBe(10);
      expect(assessModelSuitabilityForBot(strong, 'coding_buddy')).toBeNull();

      // User override persists
      const overridden = harness.overrideModelProfile('mock', 'weak-model', {
        userOverrideTier: 'standard',
        userOverrideContextLength: 8192,
      });
      expect(overridden?.userOverrideTier).toBe('standard');
      expect(effectiveProfileConfig(overridden!).tier).toBe('standard');
      expect(effectiveProfileConfig(overridden!).contextLength).toBe(8192);

      // Bot warning uses persisted profile
      const forge = harness.createBot({ ...roleBotDefaults('coding_buddy'), providerId: 'mock', modelId: 'weak-model' });
      expect(harness.getBotModelWarning(forge.id)).toContain('Forge');
    } finally {
      db.close();
    }
  });

  it('serializes model capability probes through the exact same inference queue as bot runs', async () => {
    let inFlight = 0;
    let maxConcurrent = 0;

    const slowProvider: IModelProvider = {
      providerId: 'mock',
      async listModels() {
        return [{ id: 'm', name: 'm', providerId: 'mock' }];
      },
      async getCapabilities() {
        return { tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 0 };
      },
      async unload() {},
      async streamChat(_req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight -= 1;
        onDelta({ type: 'text', text: 'READY' });
        return { content: 'READY', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 2 } };
      },
    };

    const { db, harness } = makeHarness(slowProvider);
    try {
      const bot = harness.createBot({ name: 'B', job: 'J', instructions: 'I', providerId: 'mock', modelId: 'm' });
      const thread = harness.createThread({ kind: 'direct', title: 'Queue', primaryBotId: bot.id });

      const runPromise = (await harness.sendUserMessage(thread.id, 'Hi')).runHandle.done;
      const probePromise = harness.testAndSaveModelProfile('mock', 'm');

      await Promise.all([runPromise, probePromise]);
      expect(maxConcurrent).toBe(1);
    } finally {
      db.close();
    }
  });
});
