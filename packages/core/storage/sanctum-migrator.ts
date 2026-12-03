import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  MAX_MEMORIES_PER_BOT,
  MAX_MEMORY_CHARS,
  type Bot,
  type MemoryCategory,
  type ProviderId,
  type SenderType,
} from '@sanctum/contracts';
import { StorageError, StorageRepositories } from './repositories.js';

export interface MigrateSanctumOptions {
  readonly db: Database.Database;
  readonly sourceDir: string;
  readonly targetDataDir: string;
  readonly providerId?: ProviderId;
  readonly modelId?: string;
}

export interface MigrateSanctumResult {
  readonly bot: Bot;
  readonly migratedThreads: number;
  readonly migratedMessages: number;
  readonly migratedMemories: number;
  readonly skippedMemories: number;
  readonly migratedVaultFiles: string[];
  readonly skippedItems: string[];
  readonly warnings: string[];
}

const EXPLICITLY_SKIPPED_ENTRIES = new Set([
  'runtime.json',
  'permission_rules.json',
  'feed-profile',
]);

function truncateAtWordBoundary(text: string, maxChars: number): string {
  const cleaned = text.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  const budget = Math.max(1, maxChars - 3);
  const slice = cleaned.slice(0, budget);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(budget * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}...`;
}

function normalizeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Support unix seconds or milliseconds
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  return undefined;
}

function normalizeMemoryCategory(raw: unknown): MemoryCategory {
  if (typeof raw !== 'string') return 'fact';
  const lower = raw.trim().toLowerCase();
  if (lower === 'preference' || lower === 'preferences' || lower === 'pref') {
    return 'preference';
  }
  if (lower === 'person' || lower === 'people' || lower === 'contact') {
    return 'person';
  }
  return 'fact';
}

function parseMemoryJsonFile(filePath: string): Array<{
  content: string;
  category: MemoryCategory;
  pinned: boolean;
  createdAt?: string;
}> {
  const rawText = fs.readFileSync(filePath, 'utf8').trim();
  if (!rawText) return [];
  const parsed: unknown = JSON.parse(rawText);

  let items: unknown[] = [];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.memories)) items = obj.memories;
    else if (Array.isArray(obj.notes)) items = obj.notes;
    else if (Array.isArray(obj.entries)) items = obj.entries;
    else if (Array.isArray(obj.items)) items = obj.items;
  }

  const results: Array<{
    content: string;
    category: MemoryCategory;
    pinned: boolean;
    createdAt?: string;
  }> = [];

  for (const item of items) {
    if (typeof item === 'string') {
      const content = truncateAtWordBoundary(item, MAX_MEMORY_CHARS);
      if (content) {
        results.push({ content, category: 'fact', pinned: false });
      }
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const rawContent =
        typeof rec.content === 'string'
          ? rec.content
          : typeof rec.text === 'string'
            ? rec.text
            : typeof rec.note === 'string'
              ? rec.note
              : typeof rec.value === 'string'
                ? rec.value
                : '';
      const content = truncateAtWordBoundary(rawContent, MAX_MEMORY_CHARS);
      if (!content) continue;
      results.push({
        content,
        category: normalizeMemoryCategory(rec.category ?? rec.type),
        pinned: rec.pinned === true,
        createdAt: normalizeIsoTimestamp(rec.createdAt ?? rec.created_at ?? rec.timestamp),
      });
    }
  }

  return results;
}

interface ParsedSessionMessage {
  readonly senderType: SenderType;
  readonly contentMd: string;
  readonly createdAt?: string;
}

function parseSessionJsonlFile(filePath: string): {
  title: string;
  createdAt?: string;
  messages: ParsedSessionMessage[];
} {
  const baseName = path.basename(filePath, path.extname(filePath));
  let title = baseName || 'Migrated Session';
  let sessionCreatedAt: string | undefined;
  const messages: ParsedSessionMessage[] = [];

  const rawText = fs.readFileSync(filePath, 'utf8');
  const lines = rawText.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    const rec = parsed as Record<string, unknown>;

    if (typeof rec.title === 'string' && rec.title.trim()) {
      title = rec.title.trim();
    }

    const ts = normalizeIsoTimestamp(
      rec.createdAt ?? rec.created_at ?? rec.timestamp ?? rec.ts,
    );
    if (!sessionCreatedAt && ts) {
      sessionCreatedAt = ts;
    }

    const rawContent =
      typeof rec.content_md === 'string'
        ? rec.content_md
        : typeof rec.content === 'string'
          ? rec.content
          : typeof rec.text === 'string'
            ? rec.text
            : '';

    if (!rawContent.trim()) {
      continue;
    }

    const roleRaw = String(rec.sender_type ?? rec.sender ?? rec.role ?? rec.kind ?? '')
      .trim()
      .toLowerCase();

    let senderType: SenderType;
    if (roleRaw === 'user' || roleRaw === 'human' || roleRaw === 'user_message') {
      senderType = 'user';
    } else if (
      roleRaw === 'assistant' ||
      roleRaw === 'bot' ||
      roleRaw === 'ai' ||
      roleRaw === 'assistant_message'
    ) {
      senderType = 'bot';
    } else if (roleRaw === 'system' || roleRaw === 'system_message') {
      senderType = 'system';
    } else {
      // Skip non-message ledger events that don't have a recognized message role
      continue;
    }

    messages.push({
      senderType,
      contentMd: rawContent,
      createdAt: ts,
    });
  }

  return { title, createdAt: sessionCreatedAt, messages };
}

function copyDirectoryContentsReadOnly(
  srcDir: string,
  destDir: string,
  prefix: string,
  copiedRelPaths: string[],
): void {
  if (!fs.existsSync(srcDir)) return;
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const destPath = path.join(destDir, rel);
    if (entry.isDirectory()) {
      copyDirectoryContentsReadOnly(srcPath, destDir, rel, copiedRelPaths);
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcPath, destPath);
      copiedRelPaths.push(rel.replace(/\\/g, '/'));
    }
  }
}

/**
 * Non-destructive one-time copy-migrator from legacy `%APPDATA%\Sanctum\` into
 * Sanctum Desktop (`04-data-model.md` §4):
 * - Creates a default bot named `"Sanctum"` with `autonomy_level = 'auto_read_only'`,
 *   `allow_send_as_user = 0` (permissions reset for safety).
 * - `sessions/*.jsonl` -> `threads` (`kind = 'direct'`) + `messages` preserving timestamps.
 * - `memory.json` & `workspaces/*\/memory.json` -> `bot_memories` (`provenance = 'sanctum_migrated'`,
 *   cleanly truncated at 500 chars, capped at 200).
 * - Workspace Document Vault items -> `<targetDataDir>/vault/<botId>/` linked to the bot's `rag` skill.
 * - Explicitly SKIPS `runtime.json`, `permission_rules.json`, and `feed-profile/`.
 * - Never modifies or deletes any file in `sourceDir`.
 */
export function migrateSanctumData(options: MigrateSanctumOptions): MigrateSanctumResult {
  const sourceDir = path.resolve(options.sourceDir);
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new StorageError('not_found', `Source Sanctum directory does not exist: ${sourceDir}`);
  }

  const repos = new StorageRepositories(options.db);
  const warnings: string[] = [];
  const skippedItems: string[] = [];

  // Record explicitly skipped legacy items if present (04-data-model.md §4)
  for (const entryName of EXPLICITLY_SKIPPED_ENTRIES) {
    const candidate = path.join(sourceDir, entryName);
    if (fs.existsSync(candidate)) {
      skippedItems.push(entryName);
    }
  }

  // Create default "Sanctum" bot with safe reset permissions
  const existingSanctum = repos.bots.list().find((b) => b.name === 'Sanctum');
  const bot =
    existingSanctum ??
    repos.bots.create({
      name: 'Sanctum',
      job: 'Migrated Sanctum assistant',
      instructions:
        'You are Sanctum, migrated from a previous local Sanctum installation. Permissions were reset to Auto read-only for safety.',
      providerId: options.providerId ?? 'ollama',
      modelId: options.modelId ?? 'qwen3:4b',
      autonomyLevel: 'auto_read_only',
      allowSendAsUser: false,
      computerEnabled: true,
    });

  // 1. Migrate sessions/*.jsonl -> threads + messages
  let migratedThreads = 0;
  let migratedMessages = 0;
  const sessionsDir = path.join(sourceDir, 'sessions');
  if (fs.existsSync(sessionsDir) && fs.statSync(sessionsDir).isDirectory()) {
    const sessionFiles = fs
      .readdirSync(sessionsDir)
      .filter((f) => f.toLowerCase().endsWith('.jsonl'))
      .sort();

    for (const fileName of sessionFiles) {
      const fullPath = path.join(sessionsDir, fileName);
      try {
        const parsed = parseSessionJsonlFile(fullPath);
        if (parsed.messages.length === 0) continue;

        const thread = repos.threads.create({
          kind: 'direct',
          title: parsed.title,
          primaryBotId: bot.id,
          createdAt: parsed.createdAt,
        });
        migratedThreads += 1;

        for (const msg of parsed.messages) {
          repos.messages.append({
            threadId: thread.id,
            senderType: msg.senderType,
            senderBotId: msg.senderType === 'bot' ? bot.id : null,
            contentMd: msg.contentMd,
            createdAt: msg.createdAt,
          });
          migratedMessages += 1;
        }
      } catch (err) {
        warnings.push(
          `Failed to migrate session "${fileName}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // 2. Migrate memory.json & workspaces/*/memory.json -> bot_memories
  const memoryFiles: string[] = [];
  const rootMemory = path.join(sourceDir, 'memory.json');
  if (fs.existsSync(rootMemory) && fs.statSync(rootMemory).isFile()) {
    memoryFiles.push(rootMemory);
  }

  const workspacesDir = path.join(sourceDir, 'workspaces');
  const workspaceDirs: Array<{ name: string; dir: string }> = [];
  if (fs.existsSync(workspacesDir) && fs.statSync(workspacesDir).isDirectory()) {
    const wsEntries = fs.readdirSync(workspacesDir, { withFileTypes: true });
    for (const entry of wsEntries) {
      if (!entry.isDirectory()) continue;
      const wsDir = path.join(workspacesDir, entry.name);
      workspaceDirs.push({ name: entry.name, dir: wsDir });

      // Skip workspace-level permission_rules.json / runtime.json if present
      for (const skippedName of ['permission_rules.json', 'runtime.json']) {
        if (fs.existsSync(path.join(wsDir, skippedName))) {
          skippedItems.push(`workspaces/${entry.name}/${skippedName}`);
        }
      }

      const wsMem = path.join(wsDir, 'memory.json');
      if (fs.existsSync(wsMem) && fs.statSync(wsMem).isFile()) {
        memoryFiles.push(wsMem);
      }
    }
  }

  let migratedMemories = 0;
  let skippedMemories = 0;
  const seenMemoryKeys = new Set(
    repos.memories.listByBot(bot.id).map((m) => m.content.toLowerCase()),
  );

  for (const memFile of memoryFiles) {
    try {
      const items = parseMemoryJsonFile(memFile);
      for (const item of items) {
        const key = item.content.toLowerCase();
        if (seenMemoryKeys.has(key)) {
          skippedMemories += 1;
          continue;
        }
        if (repos.memories.countByBot(bot.id) >= MAX_MEMORIES_PER_BOT) {
          skippedMemories += 1;
          continue;
        }
        repos.memories.create({
          botId: bot.id,
          category: item.category,
          content: item.content,
          pinned: item.pinned,
          provenance: 'sanctum_migrated',
          createdAt: item.createdAt,
        });
        seenMemoryKeys.add(key);
        migratedMemories += 1;
      }
    } catch (err) {
      warnings.push(
        `Failed to migrate memories from "${path.basename(memFile)}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 3. Migrate Document Vault items -> <targetDataDir>/vault/<botId>/ and link `rag` skill
  const targetVaultDir = path.join(path.resolve(options.targetDataDir), 'vault', bot.id);
  const migratedVaultFiles: string[] = [];

  const rootVaultDir = path.join(sourceDir, 'vault');
  if (fs.existsSync(rootVaultDir) && fs.statSync(rootVaultDir).isDirectory()) {
    copyDirectoryContentsReadOnly(rootVaultDir, targetVaultDir, '', migratedVaultFiles);
  }

  for (const ws of workspaceDirs) {
    for (const sub of ['vault', 'documents']) {
      const candidate = path.join(ws.dir, sub);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        copyDirectoryContentsReadOnly(candidate, targetVaultDir, ws.name, migratedVaultFiles);
      }
    }
  }

  if (migratedVaultFiles.length > 0) {
    repos.botSkills.upsert({
      botId: bot.id,
      skillId: 'rag',
      enabled: true,
      configJson: JSON.stringify({
        vaultDir: targetVaultDir,
        migratedFileCount: migratedVaultFiles.length,
      }),
    });
  }

  return {
    bot,
    migratedThreads,
    migratedMessages,
    migratedMemories,
    skippedMemories,
    migratedVaultFiles,
    skippedItems,
    warnings,
  };
}
