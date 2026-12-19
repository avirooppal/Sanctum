import type { Migration } from './001_initial_schema.js';

/** v2.2 Pluggable per-bot and per-thread memory layers (sanctum, songe, neurosleepnet). */
export const V22_MEMORY_LAYERS_MIGRATION: Migration = {
  id: '014',
  name: 'v22_memory_layers',
  run: (db) => {
    const botCols = new Set(
      (db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!botCols.has('memory_layer')) {
      db.exec(`
        ALTER TABLE bots ADD COLUMN memory_layer TEXT NOT NULL DEFAULT 'sanctum'
          CHECK (memory_layer IN ('sanctum', 'songe', 'neurosleepnet'));
      `);
    }
    if (!botCols.has('memory_layer_config_json')) {
      db.exec(`
        ALTER TABLE bots ADD COLUMN memory_layer_config_json TEXT;
      `);
    }

    const threadCols = new Set(
      (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!threadCols.has('memory_layer_override')) {
      db.exec(`
        ALTER TABLE threads ADD COLUMN memory_layer_override TEXT
          CHECK (memory_layer_override IS NULL OR memory_layer_override IN ('sanctum', 'songe', 'neurosleepnet'));
      `);
    }
  },
  sql: '',
};
