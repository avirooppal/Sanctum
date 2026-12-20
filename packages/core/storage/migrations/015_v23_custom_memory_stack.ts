import type { Migration } from './001_initial_schema.js';

/**
 * v2.3 Custom memory stack migration.
 * - Cleans up any legacy non-standard memory_layer rows back to 'sanctum'.
 * - Adds memory_stack_mode / memory_stack_override columns without a restrictive
 *   legacy CHECK constraint so upgraded databases can store 'custom' safely.
 */
export const V23_CUSTOM_MEMORY_STACK_MIGRATION: Migration = {
  id: '015',
  name: 'v23_custom_memory_stack',
  run: (db) => {
    const botCols = new Set(
      (db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (botCols.has('memory_layer')) {
      db.exec(`
        UPDATE bots
        SET memory_layer = 'sanctum'
        WHERE memory_layer NOT IN ('sanctum', 'custom');
      `);
    }
    if (!botCols.has('memory_stack_mode')) {
      db.exec(`
        ALTER TABLE bots ADD COLUMN memory_stack_mode TEXT NOT NULL DEFAULT 'standard'
          CHECK (memory_stack_mode IN ('standard', 'custom'));
      `);
    }

    const threadCols = new Set(
      (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (threadCols.has('memory_layer_override')) {
      db.exec(`
        UPDATE threads
        SET memory_layer_override = NULL
        WHERE memory_layer_override IS NOT NULL
          AND memory_layer_override NOT IN ('sanctum', 'custom');
      `);
    }
    if (!threadCols.has('memory_stack_override')) {
      db.exec(`
        ALTER TABLE threads ADD COLUMN memory_stack_override TEXT
          CHECK (memory_stack_override IS NULL OR memory_stack_override IN ('standard', 'custom'));
      `);
    }
  },
  sql: '',
};
