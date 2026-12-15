import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  roleBotDefaults,
  type ChatMessage,
  type ChatRequest,
  type IModelProvider,
  type StreamDelta,
  type TurnResult,
} from '@sanctum/contracts';
import {
  AgentHarness,
  buildAssistantModePrompt,
  compactConversationHistory,
  detectMemorySuggestion,
  generateThreadTitle,
  isAssistantToolAllowed,
  routeAssistantMode,
  type HarnessTool,
} from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

/** Assistant role ("Sage") eval suite (spec/09 §7.4, §9). 10 tasks, offline. */

function createSageHarness(tools: HarnessTool[], contextLength = 8192) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-aeval-'));
  const db = openDatabase({ filename: ':memory:' });
  const seen: ChatRequest[] = [];
  const provider: IModelProvider = {
    providerId: 'mock',
    async listModels() {
      return [{ id: 'm', name: 'm', providerId: 'mock' as const }];
    },
    async getCapabilities() {
      return { tools: true, vision: false, thinking: false, contextLength, sizeBytes: 0 };
    },
    async unload() {},
    async streamChat(req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
      seen.push(req);
      onDelta({ type: 'text', text: 'Done.' });
      return { content: 'Done.', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
    },
  };
  const harness = new AgentHarness({
    db,
    providers: new Map([['mock', provider]]),
    auditLog: new AuditLog({
      auditPath: path.join(dir, 'a.jsonl'),
      headPath: path.join(dir, 'h.json'),
      hmacKey: Buffer.alloc(32, 1),
    }),
    tools,
  });
  const bot = harness.createBot({ ...roleBotDefaults('assistant'), providerId: 'mock', modelId: 'm' });
  const thread = harness.repos.threads.create({ title: 'Sage', primaryBotId: bot.id });
  return {
    harness,
    bot,
    thread,
    seen,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface Task {
  id: string;
  name: string;
  run: () => Promise<void>;
}

const TASKS: Task[] = [
  {
    id: 'A01',
    name: 'routes answer mode for direct factual question',
    async run() {
      assert.equal(routeAssistantMode('What is the boiling point of water?'), 'answer');
    },
  },
  {
    id: 'A02',
    name: 'routes write mode for drafting and rewriting prompts',
    async run() {
      assert.equal(routeAssistantMode('Rewrite this email to sound friendlier.'), 'write');
    },
  },
  {
    id: 'A03',
    name: 'routes brainstorm mode for ideation prompts',
    async run() {
      assert.equal(routeAssistantMode('Brainstorm ideas for a weekend hackathon.'), 'brainstorm');
    },
  },
  {
    id: 'A04',
    name: 'routes summarize mode for condensation prompts',
    async run() {
      assert.equal(routeAssistantMode('Summarize the key takeaways from these notes.'), 'summarize');
    },
  },
  {
    id: 'A05',
    name: 'routes plan mode for checklists and itineraries',
    async run() {
      assert.equal(routeAssistantMode('Create a step-by-step study plan for SQL.'), 'plan');
    },
  },
  {
    id: 'A06',
    name: 'memory suggestion requires user confirmation and is suppressed when tainted',
    async run() {
      const sug = detectMemorySuggestion('Remember that I am vegetarian.', false);
      assert.ok(sug && sug.promptLine.includes('confirm'));
      assert.equal(detectMemorySuggestion('Remember that I am vegetarian.', true), null);
    },
  },
  {
    id: 'A07',
    name: 'compacts older turns once history exceeds 70% of context',
    async run() {
      const msgs: ChatMessage[] = [
        { role: 'system', content: 'sys' },
        ...Array.from({ length: 10 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `msg ${i} ${'hello '.repeat(60)}`,
        })),
      ];
      const out = compactConversationHistory(msgs, 400, 4);
      assert.equal(out.compacted, true);
      assert.equal(out.messages.length, 6);
    },
  },
  {
    id: 'A08',
    name: 'research-heavy prompt appends Scout hint without auto-delegation',
    async run() {
      const info = buildAssistantModePrompt(
        'Write a comprehensive report with citations comparing all EV batteries.',
        null,
      );
      assert.equal(info.suggestScout, true);
      assert.ok(info.promptAddendum.includes('Scout'));
    },
  },
  {
    id: 'A09',
    name: 'blocks shell, send, and web tools by default; unlocks web only when allowWebLookup=true',
    async run() {
      const tools: HarnessTool[] = ['save_memory', 'web_search', 'sandbox_run', 'gmail_send_message'].map(
        (name) => ({
          name,
          description: name,
          riskClass: name === 'gmail_send_message' ? 'send' : 'read',
          parameters: { type: 'object', properties: {} },
          execute: async () => 'ok',
        }),
      );
      const e = createSageHarness(tools);
      try {
        await (await e.harness.startRun(e.bot.id, e.thread.id, 'Hi', 'chat')).done;
        const names1 = (e.seen.at(-1)!.tools ?? []).map((t) => t.name);
        assert.ok(names1.includes('save_memory'));
        assert.ok(!names1.includes('web_search'));
        assert.ok(!names1.includes('sandbox_run'));
        assert.ok(!names1.includes('gmail_send_message'));

        e.harness.updateBot(e.bot.id, { roleSettings: { allowWebLookup: true } });
        await (await e.harness.startRun(e.bot.id, e.thread.id, 'Hi again', 'chat')).done;
        const names2 = (e.seen.at(-1)!.tools ?? []).map((t) => t.name);
        assert.ok(names2.includes('web_search'));
        assert.ok(!names2.includes('sandbox_run'));
      } finally {
        e.cleanup();
      }
    },
  },
  {
    id: 'A10',
    name: 'generates concise thread title and defaults Sage to read_only without computer',
    async run() {
      const d = roleBotDefaults('assistant');
      assert.equal(d.autonomyLevel, 'read_only');
      assert.equal(d.computerEnabled, false);
      assert.equal(isAssistantToolAllowed('delete_file', { allowWebLookup: true }), false);
      assert.ok(generateThreadTitle('Help me organize my monthly budget cleanly').length <= 55);
    },
  },
];

async function main(): Promise<void> {
  let failed = 0;
  for (const t of TASKS) {
    try {
      await t.run();
      console.log(`PASS [${t.id}] ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL [${t.id}] ${t.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log(`\nAssistant Eval Suite: ${TASKS.length - failed}/${TASKS.length} passed`);
  if (failed > 0) process.exit(1);
}

void main();
