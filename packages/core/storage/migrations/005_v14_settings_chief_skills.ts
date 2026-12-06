import type Database from 'better-sqlite3';
import type { Migration } from './001_initial_schema.js';

type StrictV14Autonomy = 'read_only' | 'ask_first' | 'auto_edits';

function tableExists(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row);
}

function legacyAutonomyToRank(level: string): number {
  switch (level) {
    case 'read_only':
    case 'auto_read_only':
      return 0;
    case 'ask_first':
      return 1;
    case 'auto_safe':
    case 'auto_edits':
    case 'full_access':
      // Migration NEVER yields full_access; cap at auto_edits (rank 2).
      return 2;
    default:
      return 1;
  }
}

function rankToStrictAutonomy(rank: number): StrictV14Autonomy {
  if (rank <= 0) return 'read_only';
  if (rank === 1) return 'ask_first';
  return 'auto_edits';
}

function computeMigratedAutonomy(
  legacyLevel: string,
  superpowers: Map<string, string> | undefined,
): StrictV14Autonomy {
  const legacyRank = legacyAutonomyToRank(legacyLevel);
  if (!superpowers || superpowers.size === 0) {
    return rankToStrictAutonomy(legacyRank);
  }

  const writeFiles = superpowers.get('write_files') ?? 'off';
  const runCommands = superpowers.get('run_commands') ?? 'off';
  const deleteFiles = superpowers.get('delete_files') ?? 'off';
  const browserControl = superpowers.get('browser_control') ?? 'off';
  const appsMcp = superpowers.get('apps_mcp') ?? 'off';

  let superpowerRank: number;
  if (
    writeFiles === 'off' &&
    runCommands === 'off' &&
    deleteFiles === 'off' &&
    browserControl === 'off' &&
    appsMcp === 'off'
  ) {
    superpowerRank = 0; // read_only
  } else if (writeFiles === 'ask' || runCommands === 'ask') {
    superpowerRank = 1; // ask_first
  } else if (writeFiles === 'allow') {
    superpowerRank = 2; // auto_edits
  } else {
    superpowerRank = 1; // ask_first (strictest default when unsure)
  }

  return rankToStrictAutonomy(Math.min(legacyRank, superpowerRank));
}

interface LegacyBotRow {
  id: string;
  name: string;
  job: string;
  instructions: string;
  avatar: string | null;
  provider_id: string;
  model_id: string;
  autonomy_level: string;
  allow_send_as_user: number;
  status: string;
  computer_enabled: number;
  background_json?: string | null;
  active_workspace_slot?: number;
  created_at: string;
  updated_at: string;
}

export const V14_SETTINGS_CHIEF_SKILLS_MIGRATION: Migration = {
  id: '005',
  name: 'v14_settings_chief_skills',
  disableForeignKeys: true,
  preBackupSuffix: '.pre-v14.bak',
  sql: '',
  run(db: Database.Database): void {
    // 1. Read existing bots, superpowers, and folder grants before altering tables
    const existingBots = db.prepare('SELECT * FROM bots').all() as LegacyBotRow[];

    const superpowersByBot = new Map<string, Map<string, string>>();
    if (tableExists(db, 'bot_superpowers')) {
      const spRows = db
        .prepare('SELECT bot_id, power_id, mode FROM bot_superpowers')
        .all() as Array<{ bot_id: string; power_id: string; mode: string }>;
      for (const row of spRows) {
        let map = superpowersByBot.get(row.bot_id);
        if (!map) {
          map = new Map<string, string>();
          superpowersByBot.set(row.bot_id, map);
        }
        map.set(row.power_id, row.mode);
      }
    }

    const latestFolderByBot = new Map<string, string>();
    if (tableExists(db, 'bot_folder_grants')) {
      const folderRows = db
        .prepare(
          'SELECT bot_id, folder_path FROM bot_folder_grants ORDER BY created_at DESC, rowid DESC',
        )
        .all() as Array<{ bot_id: string; folder_path: string }>;
      for (const row of folderRows) {
        if (!latestFolderByBot.has(row.bot_id)) {
          latestFolderByBot.set(row.bot_id, row.folder_path);
        }
      }
    }

    // 2. Recreate bots table with v1.4 schema & updated autonomy_level CHECK constraint
    db.exec(`
      CREATE TABLE bots_v14 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        job TEXT NOT NULL,
        instructions TEXT NOT NULL,
        avatar TEXT,
        provider_id TEXT NOT NULL CHECK (provider_id IN ('ollama', 'lmstudio', 'openai-local', 'mock')),
        model_id TEXT NOT NULL,
        autonomy_level TEXT NOT NULL DEFAULT 'ask_first'
          CHECK (autonomy_level IN ('read_only', 'ask_first', 'auto_edits', 'full_access', 'auto_read_only', 'auto_safe')),
        allow_send_as_user INTEGER NOT NULL DEFAULT 0 CHECK (allow_send_as_user IN (0, 1)),
        status TEXT NOT NULL DEFAULT 'idle'
          CHECK (status IN ('idle', 'working', 'needs_you', 'failed', 'offline')),
        computer_enabled INTEGER NOT NULL DEFAULT 1 CHECK (computer_enabled IN (0, 1)),
        background_json TEXT,
        active_workspace_slot INTEGER NOT NULL DEFAULT 1,
        is_chief_of_staff INTEGER NOT NULL DEFAULT 0 CHECK (is_chief_of_staff IN (0, 1)),
        ask_before_contacting_bots INTEGER NOT NULL DEFAULT 1 CHECK (ask_before_contacting_bots IN (0, 1)),
        working_folder_mode TEXT NOT NULL DEFAULT 'private'
          CHECK (working_folder_mode IN ('private', 'custom')),
        working_folder_path TEXT,
        send_policy TEXT NOT NULL DEFAULT 'ask_each_time'
          CHECK (send_policy IN ('never', 'ask_each_time', 'daily_limit')),
        send_daily_limit INTEGER NOT NULL DEFAULT 10 CHECK (send_daily_limit >= 0),
        backup_model_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const insertBot = db.prepare(`
      INSERT INTO bots_v14 (
        id, name, job, instructions, avatar, provider_id, model_id,
        autonomy_level, allow_send_as_user, status, computer_enabled,
        background_json, active_workspace_slot,
        is_chief_of_staff, ask_before_contacting_bots,
        working_folder_mode, working_folder_path,
        send_policy, send_daily_limit, backup_model_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, 'ask_each_time', 10, NULL, ?, ?)
    `);

    for (const bot of existingBots) {
      const migratedAutonomy = computeMigratedAutonomy(
        bot.autonomy_level,
        superpowersByBot.get(bot.id),
      );
      const grantedFolder = latestFolderByBot.get(bot.id) ?? null;
      const workingFolderMode = grantedFolder ? 'custom' : 'private';

      insertBot.run(
        bot.id,
        bot.name,
        bot.job,
        bot.instructions,
        bot.avatar ?? null,
        bot.provider_id,
        bot.model_id,
        migratedAutonomy,
        bot.allow_send_as_user,
        bot.status,
        bot.computer_enabled,
        bot.background_json ?? null,
        bot.active_workspace_slot ?? 1,
        workingFolderMode,
        grantedFolder,
        bot.created_at,
        bot.updated_at,
      );
    }

    db.exec(`
      DROP TABLE bots;
      ALTER TABLE bots_v14 RENAME TO bots;
      CREATE UNIQUE INDEX idx_bots_single_chief
        ON bots(is_chief_of_staff)
        WHERE is_chief_of_staff = 1;
    `);

    // 3. Add threads.approval_level_snapshot and snapshot existing threads to bot's migrated level
    const threadCols = db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>;
    if (!threadCols.some((c) => c.name === 'approval_level_snapshot')) {
      db.exec('ALTER TABLE threads ADD COLUMN approval_level_snapshot TEXT;');
    }
    db.exec(`
      UPDATE threads
      SET approval_level_snapshot = (
        SELECT autonomy_level FROM bots WHERE bots.id = threads.primary_bot_id
      )
      WHERE primary_bot_id IS NOT NULL AND approval_level_snapshot IS NULL;
    `);

    // 4. Create v1.4 tables
    db.exec(`
      CREATE TABLE IF NOT EXISTS bot_command_allowlist (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        command_exact TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (bot_id, command_exact)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_command_allowlist_bot
        ON bot_command_allowlist(bot_id);

      CREATE TABLE IF NOT EXISTS bot_send_usage_daily (
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        date_utc TEXT NOT NULL,
        used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
        PRIMARY KEY (bot_id, date_utc)
      );

      CREATE TABLE IF NOT EXISTS bot_first_app_use (
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        integration_id TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (bot_id, integration_id)
      );

      CREATE TABLE IF NOT EXISTS installed_skills (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        source_repo TEXT NOT NULL,
        source_commit TEXT NOT NULL,
        license_spdx TEXT,
        osi_approved INTEGER NOT NULL DEFAULT 0 CHECK (osi_approved IN (0, 1)),
        skill_md TEXT NOT NULL,
        scripts_json TEXT,
        installed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delegated_tasks (
        id TEXT PRIMARY KEY,
        chief_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        chief_run_id TEXT NOT NULL,
        chief_thread_id TEXT NOT NULL,
        worker_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        worker_run_id TEXT,
        worker_thread_id TEXT,
        task_prompt TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('queued', 'running', 'needs_approval', 'completed', 'failed', 'stopped', 'timed_out')
        ),
        result_summary TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_chief_run
        ON delegated_tasks(chief_run_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_worker
        ON delegated_tasks(worker_bot_id, status);
    `);

    // 5. Drop deprecated v1.3 tables
    db.exec(`
      DROP TABLE IF EXISTS bot_superpowers;
      DROP TABLE IF EXISTS bot_folder_grants;
    `);

    // 6. Verify referential integrity before committing
    const fkViolations = db.pragma('foreign_key_check') as unknown[];
    if (fkViolations.length > 0) {
      throw new Error(
        `Migration 005 foreign_key_check failed with ${fkViolations.length} violation(s).`,
      );
    }
  },
};
