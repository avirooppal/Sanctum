import fs from 'node:fs';
import Database from 'better-sqlite3';
import { INITIAL_SCHEMA_MIGRATION, type Migration } from './migrations/001_initial_schema.js';
import { V11_TABS_BACKGROUNDS_RERUN_MIGRATION } from './migrations/002_v11_tabs_backgrounds_rerun.js';
import { V12_WORKSPACE_SLOTS_MIGRATION } from './migrations/003_v12_workspace_slots.js';
import { V13_SUPERPOWERS_MIGRATION } from './migrations/004_v13_superpowers.js';
import { V14_SETTINGS_CHIEF_SKILLS_MIGRATION } from './migrations/005_v14_settings_chief_skills.js';
import { V16_PARITY_RUNTIMES_ROOMS_PAIRING_VOICE_MIGRATION } from './migrations/006_v16_parity_runtimes_rooms_pairing_voice.js';

import { V17_BOT_ROLES_MIGRATION } from './migrations/007_v17_bot_roles.js';
import { V18_RESEARCH_PIPELINE_MIGRATION } from './migrations/008_v18_research_pipeline.js';
import { V19_INBOX_PIPELINE_MIGRATION } from './migrations/009_v19_inbox_pipeline.js';
import { V20_CODING_PIPELINE_MIGRATION } from './migrations/010_v20_coding_pipeline.js';
import { V21_RUN_TRACES_MIGRATION } from './migrations/011_v21_run_traces.js';
import { V21_PROFILE_AND_PROGRESS_MIGRATION } from './migrations/012_v21_profile_and_progress.js';
import { V21_MODEL_PROFILES_MIGRATION } from './migrations/013_v21_model_profiles.js';
import { V22_MEMORY_LAYERS_MIGRATION } from './migrations/014_v22_memory_layers.js';
import { V23_CUSTOM_MEMORY_STACK_MIGRATION } from './migrations/015_v23_custom_memory_stack.js';
import { V24_CONTEXT_VISION_LOCK_MIGRATION } from './migrations/016_v24_context_vision_lock.js';

export const CORE_MIGRATIONS: readonly Migration[] = [
  INITIAL_SCHEMA_MIGRATION,
  V11_TABS_BACKGROUNDS_RERUN_MIGRATION,
  V12_WORKSPACE_SLOTS_MIGRATION,
  V13_SUPERPOWERS_MIGRATION,
  V14_SETTINGS_CHIEF_SKILLS_MIGRATION,
  V16_PARITY_RUNTIMES_ROOMS_PAIRING_VOICE_MIGRATION,
  V17_BOT_ROLES_MIGRATION,
  V18_RESEARCH_PIPELINE_MIGRATION,
  V19_INBOX_PIPELINE_MIGRATION,
  V20_CODING_PIPELINE_MIGRATION,
  V21_RUN_TRACES_MIGRATION,
  V21_PROFILE_AND_PROGRESS_MIGRATION,
  V21_MODEL_PROFILES_MIGRATION,
  V22_MEMORY_LAYERS_MIGRATION,
  V23_CUSTOM_MEMORY_STACK_MIGRATION,
  V24_CONTEXT_VISION_LOCK_MIGRATION,
];

export interface OpenDatabaseOptions {
  readonly filename: string;
  readonly migrations?: readonly Migration[];
  readonly runMigrations?: boolean;
}

export interface AppliedMigration {
  readonly id: string;
  readonly name: string;
  readonly appliedAt: string;
}

/**
 * Open a SQLite database with Sanctum's mandatory PRAGMAs (WAL, foreign_keys, busy_timeout)
 * and optionally run idempotent transactional migrations.
 */
export function openDatabase(options: OpenDatabaseOptions): Database.Database {
  const db = new Database(options.filename);

  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  if (options.runMigrations !== false) {
    runMigrations(db, options.migrations ?? CORE_MIGRATIONS);
  }

  return db;
}

/**
 * Execute all unapplied migrations transactionally and idempotently.
 * Returns the IDs of migrations applied in this invocation.
 */
export function runMigrations(
  db: Database.Database,
  migrations: readonly Migration[] = CORE_MIGRATIONS,
): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare('SELECT id FROM schema_migrations')
    .all() as Array<{ id: string }>;
  const appliedIds = new Set(appliedRows.map((row) => row.id));

  const insertMigration = db.prepare(
    'INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)',
  );

  const newlyApplied: string[] = [];

  for (const migration of migrations) {
    if (appliedIds.has(migration.id)) {
      continue;
    }

    if (migration.preBackupSuffix && db.name && db.name !== ':memory:' && fs.existsSync(db.name)) {
      db.pragma('wal_checkpoint(TRUNCATE)');
      const backupPath = `${db.name}${migration.preBackupSuffix}`;
      fs.copyFileSync(db.name, backupPath);
    }

    const applyTx = db.transaction((m: Migration) => {
      if (m.sql.trim().length > 0) {
        db.exec(m.sql);
      }
      if (m.run) {
        m.run(db);
      }
      insertMigration.run(m.id, m.name, new Date().toISOString());
    });

    if (migration.disableForeignKeys) {
      db.pragma('foreign_keys = OFF');
      try {
        applyTx(migration);
      } finally {
        db.pragma('foreign_keys = ON');
      }
    } else {
      applyTx(migration);
    }
    newlyApplied.push(migration.id);
  }

  return newlyApplied;
}

export function listAppliedMigrations(db: Database.Database): AppliedMigration[] {
  const rows = db
    .prepare('SELECT id, name, applied_at AS appliedAt FROM schema_migrations ORDER BY id ASC')
    .all() as AppliedMigration[];
  return rows;
}
