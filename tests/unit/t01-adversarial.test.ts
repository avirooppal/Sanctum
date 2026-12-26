import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalSchema,
  BotMemorySchema,
  BotSchema,
  ErrorCodeSchema,
  ProtocolErrorSchema,
  ProtocolEventSchema,
  RunSchema,
  UsageDailySchema,
  type StreamDelta,
} from '@sanctum/contracts';
import { MockContainerRuntime } from '@sanctum/core/computer';
import { MockModelProvider } from '@sanctum/core/providers';
import { listAppliedMigrations, openDatabase, runMigrations } from '@sanctum/core/storage';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const checkerScript = path.join(repoRoot, 'scripts/check-boundaries.mjs');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFixtureRepo(files: Record<string, string>): string {
  const dir = createTempDir('sanctum-adv-boundary-');
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return dir;
}

function runBoundaryChecker(targetRoot: string) {
  return spawnSync(process.execPath, [checkerScript, '--root', targetRoot], {
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 1. Boundary Linter Adversarial Tests (scripts/check-boundaries.mjs)
// ============================================================================
describe('Adversarial: Boundary Linter (scripts/check-boundaries.mjs)', () => {
  it('catches dynamic import("node:fs") in apps/desktop/renderer', () => {
    const dir = createFixtureRepo({
      'apps/desktop/renderer/dynamic.ts': `
        export async function leak() {
          const fs = await import('node:fs');
          return fs.readdirSync('.');
        }
      `,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('apps/desktop/renderer/dynamic.ts');
  });

  it('catches require("better-sqlite3") in apps/desktop/renderer', () => {
    const dir = createFixtureRepo({
      'apps/desktop/renderer/cjs.ts': `
        // eslint-disable-next-line
        const Database = require('better-sqlite3');
        export const db = Database;
      `,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('apps/desktop/renderer/cjs.ts');
  });

  it('catches relative path traversal ../../../packages/core/storage from renderer', () => {
    const dir = createFixtureRepo({
      'apps/desktop/renderer/traverse.ts': `
        import { openDatabase } from '../../../packages/core/storage/index.js';
        export const db = openDatabase;
      `,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('apps/desktop/renderer/traverse.ts');
  });

  it('catches import "react" and import "./foo.css" in packages/core and apps/daemon', () => {
    const dir = createFixtureRepo({
      'packages/core/security/ui-leak.ts': `import 'react'; export const a = 1;`,
      'packages/core/storage/style-leak.ts': `import './foo.css'; export const b = 2;`,
      'apps/daemon/react-leak.ts': `import * as React from 'react'; export const c = React;`,
      'apps/daemon/css-leak.ts': `import './foo.css'; export const d = 4;`,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('packages/core/security/ui-leak.ts');
    expect(res.stderr).toContain('packages/core/storage/style-leak.ts');
    expect(res.stderr).toContain('apps/daemon/react-leak.ts');
    expect(res.stderr).toContain('apps/daemon/css-leak.ts');
  });

  it('catches side-effect CSS/Electron import placed between an export statement and a from-import', () => {
    const dir = createFixtureRepo({
      'apps/daemon/sneaky-css.ts': `
        export const version = 1;
        import './foo.css';
        import { PROTOCOL_VERSION } from '@sanctum/contracts';
        export const v = PROTOCOL_VERSION;
      `,
      'apps/desktop/renderer/sneaky-electron.ts': `
        export const ready = true;
        import 'electron';
        import { PROTOCOL_VERSION } from '@sanctum/contracts';
        export const v = PROTOCOL_VERSION;
      `,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('apps/daemon/sneaky-css.ts');
    expect(res.stderr).toContain('apps/desktop/renderer/sneaky-electron.ts');
  });

  it('catches adapters (providers/computer/storage) importing services (harness/security/routines)', () => {
    const dir = createFixtureRepo({
      'packages/core/providers/bad.ts': `import { x } from '../harness/index.js'; export const p = x;`,
      'packages/core/computer/bad.ts': `import { y } from '@sanctum/core/security'; export const c = y;`,
      'packages/core/storage/bad.ts': `import { z } from '../routines/index.js'; export const s = z;`,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('packages/core/providers/bad.ts');
    expect(res.stderr).toContain('packages/core/computer/bad.ts');
    expect(res.stderr).toContain('packages/core/storage/bad.ts');
  });

  it('catches packages/contracts importing packages/core via package specifier or relative path', () => {
    const dir = createFixtureRepo({
      'packages/contracts/bad-pkg.ts': `import { openDatabase } from '@sanctum/core/storage'; export const a = openDatabase;`,
      'packages/contracts/bad-rel.ts': `import { MockModelProvider } from '../core/providers/index.js'; export const b = MockModelProvider;`,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('packages/contracts/bad-pkg.ts');
    expect(res.stderr).toContain('packages/contracts/bad-rel.ts');
  });

  it('catches export * from re-export violations across layers', () => {
    const dir = createFixtureRepo({
      'apps/desktop/renderer/reexport.ts': `export * from 'node:fs';`,
      'packages/core/storage/reexport.ts': `export * from '../security/index.js';`,
      'packages/contracts/reexport.ts': `export * from '@sanctum/core/storage';`,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('apps/desktop/renderer/reexport.ts');
    expect(res.stderr).toContain('packages/core/storage/reexport.ts');
    expect(res.stderr).toContain('packages/contracts/reexport.ts');
  });

  it('catches multi-line import violations', () => {
    const dir = createFixtureRepo({
      'apps/desktop/renderer/multiline.ts': `
        import {
          openDatabase,
          runMigrations,
        } from '@sanctum/core/storage';
        export const x = [openDatabase, runMigrations];
      `,
      'packages/core/computer/multiline.ts': `
        import {
          something,
          other,
        } from '../harness/index.js';
        export const y = [something, other];
      `,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('apps/desktop/renderer/multiline.ts');
    expect(res.stderr).toContain('packages/core/computer/multiline.ts');
  });

  it('exits 0 on clean code with comments mentioning forbidden imports', () => {
    const dir = createFixtureRepo({
      'packages/contracts/index.ts': `export const CONTRACT_V = 'v1';`,
      'packages/core/storage/index.ts': `
        // Never import '../harness/index.js' or 'react'
        /* import './foo.css'; */
        import { CONTRACT_V } from '@sanctum/contracts';
        export const STORAGE_V = CONTRACT_V;
      `,
      'packages/core/harness/index.ts': `
        import { STORAGE_V } from '../storage/index.js';
        export const HARNESS_V = STORAGE_V;
      `,
      'apps/daemon/index.ts': `
        import { HARNESS_V } from '@sanctum/core/harness';
        export const DAEMON_V = HARNESS_V;
      `,
      'apps/desktop/renderer/index.ts': `
        // Never import 'electron' or 'node:fs'
        import { CONTRACT_V } from '@sanctum/contracts';
        export const UI_V = CONTRACT_V;
      `,
    });
    const res = runBoundaryChecker(dir);
    expect(res.status, res.stderr || res.stdout).toBe(0);
  });
});

// ============================================================================
// 2. SQLite Schema, Constraints, Cascades & Restart Persistence
// ============================================================================
describe('Adversarial: SQLite Schema, Migrations & Restart Persistence', () => {
  const NOW = '2026-12-03T12:00:00.000Z';

  function seedBot(db: ReturnType<typeof openDatabase>, id = 'bot_1') {
    db.prepare(
      `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, 'Nova', 'Research', 'Be concise', 'mock', 'mock-qwen3:4b', 'auto_read_only', 0, 'idle', 1, NOW, NOW);
  }

  function seedThread(db: ReturnType<typeof openDatabase>, id = 'thr_1', botId = 'bot_1') {
    db.prepare(
      `INSERT INTO threads (id, kind, title, primary_bot_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, 'direct', 'Nova Chat', botId, NOW, NOW);
  }

  function seedRun(db: ReturnType<typeof openDatabase>, id = 'run_1', threadId = 'thr_1', botId = 'bot_1') {
    db.prepare(
      `INSERT INTO runs (id, thread_id, bot_id, trigger_kind, status, tainted, model_id, step_count, prompt_tokens, completion_tokens, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, threadId, botId, 'chat', 'running', 0, 'mock-qwen3:4b', 0, 0, 0, NOW);
  }

  it('verifies EVERY table and column from spec/04-data-model.md exists via PRAGMA table_info', () => {
    const db = openDatabase({ filename: ':memory:' });
    try {
      const expectedColumns: Record<string, string[]> = {
        bots: [
          'id', 'name', 'job', 'instructions', 'avatar', 'provider_id', 'model_id',
          'autonomy_level', 'allow_send_as_user', 'status', 'computer_enabled',
          'background_json', 'active_workspace_slot',
          'is_chief_of_staff', 'ask_before_contacting_bots',
          'working_folder_mode', 'working_folder_path',
          'send_policy', 'send_daily_limit', 'backup_model_id',
          'created_at', 'updated_at',
          'runtime_id', 'voice_enabled', 'voice_provider',
          'voice_id', 'voice_tts_url', 'voice_stt_url',
          'role_id', 'role_version', 'role_settings_json',
          'memory_layer', 'memory_layer_config_json', 'memory_stack_mode',
        ],
        threads: [
          'id', 'kind', 'title', 'primary_bot_id', 'max_turns_per_msg',
          'max_ping_pong', 'created_at', 'updated_at', 'tab_open', 'tab_order', 'is_active_tab',
          'workspace_slot', 'approval_level_snapshot',
          'memory_layer_override', 'memory_stack_override',
          'rolling_summary', 'summary_up_to_msg_id', 'summary_updated_at', 'summary_tainted',
        ],
        thread_participants: ['thread_id', 'bot_id'],
        messages: [
          'id', 'thread_id', 'seq', 'run_id', 'sender_type', 'sender_bot_id',
          'content_md', 'attachments_json', 'created_at', 'recalled_context_json',
        ],
        runs: [
          'id', 'thread_id', 'bot_id', 'trigger_kind', 'status', 'tainted',
          'model_id', 'step_count', 'prompt_tokens', 'completion_tokens',
          'error_message', 'started_at', 'finished_at',
        ],
        approvals: [
          'id', 'run_id', 'bot_id', 'call_id', 'risk_category', 'tool_name',
          'args_json', 'args_sha256', 'summary_text', 'status', 'expires_at', 'resolved_at',
        ],
        bot_memories: [
          'id', 'bot_id', 'category', 'content', 'pinned', 'provenance',
          'created_at', 'updated_at',
        ],
        routines: [
          'id', 'bot_id', 'name', 'prompt', 'trigger_type', 'schedule_json',
          'keep_awake_ac', 'catchup_limit_hours', 'enabled', 'next_run_at',
          'last_run_at', 'created_at',
        ],
        routine_runs: [
          'id', 'routine_id', 'run_id', 'scheduled_for', 'outcome', 'created_at',
        ],
        secrets: [
          'id', 'label', 'kind', 'origin_domain', 'username', 'dpapi_blob',
          'created_at', 'updated_at',
        ],
        bot_secret_grants: ['bot_id', 'secret_id'],
        integrations: [
          'id', 'kind', 'provider', 'name', 'config_json', 'secret_id',
          'enabled', 'created_at',
        ],
        bot_integrations: ['bot_id', 'integration_id', 'allowed_tools_json'],
        activity_events: [
          'id', 'bot_id', 'run_id', 'kind', 'summary', 'detail_json', 'created_at',
        ],
        usage_daily: [
          'bot_id', 'date_utc', 'model_id', 'runs_count', 'tool_calls_count',
          'prompt_tokens', 'completion_tokens', 'container_seconds',
        ],
        bot_skills: ['bot_id', 'skill_id', 'enabled', 'config_json'],
        settings: ['key', 'value_json', 'updated_at'],
        executed_side_effects: [
          'id', 'thread_id', 'run_id', 'message_seq', 'tool_name',
          'risk_class', 'args_sha256', 'created_at',
        ],
      };

      for (const [table, cols] of Object.entries(expectedColumns)) {
        const info = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
        const actualCols = info.map((c) => c.name);
        expect(actualCols, `Column mismatch on table "${table}"`).toEqual(cols);
      }
    } finally {
      db.close();
    }
  });

  it('rejects >500-char bot_memories.content, invalid enums, missing FKs, and duplicate (thread_id, seq)', () => {
    const db = openDatabase({ filename: ':memory:' });
    try {
      seedBot(db, 'bot_1');
      seedThread(db, 'thr_1', 'bot_1');
      seedRun(db, 'run_1', 'thr_1', 'bot_1');

      // 500 chars succeeds; 501 chars fails
      db.prepare(
        `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('mem_500', 'bot_1', 'fact', 'x'.repeat(500), 0, 'user', NOW, NOW);

      expect(() =>
        db.prepare(
          `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('mem_501', 'bot_1', 'fact', 'x'.repeat(501), 0, 'user', NOW, NOW),
      ).toThrow();

      // Invalid autonomy_level
      expect(() =>
        db.prepare(
          `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('bot_bad_auto', 'X', 'J', 'I', 'mock', 'm', 'unlimited', 0, 'idle', 1, NOW, NOW),
      ).toThrow();

      // Invalid bot status
      expect(() =>
        db.prepare(
          `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('bot_bad_status', 'X', 'J', 'I', 'mock', 'm', 'ask_first', 0, 'sleeping', 1, NOW, NOW),
      ).toThrow();

      // Invalid thread kind
      expect(() =>
        db.prepare(
          `INSERT INTO threads (id, kind, title, primary_bot_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('thr_bad_kind', 'group_chat', 'Bad', 'bot_1', NOW, NOW),
      ).toThrow();

      // Invalid message sender_type
      expect(() =>
        db.prepare(
          `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('msg_bad_sender', 'thr_1', 1, 'admin', 'hi', NOW),
      ).toThrow();

      // Invalid run status
      expect(() =>
        db.prepare(
          `INSERT INTO runs (id, thread_id, bot_id, trigger_kind, status, model_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('run_bad_status', 'thr_1', 'bot_1', 'chat', 'crashed', 'm'),
      ).toThrow();

      // Invalid approval risk_category and status
      expect(() =>
        db.prepare(
          `INSERT INTO approvals (id, run_id, bot_id, call_id, risk_category, tool_name, args_json, args_sha256, summary_text, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('apr_bad_risk', 'run_1', 'bot_1', 'c1', 'nuke', 'rm', '{}', 'abc', 's', 'pending'),
      ).toThrow();

      expect(() =>
        db.prepare(
          `INSERT INTO approvals (id, run_id, bot_id, call_id, risk_category, tool_name, args_json, args_sha256, summary_text, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('apr_bad_status', 'run_1', 'bot_1', 'c1', 'delete', 'rm', '{}', 'abc', 's', 'auto_ok'),
      ).toThrow();

      // Invalid memory provenance
      expect(() =>
        db.prepare(
          `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('mem_bad_prov', 'bot_1', 'fact', 'ok', 0, 'hallucinated', NOW, NOW),
      ).toThrow();

      // Invalid routine trigger_type
      expect(() =>
        db.prepare(
          `INSERT INTO routines (id, bot_id, name, prompt, trigger_type, schedule_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run('rtn_bad_trig', 'bot_1', 'R', 'P', 'every_full_moon', '{}', NOW),
      ).toThrow();

      // Valid routine + invalid routine_runs outcome
      db.prepare(
        `INSERT INTO routines (id, bot_id, name, prompt, trigger_type, schedule_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('rtn_1', 'bot_1', 'Daily', 'Check', 'cron', '{"expr":"0 9 * * *"}', NOW);

      expect(() =>
        db.prepare(
          `INSERT INTO routine_runs (id, routine_id, run_id, scheduled_for, outcome, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('rr_bad', 'rtn_1', 'run_1', NOW, 'ignored', NOW),
      ).toThrow();

      // Invalid secret kind, integration kind, activity_events kind
      expect(() =>
        db.prepare(
          `INSERT INTO secrets (id, label, kind, origin_domain, dpapi_blob, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run('sec_bad', 'S', 'ssh_key', 'example.com', Buffer.from('x'), NOW, NOW),
      ).toThrow();

      expect(() =>
        db.prepare(
          `INSERT INTO integrations (id, kind, provider, name, config_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('int_bad', 'graphql', 'mcp', 'Bad', '{}', NOW),
      ).toThrow();

      expect(() =>
        db.prepare(
          `INSERT INTO activity_events (id, bot_id, kind, summary, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run('act_bad', 'bot_1', 'teleport', 'Bad', NOW),
      ).toThrow();

      // Missing FK references must fail (foreign_keys = ON)
      expect(() =>
        db.prepare(
          `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('mem_orphan', 'bot_nonexistent', 'fact', 'orphan', 0, 'user', NOW, NOW),
      ).toThrow();

      expect(() =>
        db.prepare(
          `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('msg_orphan', 'thr_nonexistent', 1, 'user', 'orphan', NOW),
      ).toThrow();

      // Duplicate (thread_id, seq) in messages must fail
      db.prepare(
        `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('msg_1', 'thr_1', 10, 'user', 'First', NOW);

      expect(() =>
        db.prepare(
          `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('msg_2', 'thr_1', 10, 'bot', 'Duplicate seq', NOW),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('cascades deletes from bots and threads to all dependent tables', () => {
    const db = openDatabase({ filename: ':memory:' });
    try {
      seedBot(db, 'bot_1');
      seedBot(db, 'bot_2');
      seedThread(db, 'thr_1', 'bot_1');
      seedThread(db, 'thr_2', 'bot_2');

      db.prepare('INSERT INTO thread_participants (thread_id, bot_id) VALUES (?, ?)').run('thr_1', 'bot_1');
      db.prepare('INSERT INTO thread_participants (thread_id, bot_id) VALUES (?, ?)').run('thr_2', 'bot_2');

      db.prepare(
        `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('mem_1', 'bot_1', 'fact', 'Bot 1 memory', 0, 'user', NOW, NOW);

      db.prepare(
        `INSERT INTO secrets (id, label, kind, origin_domain, dpapi_blob, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('sec_1', 'GH', 'api_key', 'github', Buffer.from('enc'), NOW, NOW);
      db.prepare('INSERT INTO bot_secret_grants (bot_id, secret_id) VALUES (?, ?)').run('bot_1', 'sec_1');

      db.prepare(
        `INSERT INTO integrations (id, kind, provider, name, config_json, secret_id, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('int_1', 'builtin_app', 'github', 'GitHub', '{}', 'sec_1', 1, NOW);
      db.prepare('INSERT INTO bot_integrations (bot_id, integration_id, allowed_tools_json) VALUES (?, ?, ?)').run(
        'bot_1',
        'int_1',
        '["list_issues"]',
      );

      db.prepare('INSERT INTO bot_skills (bot_id, skill_id, enabled) VALUES (?, ?, ?)').run('bot_1', 'rag', 1);

      db.prepare(
        `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('msg_t2', 'thr_2', 1, 'user', 'Message in thread 2', NOW);

      // Delete bot_1 -> cascades to bot_memories, thread_participants, bot_secret_grants, bot_integrations, bot_skills
      db.prepare('DELETE FROM bots WHERE id = ?').run('bot_1');

      expect(db.prepare('SELECT * FROM bot_memories WHERE bot_id = ?').all('bot_1')).toHaveLength(0);
      expect(db.prepare('SELECT * FROM thread_participants WHERE bot_id = ?').all('bot_1')).toHaveLength(0);
      expect(db.prepare('SELECT * FROM bot_secret_grants WHERE bot_id = ?').all('bot_1')).toHaveLength(0);
      expect(db.prepare('SELECT * FROM bot_integrations WHERE bot_id = ?').all('bot_1')).toHaveLength(0);
      expect(db.prepare('SELECT * FROM bot_skills WHERE bot_id = ?').all('bot_1')).toHaveLength(0);

      // Delete thr_2 -> cascades to messages and thread_participants
      db.prepare('DELETE FROM threads WHERE id = ?').run('thr_2');
      expect(db.prepare('SELECT * FROM messages WHERE thread_id = ?').all('thr_2')).toHaveLength(0);
      expect(db.prepare('SELECT * FROM thread_participants WHERE thread_id = ?').all('thr_2')).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('survives close + reopen on disk with WAL, foreign_keys=ON, idempotent migrations, and synced FTS5', () => {
    const dir = createTempDir('sanctum-adv-persist-');
    const dbPath = path.join(dir, 'sanctum.db');

    // Session 1: create, migrate, insert
    const db1 = openDatabase({ filename: dbPath });
    try {
      seedBot(db1, 'bot_1');
      seedThread(db1, 'thr_1', 'bot_1');
      db1.prepare(
        `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('msg_1', 'thr_1', 1, 'user', 'Quarterly alpha telemetry report', NOW);
      db1.prepare(
        `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('mem_1', 'bot_1', 'preference', 'Always format outputs as concise obsidian tables', 1, 'user', NOW, NOW);
    } finally {
      db1.close();
    }

    // Session 2: reopen, re-run migrations (idempotent), verify PRAGMAs, data, and FTS5 UPDATE/DELETE sync
    const db2 = openDatabase({ filename: dbPath });
    try {
      expect(db2.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db2.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(runMigrations(db2)).toEqual([]);
      expect(listAppliedMigrations(db2).length).toBeGreaterThanOrEqual(11);

      expect(db2.prepare('SELECT id FROM bots WHERE id = ?').get('bot_1')).toEqual({ id: 'bot_1' });
      expect(
        db2.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'telemetry'").all(),
      ).toHaveLength(1);
      expect(
        db2.prepare("SELECT rowid FROM bot_memories_fts WHERE bot_memories_fts MATCH 'obsidian'").all(),
      ).toHaveLength(1);

      // Update message & verify FTS5 sync
      db2.prepare('UPDATE messages SET content_md = ? WHERE id = ?').run(
        'Revised zenith forecast summary',
        'msg_1',
      );
      expect(
        db2.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'telemetry'").all(),
      ).toHaveLength(0);
      expect(
        db2.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'zenith'").all(),
      ).toHaveLength(1);

      // Delete message & memory -> FTS5 indexes must clear
      db2.prepare('DELETE FROM messages WHERE id = ?').run('msg_1');
      db2.prepare('DELETE FROM bot_memories WHERE id = ?').run('mem_1');
      expect(
        db2.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'zenith'").all(),
      ).toHaveLength(0);
      expect(
        db2.prepare("SELECT rowid FROM bot_memories_fts WHERE bot_memories_fts MATCH 'obsidian'").all(),
      ).toHaveLength(0);
    } finally {
      db2.close();
    }
  });
});

// ============================================================================
// 3. Contracts Zod Schemas Adversarial Tests
// ============================================================================
describe('Adversarial: Contracts Zod Schemas (@sanctum/contracts)', () => {
  const NOW = '2026-12-03T12:00:00.000Z';

  it('rejects empty IDs, invalid autonomy levels, >500-char memories, and negative token counts', () => {
    expect(
      BotSchema.safeParse({
        id: '',
        name: 'Nova',
        job: 'J',
        instructions: 'I',
        providerId: 'mock',
        modelId: 'm',
        autonomyLevel: 'auto_read_only',
        allowSendAsUser: false,
        status: 'idle',
        computerEnabled: true,
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      BotSchema.safeParse({
        id: 'bot_1',
        name: 'Nova',
        job: 'J',
        instructions: 'I',
        providerId: 'mock',
        modelId: 'm',
        autonomyLevel: 'root_shell',
        allowSendAsUser: false,
        status: 'idle',
        computerEnabled: true,
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      BotMemorySchema.safeParse({
        id: 'mem_1',
        botId: 'bot_1',
        category: 'fact',
        content: 'z'.repeat(501),
        pinned: false,
        provenance: 'user',
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      BotMemorySchema.safeParse({
        id: 'mem_1',
        botId: 'bot_1',
        category: 'fact',
        content: '',
        pinned: false,
        provenance: 'user',
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      RunSchema.safeParse({
        id: 'run_1',
        threadId: 'thr_1',
        botId: 'bot_1',
        triggerKind: 'chat',
        status: 'completed',
        tainted: false,
        modelId: 'm',
        stepCount: 1,
        promptTokens: -1,
        completionTokens: 10,
      }).success,
    ).toBe(false);

    expect(
      UsageDailySchema.safeParse({
        botId: 'bot_1',
        dateUtc: '2026/12/03',
        modelId: 'm',
        runsCount: 1,
        toolCallsCount: 1,
        promptTokens: 10,
        completionTokens: 10,
        containerSeconds: -5,
      }).success,
    ).toBe(false);
  });

  it('rejects malformed protocol events and invalid error codes', () => {
    expect(ErrorCodeSchema.safeParse('made_up_error').success).toBe(false);
    expect(
      ProtocolErrorSchema.safeParse({ code: 'unknown_code', message: 'oops' }).success,
    ).toBe(false);

    // Unknown event type
    expect(
      ProtocolEventSchema.safeParse({
        type: 'arbitrary_event',
        seq: 1,
        timestamp: NOW,
      }).success,
    ).toBe(false);

    // Missing required runId on token_delta
    expect(
      ProtocolEventSchema.safeParse({
        type: 'token_delta',
        seq: 1,
        timestamp: NOW,
        text: 'hello',
      }).success,
    ).toBe(false);

    // Negative seq
    expect(
      ProtocolEventSchema.safeParse({
        type: 'bot_status_changed',
        seq: -1,
        timestamp: NOW,
        botId: 'bot_1',
        status: 'idle',
      }).success,
    ).toBe(false);

    // Invalid global_stop reason
    expect(
      ProtocolEventSchema.safeParse({
        type: 'global_stop',
        seq: 2,
        timestamp: NOW,
        reason: 'random_reason',
        stoppedRunIds: [],
      }).success,
    ).toBe(false);

    // Invalid Approval riskCategory
    expect(
      ApprovalSchema.safeParse({
        id: 'apr_1',
        runId: 'run_1',
        botId: 'bot_1',
        callId: 'c1',
        riskCategory: 'invalid_risk',
        toolName: 'bash',
        argsJson: '{}',
        argsSha256: 'abc',
        summaryText: 'Run',
        status: 'pending',
      }).success,
    ).toBe(false);
  });
});

// ============================================================================
// 4. MockModelProvider Adversarial Tests
// ============================================================================
describe('Adversarial: MockModelProvider (@sanctum/core/providers)', () => {
  const sampleReq = {
    model: 'mock-qwen3:4b',
    messages: [{ role: 'user' as const, content: 'Hello' }],
  };

  it('preserves malformed/garbage tool JSON via rawArguments and handles empty responses', async () => {
    const provider = new MockModelProvider({
      scriptedTurns: [
        {
          content: '',
          toolCalls: [
            {
              id: 'call_bad_json',
              name: 'search_web',
              arguments: {},
              rawArguments: '{"query": "unclosed string',
            },
          ],
        },
        {
          content: '',
        },
      ],
    });

    const deltas1: StreamDelta[] = [];
    const res1 = await provider.streamChat(sampleReq, (d) => deltas1.push(d), new AbortController().signal);
    expect(res1.finishReason).toBe('tool_calls');
    expect(res1.toolCalls[0]?.rawArguments).toBe('{"query": "unclosed string');
    expect(deltas1.filter((d) => d.type === 'tool_call')[0]?.toolCall?.rawArguments).toBe(
      '{"query": "unclosed string',
    );

    const deltas2: StreamDelta[] = [];
    const res2 = await provider.streamChat(sampleReq, (d) => deltas2.push(d), new AbortController().signal);
    expect(res2.content).toBe('');
    expect(res2.toolCalls).toEqual([]);
    expect(res2.finishReason).toBe('stop');
    expect(deltas2).toHaveLength(0);
  });

  it('handles already-aborted signal AND mid-stream abort without emitting remaining chunks', async () => {
    const provider = new MockModelProvider({
      scriptedTurns: [
        { chunks: ['Part 1 ', 'Part 2 ', 'Part 3'], delayMs: 5 },
      ],
    });

    // Already aborted before call -> returns aborted without consuming queued turn
    const preAborted = new AbortController();
    preAborted.abort();
    const preDeltas: StreamDelta[] = [];
    const preRes = await provider.streamChat(sampleReq, (d) => preDeltas.push(d), preAborted.signal);
    expect(preRes.finishReason).toBe('aborted');
    expect(preDeltas).toHaveLength(0);

    // Mid-stream abort right after first chunk
    const midController = new AbortController();
    const midDeltas: StreamDelta[] = [];
    const midRes = await provider.streamChat(
      sampleReq,
      (d) => {
        midDeltas.push(d);
        if (midDeltas.length === 1) {
          midController.abort();
        }
      },
      midController.signal,
    );
    expect(midRes.finishReason).toBe('aborted');
    expect(midRes.content).toBe('Part 1 ');
    expect(midDeltas).toHaveLength(1);
  });

  it('handles simulated timeout/errors, exhausted scripted queue, and unknown model capabilities', async () => {
    const provider = new MockModelProvider({
      scriptedTurns: [
        { error: new Error('Request timed out after 30000ms') },
      ],
    });

    await expect(
      provider.streamChat(sampleReq, () => {}, new AbortController().signal),
    ).rejects.toThrow('Request timed out after 30000ms');

    // Queue is now exhausted -> deterministic fallback response
    const fallback = await provider.streamChat(sampleReq, () => {}, new AbortController().signal);
    expect(fallback.finishReason).toBe('stop');
    expect(fallback.content).toBe('Mock response');

    // Unknown model capabilities -> returns safe fallback capabilities
    const caps = await provider.getCapabilities('unknown-model:99b');
    expect(typeof caps.tools).toBe('boolean');
    expect(caps.contextLength).toBeGreaterThan(0);
    expect(caps.sizeBytes).toBeGreaterThan(0);
  });
});

// ============================================================================
// 5. MockContainerRuntime Adversarial Tests
// ============================================================================
describe('Adversarial: MockContainerRuntime (@sanctum/core/computer)', () => {
  it('blocks browser actions before ensureRunning, while pausedForHuman, after freezeAll, and after stop', async () => {
    const runtime = new MockContainerRuntime();

    // Before ensureRunning
    const beforeStart = await runtime.execBrowserAction('bot_a', { type: 'snapshot_dom' });
    expect(beforeStart.ok).toBe(false);
    expect(beforeStart.error).toContain('not running');

    // Start & pauseForHuman
    await runtime.ensureRunning('bot_a');
    await runtime.pauseForHuman('bot_a');
    const whilePaused = await runtime.execBrowserAction('bot_a', { type: 'click', selector: '#go' });
    expect(whilePaused.ok).toBe(false);
    expect(whilePaused.error).toContain('paused for human takeover');

    // resumeFromHuman recovers state
    await runtime.resumeFromHuman('bot_a');
    const afterResume = await runtime.execBrowserAction('bot_a', { type: 'click', selector: '#go' });
    expect(afterResume.ok).toBe(true);

    // freezeAll blocks actions
    await runtime.freezeAll();
    const afterFreeze = await runtime.execBrowserAction('bot_a', { type: 'snapshot_dom' });
    expect(afterFreeze.ok).toBe(false);

    // stop blocks actions and resumeFromHuman must NOT resurrect a stopped container
    await runtime.stop('bot_a');
    await runtime.resumeFromHuman('bot_a');
    expect(runtime.getSession('bot_a')?.status).toBe('stopped');
    const afterStop = await runtime.execBrowserAction('bot_a', { type: 'snapshot_dom' });
    expect(afterStop.ok).toBe(false);
  });

  it('simulates login gates accurately and isolates multiple bots completely', async () => {
    const runtime = new MockContainerRuntime({
      pages: [
        {
          url: 'https://bank.example/signin',
          title: 'Sign In',
          dom: '<form><input type="password"/></form>',
          loginGate: true,
          loginGateReason: '2FA login wall',
        },
        {
          url: 'https://docs.example/home',
          title: 'Docs',
          dom: '<main>Public Docs</main>',
          loginGate: false,
        },
      ],
    });

    const sessA = await runtime.ensureRunning('bot_a');
    const sessB = await runtime.ensureRunning('bot_b');

    // Distinct container IDs and localhost ports
    expect(sessA.containerId).not.toBe(sessB.containerId);
    expect(sessA.novncWsUrl).not.toBe(sessB.novncWsUrl);
    expect(sessA.playwrightEndpoint).not.toBe(sessB.playwrightEndpoint);

    // bot_a hits login gate, bot_b visits public docs
    const navA = await runtime.execBrowserAction('bot_a', {
      type: 'navigate',
      url: 'https://bank.example/signin',
    });
    expect(navA.ok).toBe(true);
    expect(navA.loginGateDetected).toBe(true);
    expect(navA.loginGateReason).toBe('2FA login wall');

    const navB = await runtime.execBrowserAction('bot_b', {
      type: 'navigate',
      url: 'https://docs.example/home',
    });
    expect(navB.ok).toBe(true);
    expect(navB.loginGateDetected).toBe(false);

    // Pausing bot_a does NOT affect bot_b
    await runtime.pauseForHuman('bot_a');
    const snapA = await runtime.execBrowserAction('bot_a', { type: 'snapshot_dom' });
    const snapB = await runtime.execBrowserAction('bot_b', { type: 'snapshot_dom' });
    expect(snapA.ok).toBe(false);
    expect(snapB.ok).toBe(true);
    expect(snapB.url).toBe('https://docs.example/home');

    // Resuming bot_a preserves its URL and navigating away clears loginGateDetected
    await runtime.resumeFromHuman('bot_a');
    const snapA2 = await runtime.execBrowserAction('bot_a', { type: 'snapshot_dom' });
    expect(snapA2.ok).toBe(true);
    expect(snapA2.url).toBe('https://bank.example/signin');
    expect(snapA2.loginGateDetected).toBe(true);

    const navAClear = await runtime.execBrowserAction('bot_a', {
      type: 'navigate',
      url: 'https://docs.example/home',
    });
    expect(navAClear.loginGateDetected).toBe(false);
  });
});
