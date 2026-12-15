import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { MAX_MEMORY_CHARS, MemoryCategorySchema } from '@sanctum/contracts';
import type { HarnessTool } from '../harness/index.js';
import { StorageError, type StorageRepositories } from '../storage/index.js';
import { generateUnifiedDiff, type CheckpointStore } from './checkpoints.js';
import { extractDocumentText, isRichDocumentExtension } from './document-extract.js';
import { isCanonicalPathInside, type HostFolderSandbox } from './folder-sandbox.js';
import type { PlanModeManager } from './plan-mode.js';
import type { RagVault } from './rag-vault.js';
import { WindowsRecycleBinAdapter, type RecycleBinAdapter } from './recycle-bin.js';

const MAX_READ_BYTES = 512 * 1024;
const MAX_PDF_READ_BYTES = 10 * 1024 * 1024;
const MAX_CHECKPOINT_DELETE_BYTES = 10 * 1024 * 1024;

export interface LocalSuperpowerToolsOptions {
  readonly repos: StorageRepositories;
  readonly folderSandbox: HostFolderSandbox;
  readonly checkpointStore: CheckpointStore;
  readonly planModeManager?: PlanModeManager;
  readonly ragVault?: RagVault;
  readonly recycleBin?: RecycleBinAdapter;
}

const ListDirInputSchema = z.object({
  path: z.string().optional(),
});

const ReadFileInputSchema = z.object({
  path: z.string().min(1),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});

const SearchFilesInputSchema = z.object({
  query: z.string().min(1),
  path: z.string().optional(),
  maxResults: z.number().int().min(1).max(50).optional(),
});

const CreateFileInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  overwrite: z.boolean().optional(),
});

const EditFileInputSchema = z
  .object({
    path: z.string().min(1),
    target: z.string().optional(),
    replacement: z.string().optional(),
    content: z.string().optional(),
  })
  .refine(
    (v) =>
      typeof v.content === 'string' ||
      (typeof v.target === 'string' && typeof v.replacement === 'string'),
    { message: 'Provide either (target and replacement) or content.' },
  );

const DeleteFileInputSchema = z.object({
  path: z.string().min(1),
});

const MemorySaveInputSchema = z.object({
  category: MemoryCategorySchema.default('fact'),
  content: z.string().min(1).max(MAX_MEMORY_CHARS),
  pinned: z.boolean().optional(),
});

const MemorySearchInputSchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().min(1).max(50).optional(),
});

const MemoryDeleteInputSchema = z.object({
  memoryId: z.string().min(1),
});

const AskUserInputSchema = z.object({
  question: z.string().min(1).max(2000),
  choices: z.array(z.string().min(1).max(160)).max(6).optional(),
  allowCustom: z.boolean().optional(),
  selectedChoice: z.string().max(2000).optional(),
});

/**
 * Builds Sanctum's built-in local Superpower tools:
 * - Power 1 (`read_files`): `list_dir`, `read_file`, `search_files`
 * - Power 2 (`write_files`): `create_file`, `edit_file` (diffs + CheckpointStore + PlanModeManager)
 * - Power 3 (`delete_files`): `delete_file` (RecycleBinAdapter, always `ask`)
 * - Power 8 (`documents`): `rag_search` (via `RagVault` with PDF extraction & folder sync)
 * - Power 9 (`memory`): `memory_save`, `memory_search`, `memory_delete`
 */
export function createLocalSuperpowerTools(
  options: LocalSuperpowerToolsOptions,
): HarnessTool[] {
  const { repos, folderSandbox, checkpointStore, planModeManager, ragVault } = options;
  const recycleBin = options.recycleBin ?? new WindowsRecycleBinAdapter();

  const tools: HarnessTool[] = [
    // --- Power 1: read_files ---
    {
      name: 'list_dir',
      powerId: 'read_files',
      description: 'List files and folders inside a granted host directory.',
      riskClass: 'read',
      untrustedOutput: 'file',
      zodSchema: ListDirInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path inside a granted folder (optional if only one folder is granted).' },
        },
      },
      summarize: (args) =>
        `List directory ${typeof args.path === 'string' && args.path ? args.path : '(granted folder)'}`,
      execute: async (args, ctx) => {
        const parsed = ListDirInputSchema.parse(args);
        const dirPath = folderSandbox.resolveExistingDir(ctx.bot.id, parsed.path);
        const rawEntries = fs.readdirSync(dirPath, { withFileTypes: true });
        const entries: Array<{ name: string; kind: 'dir' | 'file'; sizeBytes?: number }> = [];

        for (const entry of rawEntries) {
          if (entries.length >= 200) break;
          if (entry.isSymbolicLink()) continue;
          const full = path.join(dirPath, entry.name);
          try {
            const real = fs.realpathSync(full);
            if (!isCanonicalPathInside(dirPath, real)) continue;
            const st = fs.statSync(real);
            entries.push({
              name: entry.name,
              kind: st.isDirectory() ? 'dir' : 'file',
              ...(st.isFile() ? { sizeBytes: st.size } : {}),
            });
          } catch {
            // Skip inaccessible entries
          }
        }

        return JSON.stringify({
          directory: dirPath,
          count: entries.length,
          entries,
        });
      },
    },
    {
      name: 'read_file',
      powerId: 'read_files',
      description: 'Read text content from a file inside a granted host folder.',
      riskClass: 'read',
      untrustedOutput: 'file',
      zodSchema: ReadFileInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'File path inside a granted folder.' },
          startLine: { type: 'integer', description: 'Optional 1-based start line.' },
          endLine: { type: 'integer', description: 'Optional 1-based end line.' },
        },
      },
      summarize: (args) => `Read file ${String(args.path ?? '')}`,
      execute: async (args, ctx) => {
        const parsed = ReadFileInputSchema.parse(args);
        const canonicalPath = folderSandbox.resolveExistingFile(ctx.bot.id, parsed.path);
        const stat = fs.statSync(canonicalPath);
        const isRichDoc = isRichDocumentExtension(canonicalPath);
        const maxSize = isRichDoc ? MAX_PDF_READ_BYTES : MAX_READ_BYTES;
        if (stat.size > maxSize) {
          throw new StorageError(
            'validation_error',
            `File "${canonicalPath}" (${stat.size} bytes) exceeds ${maxSize} byte read limit. Use startLine/endLine or search_files.`,
          );
        }

        const buf = fs.readFileSync(canonicalPath);
        const { extracted, text } = extractDocumentText(canonicalPath, buf);
        if (!extracted) {
          throw new StorageError('validation_error', `File "${canonicalPath}" appears to be binary.`);
        }

        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        const start = Math.max(1, parsed.startLine ?? 1);
        const end = Math.min(lines.length, parsed.endLine ?? lines.length);
        const sliced = lines.slice(start - 1, end).join('\n');

        return JSON.stringify({
          path: canonicalPath,
          totalLines: lines.length,
          startLine: start,
          endLine: end,
          content: sliced,
        });
      },
    },
    {
      name: 'search_files',
      powerId: 'read_files',
      description: 'Search filenames and text content inside a granted host folder.',
      riskClass: 'read',
      untrustedOutput: 'file',
      zodSchema: SearchFilesInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Case-insensitive text or filename query.' },
          path: { type: 'string', description: 'Optional directory path inside a granted folder.' },
          maxResults: { type: 'integer', description: 'Maximum matches to return (1..50).' },
        },
      },
      summarize: (args) => `Search files for "${String(args.query ?? '')}"`,
      execute: async (args, ctx) => {
        const parsed = SearchFilesInputSchema.parse(args);
        const rootDir = folderSandbox.resolveExistingDir(ctx.bot.id, parsed.path);
        const needle = parsed.query.toLowerCase();
        const maxResults = parsed.maxResults ?? 25;
        const matches: Array<{ path: string; line?: number; preview: string }> = [];

        const walk = (dir: string) => {
          if (matches.length >= maxResults) return;
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            if (matches.length >= maxResults) break;
            if (entry.isSymbolicLink()) continue;
            if (entry.name === 'node_modules' || entry.name === '.git') continue;
            const full = path.join(dir, entry.name);
            let real: string;
            try {
              if (fs.lstatSync(full).isSymbolicLink()) continue;
              real = fs.realpathSync(full);
            } catch {
              continue;
            }
            if (!isCanonicalPathInside(rootDir, real)) continue;

            if (entry.isDirectory()) {
              walk(real);
              continue;
            }
            if (!entry.isFile()) continue;

            if (entry.name.toLowerCase().includes(needle)) {
              matches.push({ path: real, preview: `Filename match: ${entry.name}` });
              if (matches.length >= maxResults) break;
            }

            try {
              const st = fs.statSync(real);
              const rich = isRichDocumentExtension(real);
              if (st.size > (rich ? MAX_PDF_READ_BYTES : MAX_READ_BYTES)) continue;
              const buf = fs.readFileSync(real);
              const { extracted, text } = extractDocumentText(real, buf);
              if (!extracted) continue;
              const lines = text.replace(/\r\n?/g, '\n').split('\n');
              for (let idx = 0; idx < lines.length; idx += 1) {
                if (lines[idx]!.toLowerCase().includes(needle)) {
                  matches.push({
                    path: real,
                    line: idx + 1,
                    preview: lines[idx]!.trim().slice(0, 200),
                  });
                  if (matches.length >= maxResults) break;
                }
              }
            } catch {
              // Skip unreadable file
            }
          }
        };

        walk(rootDir);
        return JSON.stringify({
          directory: rootDir,
          query: parsed.query,
          matches,
        });
      },
    },

    // --- Power 2: write_files ---
    {
      name: 'create_file',
      powerId: 'write_files',
      description: 'Create a new text file (or overwrite when overwrite=true) inside a granted host folder.',
      riskClass: 'bot_local_write',
      zodSchema: CreateFileInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'Target file path inside a granted folder.' },
          content: { type: 'string', description: 'UTF-8 content to write.' },
          overwrite: { type: 'boolean', description: 'Allow overwriting an existing file (default false).' },
        },
      },
      summarize: (args) => `Create file ${String(args.path ?? '')}`,
      execute: async (args, ctx) => {
        const parsed = CreateFileInputSchema.parse(args);
        planModeManager?.assertMutationAllowed(ctx.bot.id);
        const canonicalPath = folderSandbox.resolveWritableFilePath(ctx.bot.id, parsed.path);
        const existed = fs.existsSync(canonicalPath);
        if (existed && !parsed.overwrite) {
          throw new StorageError(
            'conflict',
            `File "${canonicalPath}" already exists. Use edit_file or pass overwrite=true.`,
          );
        }

        const beforeText = existed ? fs.readFileSync(canonicalPath, 'utf8') : '';
        const cp = checkpointStore.createHostCheckpoint(
          ctx.bot.id,
          canonicalPath,
          existed ? 'Pre-overwrite create_file snapshot' : 'Pre-create_file snapshot',
        );

        fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
        fs.writeFileSync(canonicalPath, parsed.content, 'utf8');
        const diffText = generateUnifiedDiff(canonicalPath, beforeText, parsed.content);

        ctx.setInvocationMeta?.({
          diffText,
          checkpointId: cp.id,
          detail: { path: canonicalPath, created: !cp.existed },
        });

        return JSON.stringify({
          ok: true,
          path: canonicalPath,
          checkpointId: cp.id,
          diffText,
        });
      },
    },
    {
      name: 'edit_file',
      powerId: 'write_files',
      description: 'Edit an existing text file inside a granted host folder, recording a checkpoint and unified diff.',
      riskClass: 'bot_local_write',
      zodSchema: EditFileInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Existing file path inside a granted folder.' },
          target: { type: 'string', description: 'Exact text snippet to replace.' },
          replacement: { type: 'string', description: 'Replacement text.' },
          content: { type: 'string', description: 'Full replacement file content (alternative to target/replacement).' },
        },
      },
      summarize: (args) => `Edit file ${String(args.path ?? '')}`,
      execute: async (args, ctx) => {
        const parsed = EditFileInputSchema.parse(args);
        planModeManager?.assertMutationAllowed(ctx.bot.id);
        const canonicalPath = folderSandbox.resolveExistingFile(ctx.bot.id, parsed.path);
        const beforeText = fs.readFileSync(canonicalPath, 'utf8');

        let afterText: string;
        if (typeof parsed.content === 'string') {
          afterText = parsed.content;
        } else {
          const target = parsed.target!;
          const replacement = parsed.replacement!;
          if (!beforeText.includes(target)) {
            throw new StorageError(
              'validation_error',
              `Target text was not found in "${canonicalPath}".`,
            );
          }
          afterText = beforeText.replace(target, replacement);
        }

        const cp = checkpointStore.createHostCheckpoint(
          ctx.bot.id,
          canonicalPath,
          'Pre-edit_file snapshot',
        );
        fs.writeFileSync(canonicalPath, afterText, 'utf8');
        const diffText = generateUnifiedDiff(canonicalPath, beforeText, afterText);

        ctx.setInvocationMeta?.({
          diffText,
          checkpointId: cp.id,
          detail: { path: canonicalPath },
        });

        return JSON.stringify({
          ok: true,
          path: canonicalPath,
          checkpointId: cp.id,
          diffText,
        });
      },
    },

    // --- Power 3: delete_files ---
    {
      name: 'delete_file',
      powerId: 'delete_files',
      description: 'Move a file inside a granted host folder to the Windows Recycle Bin (always asks first).',
      riskClass: 'delete',
      zodSchema: DeleteFileInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'File path inside a granted folder to move to Recycle Bin.' },
        },
      },
      summarize: (args) => `Move ${String(args.path ?? '')} to Recycle Bin`,
      execute: async (args, ctx) => {
        const parsed = DeleteFileInputSchema.parse(args);
        const canonicalPath = folderSandbox.resolveExistingFile(ctx.bot.id, parsed.path);
        const stat = fs.statSync(canonicalPath);

        let checkpointId: string | undefined;
        if (stat.size <= MAX_CHECKPOINT_DELETE_BYTES) {
          const cp = checkpointStore.createHostCheckpoint(
            ctx.bot.id,
            canonicalPath,
            'Pre-delete Recycle Bin snapshot',
          );
          checkpointId = cp.id;
        }

        await recycleBin.moveToRecycleBin(canonicalPath);

        ctx.setInvocationMeta?.({
          checkpointId,
          detail: { path: canonicalPath, movedToRecycleBin: true },
        });

        return JSON.stringify({
          ok: true,
          path: canonicalPath,
          movedToRecycleBin: true,
          ...(checkpointId ? { checkpointId } : {}),
        });
      },
    },

    // --- Power 9: memory ---
    {
      name: 'memory_save',
      powerId: 'memory',
      description: 'Save a persistent memory note (<= 500 chars, max 200 notes) for the current bot.',
      riskClass: 'memory',
      zodSchema: MemorySaveInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['content'],
        properties: {
          category: { type: 'string', enum: ['preference', 'person', 'fact'] },
          content: { type: 'string', description: 'Concise note (1..500 characters).' },
          pinned: { type: 'boolean' },
        },
      },
      summarize: (args) =>
        `Save memory (${String(args.category ?? 'fact')}): ${String(args.content ?? '').slice(0, 60)}`,
      execute: async (args, ctx) => {
        const parsed = MemorySaveInputSchema.parse(args);
        const mem = repos.memories.create({
          botId: ctx.bot.id,
          category: parsed.category,
          content: parsed.content,
          pinned: parsed.pinned ?? false,
          provenance: 'bot_approved',
        });
        return JSON.stringify({ ok: true, memory: mem });
      },
    },
    {
      name: 'memory_search',
      powerId: 'memory',
      description: 'Search the current bot\'s saved memory notes.',
      riskClass: 'read',
      zodSchema: MemorySearchInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
      summarize: (args) => `Search memories for "${String(args.query ?? '')}"`,
      execute: async (args, ctx) => {
        const parsed = MemorySearchInputSchema.parse(args);
        const terms = parsed.query
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t.length >= 2);
        const all = repos.memories.listByBot(ctx.bot.id);
        const matched = all
          .map((mem) => {
            const lower = mem.content.toLowerCase();
            const score = terms.reduce((acc, term) => (lower.includes(term) ? acc + 1 : acc), 0);
            return { mem, score };
          })
          .filter((entry) => entry.score > 0 || entry.mem.content.toLowerCase().includes(parsed.query.toLowerCase()))
          .sort((a, b) => b.score - a.score)
          .slice(0, parsed.limit ?? 10)
          .map((entry) => entry.mem);

        return JSON.stringify({ query: parsed.query, memories: matched });
      },
    },
    {
      name: 'memory_delete',
      powerId: 'memory',
      description: 'Delete one of the current bot\'s memory notes by ID.',
      riskClass: 'memory',
      zodSchema: MemoryDeleteInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['memoryId'],
        properties: {
          memoryId: { type: 'string' },
        },
      },
      summarize: (args) => `Delete memory ${String(args.memoryId ?? '')}`,
      execute: async (args, ctx) => {
        const parsed = MemoryDeleteInputSchema.parse(args);
        const existing = repos.memories.getById(parsed.memoryId);
        if (!existing || existing.botId !== ctx.bot.id) {
          throw new StorageError('not_found', `Memory "${parsed.memoryId}" not found for this bot.`);
        }
        const deleted = repos.memories.delete(parsed.memoryId);
        return JSON.stringify({ ok: deleted, memoryId: parsed.memoryId });
      },
    },
    {
      name: 'ask_user',
      description:
        'Ask the user a focused question with optional one-tap choices. Pauses the run until the user answers.',
      riskClass: 'question',
      zodSchema: AskUserInputSchema as unknown as z.ZodType<Record<string, unknown>>,
      parameters: {
        type: 'object',
        required: ['question'],
        properties: {
          question: { type: 'string', description: 'Clear question for the user.' },
          choices: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional 2-6 short one-tap answer choices.',
          },
          allowCustom: {
            type: 'boolean',
            description: 'Whether the user may enter a custom answer (defaults to true).',
          },
        },
      },
      summarize: (args) => String(args.question ?? 'Question for user').slice(0, 140),
      execute: async (args) => {
        const parsed = AskUserInputSchema.parse(args);
        const answer =
          typeof parsed.selectedChoice === 'string' && parsed.selectedChoice.trim().length > 0
            ? parsed.selectedChoice.trim()
            : parsed.choices && parsed.choices.length > 0
              ? parsed.choices[0]!
              : 'Confirmed';
        return JSON.stringify({
          ok: true,
          question: parsed.question,
          answer,
        });
      },
    },
  ];

  if (ragVault) {
    tools.push(ragVault.buildSearchTool({ powerId: 'documents', folderSandbox }));
  }

  return tools;
}
