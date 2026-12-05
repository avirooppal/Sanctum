import type { Migration } from './001_initial_schema.js';

export const V13_SUPERPOWERS_MIGRATION: Migration = {
  id: '004',
  name: 'v13_superpowers',
  sql: `
-- 1. Per-bot superpower modes (absence implies 'off'; delete_files capped at 'ask')
CREATE TABLE IF NOT EXISTS bot_superpowers (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  power_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('off', 'ask', 'allow')),
  config_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, power_id)
);

CREATE INDEX IF NOT EXISTS idx_bot_superpowers_bot ON bot_superpowers(bot_id);

-- 2. Canonical host folder grants per bot
CREATE TABLE IF NOT EXISTS bot_folder_grants (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  folder_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (bot_id, folder_path)
);

CREATE INDEX IF NOT EXISTS idx_bot_folder_grants_bot ON bot_folder_grants(bot_id);

-- 3. Persistent tool invocations for expandable in-chat tool rows, diffs, checkpoints, and citations
CREATE TABLE IF NOT EXISTS tool_invocations (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  power_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'denied', 'stopped')),
  detail_json TEXT,
  diff_text TEXT,
  checkpoint_id TEXT,
  citations_json TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tool_invocations_thread_created
  ON tool_invocations(thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_tool_invocations_run
  ON tool_invocations(run_id);
`,
};
