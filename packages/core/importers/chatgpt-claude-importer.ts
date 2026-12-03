import type Database from 'better-sqlite3';
import {
  MAX_MEMORIES_PER_BOT,
  MAX_MEMORY_CHARS,
  type Bot,
  type BotMemory,
  type MemoryCategory,
  type ProviderId,
} from '@sanctum/contracts';
import { neutralizeDelimiterBreakout } from '../security/taint.js';
import { createRepositories } from '../storage/index.js';

export type MoveInSource = 'chatgpt' | 'claude';

export interface MoveInMemoryItem {
  readonly category: MemoryCategory;
  readonly content: string;
}

export interface MoveInPreview {
  readonly source: MoveInSource;
  readonly name: string;
  readonly job: string;
  readonly instructions: string;
  readonly memories: MoveInMemoryItem[];
  readonly warnings: string[];
}

export interface MoveInModelConfig {
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly avatar?: string | null;
}

export interface CommitMoveInResult {
  readonly bot: Bot;
  readonly memories: BotMemory[];
  readonly skippedMemories: number;
}

const DEFAULT_NAMES: Record<MoveInSource, string> = {
  chatgpt: 'ChatGPT Import',
  claude: 'Claude Import',
};

const DEFAULT_JOB = 'Personal assistant';

const PLACEHOLDER_ITEM_RE = /^(?:none|n\/a|na|null|nothing|empty|\(none\)|-\s*)$/i;

function sanitizeText(text: string): string {
  // Strip NUL bytes, normalize line endings, and neutralize untrusted delimiter breakouts.
  const cleaned = text.replace(/\0/g, '').replace(/\r\n?/g, '\n');
  return neutralizeDelimiterBreakout(cleaned).trim();
}

function truncateMemoryContent(text: string): { content: string; truncated: boolean } {
  const sanitized = sanitizeText(text).replace(/\s+/g, ' ');
  if (sanitized.length <= MAX_MEMORY_CHARS) {
    return { content: sanitized, truncated: false };
  }
  const budget = MAX_MEMORY_CHARS - 3;
  const slice = sanitized.slice(0, budget);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(budget * 0.6) ? slice.slice(0, lastSpace) : slice;
  return { content: `${cut.trimEnd()}...`, truncated: true };
}

function normalizeCategory(raw: unknown): MemoryCategory {
  if (typeof raw !== 'string') return 'fact';
  const lowered = raw.trim().toLowerCase();
  if (
    lowered === 'preference' ||
    lowered === 'preferences' ||
    lowered === 'pref' ||
    lowered === 'style'
  ) {
    return 'preference';
  }
  if (
    lowered === 'person' ||
    lowered === 'people' ||
    lowered === 'contact' ||
    lowered === 'contacts'
  ) {
    return 'person';
  }
  return 'fact';
}

function extractString(value: unknown): string {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) {
    const parts = value
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => sanitizeText(v));
    return parts.join('\n');
  }
  return '';
}

function extractJsonCandidate(rawText: string): string | null {
  // 1. Look for fenced ```json ... ``` or unlabeled ``` ... ``` blocks containing a JSON object.
  const fenceRegex = /```(?:json|JSON)?\s*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(rawText)) !== null) {
    const candidate = (match[1] ?? '').trim();
    if (candidate.startsWith('{') && candidate.endsWith('}')) {
      return candidate;
    }
  }

  // 2. Check if the entire trimmed text is a JSON object.
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return trimmed;
  }

  return null;
}

interface RawParsedProfile {
  name: string;
  job: string;
  instructions: string;
  rawMemories: Array<{ category: MemoryCategory; content: string }>;
}

function parseJsonProfile(obj: Record<string, unknown>): RawParsedProfile {
  const name =
    extractString(obj.name) ||
    extractString(obj.botName) ||
    extractString(obj.bot_name) ||
    extractString(obj.assistant_name) ||
    extractString(obj.assistantName);

  const job =
    extractString(obj.job) ||
    extractString(obj.role) ||
    extractString(obj.title) ||
    extractString(obj.description);

  const instructions =
    extractString(obj.instructions) ||
    extractString(obj.style) ||
    extractString(obj.system_instructions) ||
    extractString(obj.systemInstructions) ||
    extractString(obj.custom_instructions) ||
    extractString(obj.customInstructions) ||
    extractString(obj.instructions_and_style);

  const rawMemories: Array<{ category: MemoryCategory; content: string }> = [];

  const pushList = (items: unknown, category: MemoryCategory): void => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (typeof item === 'string') {
        rawMemories.push({ category, content: item });
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const text =
          extractString(rec.content) ||
          extractString(rec.text) ||
          extractString(rec.note) ||
          extractString(rec.value);
        if (text) {
          const itemCat = rec.category !== undefined ? normalizeCategory(rec.category) : category;
          rawMemories.push({ category: itemCat, content: text });
        }
      }
    }
  };

  pushList(obj.preferences, 'preference');
  pushList(obj.people, 'person');
  pushList(obj.facts, 'fact');

  if (Array.isArray(obj.memories)) {
    for (const item of obj.memories) {
      if (typeof item === 'string') {
        rawMemories.push({ category: 'fact', content: item });
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const text =
          extractString(rec.content) ||
          extractString(rec.text) ||
          extractString(rec.note) ||
          extractString(rec.value);
        if (text) {
          const cat = normalizeCategory(rec.category ?? rec.type);
          rawMemories.push({ category: cat, content: text });
        }
      }
    }
  } else if (obj.memories && typeof obj.memories === 'object') {
    const memObj = obj.memories as Record<string, unknown>;
    pushList(memObj.preferences, 'preference');
    pushList(memObj.people, 'person');
    pushList(memObj.facts, 'fact');
  }

  return { name, job, instructions, rawMemories };
}

type SectionKey = 'name' | 'job' | 'name_role' | 'instructions' | 'preference' | 'person' | 'fact';

function classifyHeading(rawHeading: string): SectionKey | null {
  const cleaned = rawHeading
    .replace(/^#+\s*/, '')
    .replace(/^\*{1,2}|\*{1,2}$/g, '')
    .replace(/:$/, '')
    .trim()
    .toLowerCase();

  if (/^(?:name\s*\/\s*role|name\s*&\s*role|name\s+and\s+role|identity|profile)$/.test(cleaned)) {
    return 'name_role';
  }
  if (/^(?:name|bot\s*name|assistant\s*name)$/.test(cleaned)) {
    return 'name';
  }
  if (/^(?:role|job|job\s*description|title)$/.test(cleaned)) {
    return 'job';
  }
  if (
    /^(?:instructions|style|instructions\s*\/\s*style|instructions\s*&\s*style|instructions\s+and\s+style|custom\s+instructions|system\s+instructions|communication\s+style)$/.test(
      cleaned,
    )
  ) {
    return 'instructions';
  }
  if (/^(?:preferences?|my\s+preferences?|working\s+preferences?)$/.test(cleaned)) {
    return 'preference';
  }
  if (/^(?:people|persons?|contacts?|key\s+people|relationships?|team)$/.test(cleaned)) {
    return 'person';
  }
  if (/^(?:facts?|background|context|notes?|memories|key\s+facts?)$/.test(cleaned)) {
    return 'fact';
  }
  return null;
}

function stripBulletPrefix(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, '')
    .trim();
}

function parseMarkdownProfile(rawText: string): RawParsedProfile {
  const lines = rawText.replace(/\0/g, '').replace(/\r\n?/g, '\n').split('\n');

  let name = '';
  let job = '';
  const instructionLines: string[] = [];
  const rawMemories: Array<{ category: MemoryCategory; content: string }> = [];

  let currentSection: SectionKey | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (currentSection === 'instructions' && instructionLines.length > 0) {
        instructionLines.push('');
      }
      continue;
    }

    // Check Markdown heading (# Heading)
    if (/^#{1,6}\s+/.test(trimmed)) {
      const headingSection = classifyHeading(trimmed);
      if (headingSection) {
        currentSection = headingSection;
        continue;
      }
    }

    // Check inline "Key: Value" or "**Key:** Value"
    const kvMatch = trimmed.match(/^(?:\*{1,2})?([A-Za-z][A-Za-z0-9 /&_-]{1,40})(?:\*{1,2})?:\s*(.*)$/);
    if (kvMatch) {
      const key = kvMatch[1] ?? '';
      const val = (kvMatch[2] ?? '').replace(/^\*{1,2}|\*{1,2}$/g, '').trim();
      const keySection = classifyHeading(key);
      if (keySection) {
        if (!val) {
          currentSection = keySection;
        } else if (keySection === 'name') {
          name = val;
        } else if (keySection === 'job') {
          job = val;
        } else if (keySection === 'name_role') {
          const split = val.split(/\s+[-—–|:]\s+/);
          if (split.length >= 2) {
            name = name || (split[0] ?? '').trim();
            job = job || split.slice(1).join(' - ').trim();
          } else {
            name = name || val;
          }
        } else if (keySection === 'instructions') {
          instructionLines.push(val);
          currentSection = 'instructions';
        } else {
          rawMemories.push({ category: keySection, content: val });
          currentSection = keySection;
        }
        continue;
      }
    }

    // Section body line
    if (!currentSection) {
      continue;
    }

    const item = stripBulletPrefix(trimmed);
    if (!item) continue;

    switch (currentSection) {
      case 'name':
        if (!name) name = item;
        break;
      case 'job':
        if (!job) job = item;
        break;
      case 'name_role': {
        if (!name) {
          const split = item.split(/\s+[-—–|]\s+/);
          if (split.length >= 2) {
            name = (split[0] ?? '').trim();
            job = job || split.slice(1).join(' - ').trim();
          } else {
            name = item;
          }
        } else if (!job) {
          job = item;
        }
        break;
      }
      case 'instructions':
        instructionLines.push(trimmed);
        break;
      case 'preference':
      case 'person':
      case 'fact':
        rawMemories.push({ category: currentSection, content: item });
        break;
    }
  }

  return {
    name: sanitizeText(name),
    job: sanitizeText(job),
    instructions: sanitizeText(instructionLines.join('\n')),
    rawMemories,
  };
}

/**
 * Deterministically parse a pasted ChatGPT or Claude export into an editable preview.
 * Handles both fenced/bare JSON and structured Markdown sections.
 * Never executes code, neutralizes delimiter breakout, truncates memories at 500 chars,
 * and caps total memories at 200 notes.
 */
export function parseMoveInExport(rawText: string, source: MoveInSource): MoveInPreview {
  const warnings: string[] = [];
  const normalizedInput = typeof rawText === 'string' ? rawText.replace(/\0/g, '') : '';

  if (!normalizedInput.trim()) {
    return {
      source,
      name: DEFAULT_NAMES[source],
      job: DEFAULT_JOB,
      instructions: '',
      memories: [],
      warnings: ['Import text was empty; using default profile fields.'],
    };
  }

  let parsed: RawParsedProfile | null = null;
  const jsonCandidate = extractJsonCandidate(normalizedInput);

  if (jsonCandidate !== null) {
    try {
      const data: unknown = JSON.parse(jsonCandidate);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        parsed = parseJsonProfile(data as Record<string, unknown>);
      } else {
        warnings.push('JSON block did not contain an object; fell back to Markdown parsing.');
      }
    } catch {
      warnings.push('Malformed JSON block detected; fell back to Markdown section parsing.');
    }
  }

  if (!parsed) {
    parsed = parseMarkdownProfile(normalizedInput);
  }

  let name = sanitizeText(parsed.name);
  let job = sanitizeText(parsed.job);
  let instructions = sanitizeText(parsed.instructions);

  if (!name) {
    name = DEFAULT_NAMES[source];
    warnings.push(`No assistant name found; defaulted to "${name}".`);
  }

  if (!job) {
    job = DEFAULT_JOB;
    warnings.push(`No role/job found; defaulted to "${job}".`);
  }

  if (!instructions && parsed.rawMemories.length === 0) {
    // Unstructured fallback: preserve sanitized text as instructions so user can edit it.
    instructions = sanitizeText(normalizedInput);
    warnings.push(
      'No structured sections or JSON fields were recognized; placed sanitized text into instructions.',
    );
  }

  // Clean, neutralize, deduplicate, truncate (<= 500 chars), and cap (<= 200 notes).
  const memories: MoveInMemoryItem[] = [];
  const seen = new Set<string>();
  let truncatedCount = 0;
  let cappedCount = 0;

  for (const rawMem of parsed.rawMemories) {
    const cleaned = sanitizeText(rawMem.content);
    if (!cleaned || PLACEHOLDER_ITEM_RE.test(cleaned)) {
      continue;
    }

    const { content, truncated } = truncateMemoryContent(cleaned);
    if (!content) continue;

    const dedupeKey = `${rawMem.category}:${content.toLowerCase()}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    if (memories.length >= MAX_MEMORIES_PER_BOT) {
      cappedCount += 1;
      continue;
    }

    if (truncated) {
      truncatedCount += 1;
    }

    memories.push({
      category: rawMem.category,
      content,
    });
  }

  if (truncatedCount > 0) {
    warnings.push(
      `Truncated ${truncatedCount} memory note(s) to the ${MAX_MEMORY_CHARS}-character limit.`,
    );
  }
  if (cappedCount > 0) {
    warnings.push(
      `Skipped ${cappedCount} memory note(s) exceeding the ${MAX_MEMORIES_PER_BOT}-note per-bot cap.`,
    );
  }

  return {
    source,
    name,
    job,
    instructions,
    memories,
    warnings,
  };
}

/**
 * Commit an edited Move-In preview into SQLite atomically:
 * - Creates the bot with ZERO auto-permissions (`autonomy_level = 'ask_first'`,
 *   `allow_send_as_user = 0`, `computer_enabled = 0`, zero secrets, zero integrations).
 * - Inserts all valid memories with `provenance = 'imported'`.
 */
export function commitMoveInImport(
  db: Database.Database,
  preview: MoveInPreview,
  modelConfig: MoveInModelConfig,
): CommitMoveInResult {
  const repos = createRepositories(db);

  const tx = db.transaction((): CommitMoveInResult => {
    const safeName = sanitizeText(preview.name) || DEFAULT_NAMES[preview.source];
    const safeJob = sanitizeText(preview.job) || DEFAULT_JOB;
    const safeInstructions = sanitizeText(preview.instructions);

    // Zero auto-permissions enforced unconditionally (REQ-016).
    const bot = repos.bots.create({
      name: safeName,
      job: safeJob,
      instructions: safeInstructions,
      avatar: modelConfig.avatar ?? null,
      providerId: modelConfig.providerId,
      modelId: modelConfig.modelId,
      autonomyLevel: 'ask_first',
      allowSendAsUser: false,
      computerEnabled: false,
    });

    const insertedMemories: BotMemory[] = [];
    const seen = new Set<string>();
    let skippedMemories = 0;

    for (const item of preview.memories) {
      if (insertedMemories.length >= MAX_MEMORIES_PER_BOT) {
        skippedMemories += 1;
        continue;
      }

      const { content } = truncateMemoryContent(item.content);
      if (!content || PLACEHOLDER_ITEM_RE.test(content)) {
        skippedMemories += 1;
        continue;
      }

      const dedupeKey = `${item.category}:${content.toLowerCase()}`;
      if (seen.has(dedupeKey)) {
        skippedMemories += 1;
        continue;
      }
      seen.add(dedupeKey);

      const created = repos.memories.create({
        botId: bot.id,
        category: item.category,
        content,
        pinned: false,
        provenance: 'imported',
      });
      insertedMemories.push(created);
    }

    return {
      bot,
      memories: insertedMemories,
      skippedMemories,
    };
  });

  return tx();
}
