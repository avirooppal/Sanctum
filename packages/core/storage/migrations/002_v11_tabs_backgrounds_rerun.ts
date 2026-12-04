import type { Migration } from './001_initial_schema.js';

export const V11_TABS_BACKGROUNDS_RERUN_MIGRATION: Migration = {
  id: '002',
  name: 'v11_tabs_backgrounds_rerun',
  sql: `
-- 1. Optional per-bot custom chat background JSON
ALTER TABLE bots ADD COLUMN background_json TEXT;

-- 2. Browser-style chat tab persistence on threads
ALTER TABLE threads ADD COLUMN tab_open INTEGER NOT NULL DEFAULT 1 CHECK (tab_open IN (0, 1));
ALTER TABLE threads ADD COLUMN tab_order INTEGER NOT NULL DEFAULT 0 CHECK (tab_order >= 0);
ALTER TABLE threads ADD COLUMN is_active_tab INTEGER NOT NULL DEFAULT 0 CHECK (is_active_tab IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_threads_bot_order
  ON threads(primary_bot_id, tab_order ASC, created_at ASC);

-- 3. Executed external side-effects ledger (safe rerun protection)
CREATE TABLE IF NOT EXISTS executed_side_effects (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL CHECK (message_seq >= 0),
  tool_name TEXT NOT NULL,
  risk_class TEXT NOT NULL,
  args_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_executed_side_effects_thread
  ON executed_side_effects(thread_id, message_seq);
`,
};
