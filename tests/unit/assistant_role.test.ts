import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
  type AssistantMode,
  type HarnessTool,
} from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';

const SIXTY_PROMPTS: ReadonlyArray<[string, AssistantMode]> = [
  // 12 answer
  ['What is the capital of Japan?', 'answer'],
  ['Explain how HTTPS works simply.', 'answer'],
  ['Why is the sky blue?', 'answer'],
  ['What does HTTP 429 mean?', 'answer'],
  ['How many grams are in an ounce?', 'answer'],
  ['What is the difference between RAM and SSD?', 'answer'],
  ['Who wrote Pride and Prejudice?', 'answer'],
  ['When was Python first released?', 'answer'],
  ['Can dogs eat blueberries?', 'answer'],
  ['What is compound interest?', 'answer'],
  ['How does a heat pump work?', 'answer'],
  ['Is SQLite threadsafe?', 'answer'],
  // 12 write
  ['Write a polite email to decline a meeting.', 'write'],
  ['Draft an announcement for our v2 release.', 'write'],
  ['Rewrite this paragraph to sound more concise.', 'write'],
  ['Make this message more formal please.', 'write'],
  ['Translate this note into Spanish.', 'write'],
  ['Proofread my cover letter for typos.', 'write'],
  ['Rephrase this sentence in a warmer tone.', 'write'],
  ['Compose a thank-you note for my mentor.', 'write'],
  ['Write a short bio for my speaker profile.', 'write'],
  ['Draft a blog post intro about local AI.', 'write'],
  ['Polish this speech opening for clarity.', 'write'],
  ['Write a quick caption for a launch photo.', 'write'],
  // 12 brainstorm
  ['Brainstorm names for a coffee shop.', 'brainstorm'],
  ['Give me ideas for a weekend side project.', 'brainstorm'],
  ['Suggest some titles for my talk on privacy.', 'brainstorm'],
  ['Come up with creative ways to onboard new hires.', 'brainstorm'],
  ['Brainstorm gift ideas for a book lover.', 'brainstorm'],
  ['Pitch me a few concepts for a puzzle game.', 'brainstorm'],
  ['Suggest topics for a developer newsletter.', 'brainstorm'],
  ['Ideate angles for a product launch video.', 'brainstorm'],
  ['Think of 5 ways to make standups faster.', 'brainstorm'],
  ['Ideas for a rainy afternoon with kids?', 'brainstorm'],
  ['Suggest a few names for a note-taking app.', 'brainstorm'],
  ['Come up with themes for our team offsite.', 'brainstorm'],
  // 12 summarize
  ['Summarize this article for me.', 'summarize'],
  ['Give me a tl;dr of the meeting notes below.', 'summarize'],
  ['What are the key takeaways from this report?', 'summarize'],
  ['Condense this three-page memo into one paragraph.', 'summarize'],
  ['Recap the main points of this discussion.', 'summarize'],
  ['Sum up this chapter in 5 lines.', 'summarize'],
  ['Turn this transcript into bullet points for the team.', 'summarize'],
  ['Give me a brief overview of this spec.', 'summarize'],
  ['Provide a summary of the quarterly results.', 'summarize'],
  ['Summarise the customer feedback below.', 'summarize'],
  ['TLDR of these release notes please.', 'summarize'],
  ['Extract the key takeaways from this thread.', 'summarize'],
  // 12 plan
  ['Plan a 3-day trip to Lisbon.', 'plan'],
  ['Help me build a study plan for algorithms.', 'plan'],
  ['Create a checklist for moving apartments.', 'plan'],
  ['Give me a step-by-step roadmap to learn Rust.', 'plan'],
  ['Draft an itinerary for our Tokyo visit.', 'plan'],
  ['Make a weekly plan for marathon training.', 'plan'],
  ['How should I prepare for a system design interview?', 'plan'],
  ['Organize an agenda for our 1-hour kickoff.', 'plan'],
  ['Create an action plan to pay off student loans.', 'plan'],
  ['Build a workout plan for 3 days a week.', 'plan'],
  ['Plan our product launch milestones for Q2.', 'plan'],
  ['Help me schedule my week around deep work.', 'plan'],
];

class CapturingProvider implements IModelProvider {
  public readonly providerId = 'mock' as const;
  public readonly seen: ChatRequest[] = [];
  constructor(private readonly contextLength = 8192) {}
  public async listModels() {
    return [{ id: 'm', name: 'm', providerId: 'mock' as const }];
  }
  public async getCapabilities() {
    return { tools: true, vision: false, thinking: false, contextLength: this.contextLength, sizeBytes: 0 };
  }
  public async unload(): Promise<void> {}
  public async streamChat(req: ChatRequest, onDelta: (d: StreamDelta) => void): Promise<TurnResult> {
    this.seen.push(req);
    onDelta({ type: 'text', text: 'Here you go.' });
    return { content: 'Here you go.', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };
  }
}

describe('assistant role (Sage, spec/09 §7)', () => {
  it('routes >= 90% accurately on the 60-prompt fixture', () => {
    expect(SIXTY_PROMPTS).toHaveLength(60);
    let hits = 0;
    for (const [prompt, expected] of SIXTY_PROMPTS) {
      if (routeAssistantMode(prompt) === expected) hits += 1;
    }
    expect(hits / SIXTY_PROMPTS.length).toBeGreaterThanOrEqual(0.9);
  });

  it('suggests memory with confirmation when clean, and suppresses when tainted', () => {
    const clean = detectMemorySuggestion('I prefer bullet points over long paragraphs.', false);
    expect(clean).not.toBeNull();
    expect(clean!.promptLine).toContain('ask user to confirm');
    expect(detectMemorySuggestion('I prefer bullet points over long paragraphs.', true)).toBeNull();
  });

  it('compacts history past 70% context and generates concise titles', () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'You are Sage.' },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Turn ${i} ${'word '.repeat(80)}`,
      })),
    ];
    const res = compactConversationHistory(msgs, 500, 4);
    expect(res.compacted).toBe(true);
    expect(res.droppedCount).toBe(8);
    expect(res.messages[1]!.content).toContain('Earlier conversation summary');
    expect(res.messages).toHaveLength(6); // system + summary + 4 recent

    expect(generateThreadTitle('   # How do I bake sourdough bread at home?\n\nDetails...')).toBe(
      'How do I bake sourdough bread at home? Details...',
    );
  });

  it('enforces tool narrowing in AgentHarness: no shell/send, web only when allowWebLookup=true', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-sage-'));
    const db = openDatabase({ filename: ':memory:' });
    try {
      const dummyTools: HarnessTool[] = [
        'save_memory',
        'rag_search',
        'web_search',
        'read_url',
        'sandbox_run',
        'gmail_send_message',
      ].map((name) => ({
        name,
        description: name,
        riskClass: name === 'gmail_send_message' ? 'send' : 'read',
        parameters: { type: 'object', properties: {} },
        execute: async () => 'ok',
      }));

      const provider = new CapturingProvider();
      const harness = new AgentHarness({
        db,
        providers: new Map([['mock', provider]]),
        auditLog: new AuditLog({
          auditPath: path.join(tmp, 'a.jsonl'),
          headPath: path.join(tmp, 'h.json'),
          hmacKey: Buffer.alloc(32, 5),
        }),
        tools: dummyTools,
      });

      const sage = harness.createBot({
        ...roleBotDefaults('assistant'),
        providerId: 'mock',
        modelId: 'm',
      });
      const thread = harness.repos.threads.create({ title: 'Chat', primaryBotId: sage.id });

      // Default: allowWebLookup is unset/false -> only save_memory + rag_search exposed
      await (
        await harness.startRun(sage.id, thread.id, 'Brainstorm names for a bakery', 'chat')
      ).done;
      const req1 = provider.seen.at(-1)!;
      const toolNames1 = (req1.tools ?? []).map((t) => t.name);
      expect(toolNames1).toContain('save_memory');
      expect(toolNames1).not.toContain('web_search');
      expect(toolNames1).not.toContain('sandbox_run');
      expect(toolNames1).not.toContain('gmail_send_message');
      expect(req1.messages[0]!.content).toContain('Mode: Brainstorm.');

      // Enable allowWebLookup: web_search & read_url now allowed; shell/send still blocked
      harness.updateBot(sage.id, { roleSettings: { allowWebLookup: true } });
      await (
        await harness.startRun(
          sage.id,
          thread.id,
          'Do a deep research comprehensive report with citations on batteries',
          'chat',
        )
      ).done;
      const req2 = provider.seen.at(-1)!;
      const toolNames2 = (req2.tools ?? []).map((t) => t.name);
      expect(toolNames2).toContain('web_search');
      expect(toolNames2).toContain('read_url');
      expect(toolNames2).not.toContain('sandbox_run');
      expect(toolNames2).not.toContain('gmail_send_message');
      expect(req2.messages[0]!.content).toContain('ask Scout');

      // Pure predicate check
      expect(isAssistantToolAllowed('web_search', { allowWebLookup: false })).toBe(false);
      expect(isAssistantToolAllowed('web_search', { allowWebLookup: true })).toBe(true);
      expect(buildAssistantModePrompt('Summarize this', null).mode).toBe('summarize');
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
