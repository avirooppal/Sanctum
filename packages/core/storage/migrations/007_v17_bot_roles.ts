import type Database from 'better-sqlite3';
import type { Migration } from './001_initial_schema.js';

/** v1.6 role-specialized bots (spec/09-bot-roles.md). Non-destructive: existing bots become role 'custom'. */
export const V17_BOT_ROLES_MIGRATION: Migration = {
  id: '007',
  name: 'v17_bot_roles',
  sql: '',
  run(db: Database.Database): void {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>).map((r) => r.name),
    );
    const alterations: Array<[string, string]> = [
      ['role_id', "TEXT NOT NULL DEFAULT 'custom' CHECK (role_id IN ('researcher','inbox_helper','coding_buddy','assistant','custom'))"],
      ['role_version', 'INTEGER'],
      ['role_settings_json', 'TEXT'],
    ];
    for (const [col, def] of alterations) {
      if (!cols.has(col)) db.exec(`ALTER TABLE bots ADD COLUMN ${col} ${def};`);
    }
  },
};
