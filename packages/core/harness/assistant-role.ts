import type { ChatMessage, RoleSettings } from '@sanctum/contracts';

/**
 * Normal Chatbot / Assistant ("Sage") role helpers (spec/09 §7).
 * Fast, lightweight, rule-first mode routing, user-confirmed memory suggestions,
 * rolling 70% context compaction, title generation, and optional web lookup filtering.
 */

export type AssistantMode = 'answer' | 'write' | 'brainstorm' | 'summarize' | 'plan';

const MODE_PATTERNS: ReadonlyArray<{ mode: AssistantMode; patterns: readonly RegExp[] }> = [
  {
    mode: 'summarize',
    patterns: [
      /\b(summarize|summarise|summary|tl;?dr|key takeaways|condense|recap|brief overview of this|sum up|bullet points? (?:for|of)|main points? of)\b/i,
    ],
  },
  {
    mode: 'brainstorm',
    patterns: [
      /\b(brainstorm|ideas? for|come up with|suggest (?:some |a few )?(?:names|titles|topics|angles|concepts|ways|gift ideas)|ideate|pitch me|creative ways|think of (?:\d+|some|a few) )\b/i,
    ],
  },
  {
    mode: 'write',
    patterns: [
      /\b(write (?:me |a |an )?|draft (?:a |an )?|rewrite|rephrase|polish|proofread|edit this|translate|make (?:this|it) (?:more |less )?(?:formal|casual|concise|polite|friendly|professional)|tone|compose (?:a |an )?|reply to this|cover letter|email to|blog post|essay|speech|caption|bio)\b/i,
    ],
  },
  {
    mode: 'plan',
    patterns: [
      /\b(plan (?:a |my |our |the )?|itinerary|schedule|roadmap|checklist|step[- ]by[- ]step|action plan|organize|organise|agenda|study plan|workout plan|trip to|how should i prepare|milestones|weekly plan)\b/i,
    ],
  },
];

/** Deterministic rule-based mode router (spec/09 §7.2, target >= 90% on 60-prompt fixture). */
export function routeAssistantMode(userText: string): AssistantMode {
  const text = userText.trim();
  if (!text) return 'answer';
  for (const { mode, patterns } of MODE_PATTERNS) {
    if (patterns.some((p) => p.test(text))) {
      return mode;
    }
  }
  return 'answer';
}

const MODE_FRAGMENTS: Record<AssistantMode, string> = {
  answer:
    'Mode: Answer. Give a clear, direct answer first (short by default), then offer to go deeper if helpful.',
  write:
    'Mode: Write. Ask about audience or tone only if genuinely unclear; otherwise produce one strong draft immediately, then briefly offer 1-2 tone or length variants.',
  brainstorm:
    'Mode: Brainstorm. Diverge with distinct ideas first, cluster them into 2-3 themes, and clearly recommend the top 3.',
  summarize:
    'Mode: Summarize. Lead with a 1-2 sentence overview, then concise bullet takeaways and any concrete action items.',
  plan:
    'Mode: Plan. Give a realistic, ordered step-by-step plan with a clear immediate first step.',
};

/** Detect research-heavy prompts where Sage should hint at Scout (hint only, never auto-delegates). */
export function isResearchHeavyPrompt(userText: string): boolean {
  return /\b(deep research|comprehensive report|literature review|compare all|market analysis|with citations|cite sources|exhaustive comparison|multi-source|fact[- ]check all)\b/i.test(
    userText,
  );
}

/** Build short mode-specific prompt addendum for Sage (stays tiny for 4B models). */
export function buildAssistantModePrompt(
  userText: string,
  roleSettings?: RoleSettings | null,
): { mode: AssistantMode; promptAddendum: string; suggestScout: boolean } {
  const mode = routeAssistantMode(userText);
  const parts = [MODE_FRAGMENTS[mode]];
  if (roleSettings?.allowWebLookup) {
    parts.push('Web lookup is enabled: when you look something up, include inline source links.');
  }
  const suggestScout = isResearchHeavyPrompt(userText);
  if (suggestScout) {
    parts.push(
      'This looks like a deep research question. Answer what you can concisely and mention once that the user can ask Scout for a full cited deep dive.',
    );
  }
  return { mode, promptAddendum: parts.join('\n'), suggestScout };
}

export interface MemorySuggestion {
  readonly candidateFact: string;
  readonly promptLine: string;
}

const MEMORY_TRIGGER_PATTERNS: readonly RegExp[] = [
  /\b(?:remember that|don't forget that|keep in mind that)\s+([^.!?\n]{6,180})/i,
  /\b(?:i prefer|i always prefer|i like my|please always|call me)\s+([^.!?\n]{4,140})/i,
  /\b(?:my timezone is|i live in|my role is|i work as|my name is)\s+([^.!?\n]{3,120})/i,
];

/**
 * Detect lasting user preferences worth suggesting for memory (spec/09 §7.2).
 * NEVER saves silently; suppressed completely when the run is tainted.
 */
export function detectMemorySuggestion(
  userText: string,
  isTainted: boolean,
): MemorySuggestion | null {
  if (isTainted) return null;
  for (const pat of MEMORY_TRIGGER_PATTERNS) {
    const m = pat.exec(userText);
    if (m?.[0]) {
      const candidateFact = m[0].trim().slice(0, 200);
      return {
        candidateFact,
        promptLine: `Memory suggestion (ask user to confirm before calling save_memory): "${candidateFact}". Never save without explicit user confirmation.`,
      };
    }
  }
  return null;
}

function approxTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Rolling summary compaction at 70% of contextLength (spec/09 §7.2).
 * Preserves the system message and most recent turns while compressing older turns.
 */
export function compactConversationHistory(
  messages: readonly ChatMessage[],
  contextLength: number,
  recentKeep = 6,
): { messages: ChatMessage[]; compacted: boolean; droppedCount: number } {
  if (messages.length <= recentKeep + 1) {
    return { messages: [...messages], compacted: false, droppedCount: 0 };
  }
  const threshold = Math.floor(contextLength * 0.7);
  const totalTokens = messages.reduce((sum, m) => sum + approxTokens(m.content), 0);
  if (totalTokens <= threshold) {
    return { messages: [...messages], compacted: false, droppedCount: 0 };
  }

  const system = messages[0]!;
  const rest = messages.slice(1);
  const splitIdx = Math.max(0, rest.length - recentKeep);
  const older = rest.slice(0, splitIdx);
  const recent = rest.slice(splitIdx);
  if (older.length === 0) {
    return { messages: [...messages], compacted: false, droppedCount: 0 };
  }

  const bullets = older
    .map((m) => {
      const label = m.role === 'user' ? 'User' : 'Assistant';
      const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 120);
      return `- ${label}: ${snippet}${m.content.length > 120 ? '…' : ''}`;
    })
    .slice(-12);

  const summaryMsg: ChatMessage = {
    role: 'system',
    content: `Earlier conversation summary (${older.length} compacted turn(s)):\n${bullets.join('\n')}`,
  };

  return {
    messages: [system, summaryMsg, ...recent],
    compacted: true,
    droppedCount: older.length,
  };
}

/** Generate a short, clean thread title from the first user message. */
export function generateThreadTitle(firstUserMessage: string, maxLen = 54): string {
  const cleaned = firstUserMessage
    .replace(/[`*_#>\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'New chat';
  if (cleaned.length <= maxLen) return cleaned;
  const cut = cleaned.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

const ASSISTANT_BASE_TOOLS = new Set([
  'save_memory',
  'rag_search',
  'read_file',
  'read_files',
  'ask_user',
  'read_skill',
]);

const ASSISTANT_WEB_TOOLS = new Set(['web_search', 'read_url', 'web_read']);

/** Tool allowlist predicate for the Assistant role (spec/09 §7.2). */
export function isAssistantToolAllowed(
  toolName: string,
  roleSettings?: RoleSettings | null,
): boolean {
  if (ASSISTANT_BASE_TOOLS.has(toolName)) return true;
  if (roleSettings?.allowWebLookup === true && ASSISTANT_WEB_TOOLS.has(toolName)) return true;
  return false;
}
