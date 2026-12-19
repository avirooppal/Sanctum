import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ChatRequest,
  type IModelProvider,
  type StreamDelta,
  type TurnResult,
} from '@sanctum/contracts';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { AuditLog, SecretScrubber } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

describe('Stage 2 Traces — prompt, reply, tool call, result, retries, time', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('persists scrubbed prompt, reply, thinking, retry, tool call, tool result, and durationMs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-traces-'));
    tempDirs.push(tmp);
    const db = openDatabase({ filename: ':memory:' });
    const secretVal = 'SUPER_SECRET_TOKEN_987654';
    const scrubber = new SecretScrubber({ getSecrets: () => [secretVal] });
    const auditLog = new AuditLog({
      auditPath: path.join(tmp, 'audit.jsonl'),
      headPath: path.join(tmp, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
      redactor: scrubber.createRedactor(),
    });

    let turnIdx = 0;
    const provider: IModelProvider = {
      providerId: 'mock',
      async listModels() {
        return [{ id: 'm', name: 'm', providerId: 'mock' }];
      },
      async getCapabilities() {
        return { tools: true, vision: false, thinking: true, contextLength: 8192, sizeBytes: 0 };
      },
      async unload() {},
      async streamChat(_req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
        turnIdx += 1;
        if (turnIdx === 1) {
          // Malformed args -> triggers retry trace
          return {
            content: '',
            thinking: 'Let me call echo',
            toolCalls: [{ id: 'tc_1', name: 'echo', arguments: {}, rawArguments: '{"wrong":1}' }],
            finishReason: 'tool_calls',
            usage: { promptTokens: 10, completionTokens: 5 },
          };
        }
        if (turnIdx === 2) {
          // Valid args
          return {
            content: '',
            toolCalls: [{ id: 'tc_2', name: 'echo', arguments: { text: 'hello' } }],
            finishReason: 'tool_calls',
            usage: { promptTokens: 15, completionTokens: 6 },
          };
        }
        const reply = `All done (${secretVal})`;
        onDelta({ type: 'text', text: reply });
        return {
          content: reply,
          thinking: 'Done thinking',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 20, completionTokens: 8 },
        };
      },
    };

    const echoTool: HarnessTool = {
      name: 'echo',
      description: 'Echoes text',
      parameters: {
        type: 'object',
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      riskClass: 'read',
      execute: async (args) => `ECHO:${String(args.text)}:${secretVal}`,
    };

    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog,
      secretScrubber: scrubber,
      tools: [echoTool],
    });

    try {
      const bot = harness.createBot({
        name: 'Tracer',
        job: 'Test',
        instructions: 'Test bot',
        providerId: 'mock',
        modelId: 'm',
      });
      const thread = harness.createThread({ kind: 'direct', title: 'T', primaryBotId: bot.id });
      const { runHandle } = await harness.sendUserMessage(thread.id, `Say hi ${secretVal}`);
      const run = await runHandle.done;
      expect(run.status).toBe('completed');

      const traces = harness.listRunTracesByRun(run.id);
      const llmTurns = traces.filter((t) => t.kind === 'llm_turn');
      const retries = traces.filter((t) => t.kind === 'retry');
      const toolCalls = traces.filter((t) => t.kind === 'tool_call');

      expect(llmTurns).toHaveLength(3);
      expect(retries).toHaveLength(1);
      expect(retries[0]!.toolName).toBe('echo');
      expect(retries[0]!.retryCount).toBe(1);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0]!.toolName).toBe('echo');
      expect(toolCalls[0]!.toolResultText).toContain('ECHO:hello');
      expect(toolCalls[0]!.durationMs).toBeGreaterThanOrEqual(0);
      expect(llmTurns[0]!.thinkingText).toContain('Let me call echo');
      expect(llmTurns[2]!.replyText).toContain('All done');

      // Secret MUST be scrubbed from every trace field
      const serialized = JSON.stringify(traces);
      expect(serialized).not.toContain(secretVal);
    } finally {
      db.close();
    }
  });
});
