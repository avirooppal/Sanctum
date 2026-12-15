import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

export interface EraseAllDataResult {
  readonly ok: true;
  readonly erasedAt: string;
  readonly clearedTables: number;
  readonly removedPaths: string[];
}

const TABLES_TO_CLEAR = [
  'delegated_tasks',
  'tool_invocations',
  'executed_side_effects',
  'bot_command_allowlist',
  'bot_send_usage_daily',
  'bot_first_app_use',
  'bot_skills',
  'installed_skills',
  'bot_integrations',
  'bot_secret_grants',
  'routine_runs',
  'routines',
  'memories',
  'approvals',
  'runs',
  'messages',
  'threads',
  'room_members',
  'rooms',
  'activity_events',
  'usage_daily',
  'secrets',
  'integrations',
  'rag_chunks',
  'rag_documents',
  'bots',
  'settings',
];

const DATA_SUBDIRS_TO_REMOVE = ['backgrounds', 'workspaces', 'blobs'];

/**
 * Permanently erases all user data from SQLite (preserving schema_migrations)
 * and removes local user directories/files inside dataDir.
 */
export function eraseAllData(db: Database.Database, dataDir?: string): EraseAllDataResult {
  const existingTables = new Set(
    (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name),
  );

  let clearedTables = 0;
  const wipeTx = db.transaction(() => {
    for (const table of TABLES_TO_CLEAR) {
      if (existingTables.has(table)) {
        db.prepare(`DELETE FROM "${table}"`).run();
        clearedTables++;
      }
    }
    if (existingTables.has('messages_fts')) {
      db.prepare(`INSERT INTO messages_fts(messages_fts) VALUES('rebuild')`).run();
    }
    if (existingTables.has('memories_fts')) {
      db.prepare(`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`).run();
    }
  });
  wipeTx();

  try {
    db.exec('VACUUM');
  } catch {
    // Ignore VACUUM errors on in-memory or busy handles
  }

  const removedPaths: string[] = [];
  if (dataDir && fs.existsSync(dataDir)) {
    const resolvedRoot = path.resolve(dataDir);
    for (const sub of DATA_SUBDIRS_TO_REMOVE) {
      const target = path.resolve(resolvedRoot, sub);
      if (target.startsWith(resolvedRoot + path.sep) && fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removedPaths.push(sub);
      }
    }
    for (const fileName of ['audit.jsonl', 'sanctum.db.pre-v14.bak']) {
      const target = path.resolve(resolvedRoot, fileName);
      if (target.startsWith(resolvedRoot + path.sep) && fs.existsSync(target)) {
        fs.rmSync(target, { force: true });
        removedPaths.push(fileName);
      }
    }
  }

  return {
    ok: true,
    erasedAt: new Date().toISOString(),
    clearedTables,
    removedPaths,
  };
}
