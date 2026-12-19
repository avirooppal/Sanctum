import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isToolAllowedForBot,
  roleBotDefaults,
  type ChatRequest,
  type IModelProvider,
  type StreamDelta,
  type TurnResult,
} from '@sanctum/contracts';
import {
  AgentHarness,
  defaultDoneCheck,
  isVerbatimQuote,
  type MailSource,
  type ResearchServices,
} from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

describe('Stage 7: Bot Workflows (Sage, Forge, Dawn, Scout, Custom)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('Sage rejects bare "Done." with 0 tool calls and requires real answer', () => {
    const check = defaultDoneCheck({
      roleId: 'assistant',
      queryText: 'Remember my timezone',
      replyText: 'Done.',
      toolInvocations: [],
      step: 0,
    });
    expect(check.ok).toBe(false);
  });

  it('Dawn deterministically skips bulk newsletters, enforces [confirm: ...] placeholder on scheduling drafts, and has zero send/delete tools', async () => {
    expect(isToolAllowedForBot('inbox_helper', 'gmail_send_message', null, 'send')).toBe(false);
    expect(isToolAllowedForBot('inbox_helper', 'delete_file', null, 'delete')).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-s7-dawn-'));
    tempDirs.push(tmp);
    const db = openDatabase({ filename: ':memory:' });
    const drafts: Array<{ to: string; subject: string; body: string }> = [];
    const mailSource: MailSource = {
      userEmail: 'alex@example.com',
      async listUnread() {
        return [
          {
            id: 'bulk_1',
            from: 'news@digest.example',
            to: 'alex@example.com',
            subject: 'Weekly Digest',
            date: new Date().toISOString(),
            headers: { 'List-Unsubscribe': '<https://digest.example/unsub>' },
          },
          {
            id: 'sched_1',
            from: 'client@partner.example',
            to: 'alex@example.com',
            subject: 'Coffee next week?',
            date: new Date().toISOString(),
          },
        ];
      },
      async readMessage(id) {
        if (id === 'bulk_1') {
          return {
            id: 'bulk_1',
            from: 'news@digest.example',
            to: 'alex@example.com',
            subject: 'Weekly Digest',
            date: new Date().toISOString(),
            headers: { 'List-Unsubscribe': '<https://digest.example/unsub>' },
            body: 'Click to unsubscribe from this weekly newsletter.',
          };
        }
        return {
          id: 'sched_1',
          from: 'client@partner.example',
          to: 'alex@example.com',
          subject: 'Coffee next week?',
          date: new Date().toISOString(),
          body: 'Hey Alex, what day and time works for coffee next week?',
        };
      },
      async createDraft(d) {
        drafts.push(d);
        return { draftId: `d_${drafts.length}` };
      },
    };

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
        const out = sys.includes('inbox_classify')
          ? JSON.stringify({
              category: 'needs_reply',
              urgency: 2,
              deadline: null,
              asksUserDecision: true,
              reason: 'Asks for coffee meeting time.',
            })
          : 'Hi there, sounds great! Let me know what works for you.';
        onDelta({ type: 'text', text: out });
        return { content: out, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 5 } };
      },
    };

    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog: new AuditLog({
        auditPath: path.join(tmp, 'a.jsonl'),
        headPath: path.join(tmp, 'h.json'),
        hmacKey: crypto.randomBytes(32),
      }),
      resolveMailSource: () => mailSource,
    });

    try {
      const dawn = harness.createBot({ ...roleBotDefaults('inbox_helper'), providerId: 'mock', modelId: 'm' });
      const thread = harness.createThread({ kind: 'direct', title: 'Dawn', primaryBotId: dawn.id });
      const run = await (await harness.sendUserMessage(thread.id, 'Run digest')).runHandle.done;
      expect(run.status).toBe('completed');
      // Bulk newsletter was skipped deterministically (0 drafts for bulk_1)
      expect(harness.repos.inbox.getItemByMessage(dawn.id, 'bulk_1')?.category).toBe('newsletter');
      // Scheduling email got a draft AND code enforced [confirm: ...] placeholder
      expect(drafts).toHaveLength(1);
      expect(drafts[0]!.body).toMatch(/\[confirm:/i);
    } finally {
      db.close();
    }
  });

  it('Scout verifies verbatim quotes (tolerant of trailing punctuation) and resumes from last completed stage', async () => {
    expect(isVerbatimQuote('"Panels achieve 22 percent efficiency."', 'Modern panels achieve 22 percent efficiency in tests.')).toBe(true);
    expect(isVerbatimQuote('Invented fake quote not on page', 'Modern panels achieve 22 percent efficiency in tests.')).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-s7-scout-'));
    tempDirs.push(tmp);
    const db = openDatabase({ filename: ':memory:' });
    let searchCalls = 0;
    const researchServices: ResearchServices = {
      dataDir: tmp,
      async search() {
        searchCalls += 1;
        return [{ title: 'Solar', url: 'https://example.edu/s', snippet: '22 percent' }];
      },
      async read(url) {
        return {
          url,
          title: 'Solar',
          markdown: 'Modern silicon solar panels achieve an average efficiency of 22 percent in 2025 field tests.',
        };
      },
    };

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
        let out = 'Silicon solar panels achieve 22 percent efficiency [c1].';
        if (sys.includes('[stage:plan]')) {
          out = JSON.stringify({ subQuestions: ['What is silicon solar panel efficiency in 2025?'] });
        } else if (sys.includes('[stage:extract]')) {
          out = JSON.stringify({
            claims: [
              {
                quote: 'Modern silicon solar panels achieve an average efficiency of 22 percent in 2025',
                claim: 'Silicon solar panels average 22% efficiency in 2025.',
              },
            ],
          });
        }
        onDelta({ type: 'text', text: out });
        return { content: out, toolCalls: [], finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 5 } };
      },
    };

    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', provider]]),
      auditLog: new AuditLog({
        auditPath: path.join(tmp, 'a.jsonl'),
        headPath: path.join(tmp, 'h.json'),
        hmacKey: crypto.randomBytes(32),
      }),
      researchServices,
    });

    try {
      const scout = harness.createBot({ ...roleBotDefaults('researcher'), providerId: 'mock', modelId: 'm' });
      const thread = harness.createThread({ kind: 'direct', title: 'Scout', primaryBotId: scout.id });
      const run = await (await harness.sendUserMessage(thread.id, 'Solar efficiency?')).runHandle.done;
      expect(run.status).toBe('completed');
      expect(searchCalls).toBe(1);

      // Resuming the completed job skips all already-finished stages (0 extra searches)
      const job = harness.repos.research.listJobsByBot(scout.id)[0]!;
      const resumed = await (await harness.resumeResearchJob(job.id)).done;
      expect(resumed.status).toBe('completed');
      expect(searchCalls).toBe(1);
    } finally {
      db.close();
    }
  });
});
