import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listAppliedMigrations, openDatabase, runMigrations } from '@sanctum/core/storage';

const EXPECTED_TABLES = [
  'bots',
  'threads',
  'thread_participants',
  'messages',
  'runs',
  'approvals',
  'bot_memories',
  'routines',
  'routine_runs',
  'secrets',
  'bot_secret_grants',
  'integrations',
  'bot_integrations',
  'activity_events',
  'usage_daily',
  'bot_skills',
  'settings',
  'executed_side_effects',
  'bot_command_allowlist',
  'bot_send_usage_daily',
  'bot_first_app_use',
  'installed_skills',
  'delegated_tasks',
  'tool_invocations',
  'schema_migrations',
  'messages_fts',
  'bot_memories_fts',
] as const;

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-storage-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'sanctum.db');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SQLite storage & migrations', () => {
  it('enables WAL, foreign_keys, busy_timeout and runs idempotent migrations', () => {
    const dbPath = createTempDbPath();
    const db = openDatabase({ filename: dbPath });

    try {
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);

      const applied = listAppliedMigrations(db);
      expect(applied.length).toBeGreaterThanOrEqual(11);
      expect(applied[0]?.id).toBe('001');
      expect(applied[0]?.name).toBe('initial_schema');
      expect(applied[1]?.id).toBe('002');
      expect(applied[1]?.name).toBe('v11_tabs_backgrounds_rerun');
      expect(applied[2]?.id).toBe('003');
      expect(applied[2]?.name).toBe('v12_workspace_slots');
      expect(applied[3]?.id).toBe('004');
      expect(applied[3]?.name).toBe('v13_superpowers');
      expect(applied[4]?.id).toBe('005');
      expect(applied[4]?.name).toBe('v14_settings_chief_skills');

      // Re-running migrations must be a no-op
      const secondRun = runMigrations(db);
      expect(secondRun).toEqual([]);
      expect(listAppliedMigrations(db)).toHaveLength(applied.length);

      // Verify all 17 core tables + schema_migrations + 2 FTS5 virtual tables exist
      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(rows.map((r) => r.name));
      for (const expected of EXPECTED_TABLES) {
        expect(tableNames.has(expected), `Expected table ${expected} to exist`).toBe(true);
      }

      // Verify activity_events index exists
      const indexRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all() as Array<{ name: string }>;
      const indexNames = new Set(indexRows.map((r) => r.name));
      expect(indexNames.has('idx_activity_events_bot_created')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('enforces CHECK constraints, UNIQUE(thread_id, seq), FK cascades, and FTS5 sync', () => {
    const db = openDatabase({ filename: ':memory:' });
    const now = '2026-12-03T00:00:00.000Z';

    try {
      // Insert valid bot
      db.prepare(
        `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'bot_1',
        'Nova',
        'Track prices',
        'Be concise',
        'mock',
        'mock-qwen3:4b',
        'auto_read_only',
        0,
        'idle',
        1,
        now,
        now,
      );

      // Invalid autonomy_level must fail
      expect(() => {
        db.prepare(
          `INSERT INTO bots (id, name, job, instructions, provider_id, model_id, autonomy_level, allow_send_as_user, status, computer_enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          'bot_bad',
          'Bad',
          'Job',
          'Inst',
          'mock',
          'm',
          'god_mode',
          0,
          'idle',
          1,
          now,
          now,
        );
      }).toThrow();

      // bot_memories 500-char cap CHECK constraint
      expect(() => {
        db.prepare(
          `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run('mem_too_long', 'bot_1', 'fact', 'a'.repeat(501), 0, 'user', now, now);
      }).toThrow();

      // Valid memory + FTS5 search + update + delete
      db.prepare(
        `INSERT INTO bot_memories (id, bot_id, category, content, pinned, provenance, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('mem_1', 'bot_1', 'preference', 'User prefers concise bullet summaries', 1, 'user', now, now);

      const memHit = db
        .prepare("SELECT rowid FROM bot_memories_fts WHERE bot_memories_fts MATCH 'concise'")
        .all();
      expect(memHit).toHaveLength(1);

      db.prepare('UPDATE bot_memories SET content = ? WHERE id = ?').run(
        'User prefers markdown tables',
        'mem_1',
      );
      expect(
        db
          .prepare("SELECT rowid FROM bot_memories_fts WHERE bot_memories_fts MATCH 'concise'")
          .all(),
      ).toHaveLength(0);
      expect(
        db
          .prepare("SELECT rowid FROM bot_memories_fts WHERE bot_memories_fts MATCH 'tables'")
          .all(),
      ).toHaveLength(1);

      // Thread + messages UNIQUE(thread_id, seq) + FTS5
      db.prepare(
        `INSERT INTO threads (id, kind, title, primary_bot_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('thr_1', 'direct', 'Nova', 'bot_1', now, now);

      db.prepare(
        `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('msg_1', 'thr_1', 1, 'user', 'Check competitor pricing quarterly', now);

      expect(() => {
        db.prepare(
          `INSERT INTO messages (id, thread_id, seq, sender_type, content_md, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run('msg_dup', 'thr_1', 1, 'user', 'Duplicate seq', now);
      }).toThrow();

      const msgHit = db
        .prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'competitor'")
        .all();
      expect(msgHit).toHaveLength(1);

      // FK cascade: deleting bot cascades bot_memories
      db.prepare('DELETE FROM bots WHERE id = ?').run('bot_1');
      const remainingMemories = db
        .prepare('SELECT id FROM bot_memories WHERE bot_id = ?')
        .all('bot_1');
      expect(remainingMemories).toHaveLength(0);
      expect(
        db
          .prepare("SELECT rowid FROM bot_memories_fts WHERE bot_memories_fts MATCH 'tables'")
          .all(),
      ).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
