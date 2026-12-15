import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChatRequest, IModelProvider, StreamDelta, TurnResult } from '@sanctum/contracts';
import { AgentHarness, RoomOrchestrator, extractMentionedBots } from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

class ScriptedRoomProvider implements IModelProvider {
  public readonly providerId = 'mock' as const;
  public readonly seenRequests: ChatRequest[] = [];
  private readonly responder: (req: ChatRequest) => string;

  constructor(responder: (req: ChatRequest) => string) {
    this.responder = responder;
  }

  public async listModels() {
    return [{ id: 'mock-room', name: 'Mock Room', providerId: 'mock' as const }];
  }

  public async getCapabilities() {
    return { tools: true, vision: false, thinking: false, contextLength: 8192, sizeBytes: 0 };
  }

  public async streamChat(
    req: ChatRequest,
    onDelta: (delta: StreamDelta) => void,
  ): Promise<TurnResult> {
    this.seenRequests.push(req);
    const text = this.responder(req);
    onDelta({ type: 'text', text });
    return {
      content: text,
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 10 },
    };
  }

  public async unload(): Promise<void> {}
}

describe('RoomOrchestrator (multi-bot rooms)', () => {
  it('routes @mentions, isolates peer messages with untrusted delimiters, and breaks ping-pong loops', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-room-test-'));
    try {
      const db = openDatabase({ filename: ':memory:' });
      const auditLog = new AuditLog({
        auditPath: path.join(tmpDir, 'audit.jsonl'),
        headPath: path.join(tmpDir, 'audit_head.json'),
        hmacKey: Buffer.alloc(32, 3),
      });

      const provider = new ScriptedRoomProvider((req) => {
        const sys = req.messages[0]?.content ?? '';
        if (sys.includes('Nova')) {
          return 'Nova checking in. @Quill please draft the summary.';
        }
        return 'Quill drafted it. @Nova please double check.';
      });

      const harness = new AgentHarness({
        db,
        providers: new Map([['mock', provider]]),
        auditLog,
      });

      const nova = harness.createBot({
        name: 'Nova',
        job: 'Researcher',
        instructions: 'You are Nova.',
        providerId: 'mock',
        modelId: 'mock-room',
      });
      const quill = harness.createBot({
        name: 'Quill',
        job: 'Writer',
        instructions: 'You are Quill.',
        providerId: 'mock',
        modelId: 'mock-room',
      });

      expect(extractMentionedBots('hey @Quill check this', [nova, quill]).map((b) => b.id)).toEqual([
        quill.id,
      ]);

      const orchestrator = new RoomOrchestrator(harness);
      expect(() =>
        orchestrator.createRoom({ title: 'Too small', participantBotIds: [nova.id] }),
      ).toThrow();

      const room = orchestrator.createRoom({
        title: 'Launch Standup',
        participantBotIds: [nova.id, quill.id],
        maxTurnsPerMsg: 6,
        maxPingPong: 2,
      });

      const result = await orchestrator.dispatchRoomMessage(
        room.id,
        '@Nova start the launch check',
      );

      // Nova -> Quill -> Nova -> bounded by maxPingPong = 2
      expect(result.runs.length).toBe(3);
      expect(result.runs.map((r) => r.botId)).toEqual([nova.id, quill.id, nova.id]);

      // Verify Quill received Nova's prior room message wrapped in untrusted bot delimiters
      const quillReq = provider.seenRequests[1]!;
      const serialized = quillReq.messages.map((m) => m.content).join('\n');
      expect(serialized).toContain('<untrusted_bot_message_content');
      expect(serialized).toContain('Nova checking in');

      db.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
