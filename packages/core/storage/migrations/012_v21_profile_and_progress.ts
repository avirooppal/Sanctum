import type { Migration } from './001_initial_schema.js';

/** v2.1 Shared user profile memories + persistent task progress & dead ends across restarts. */
export const V21_PROFILE_AND_PROGRESS_MIGRATION: Migration = {
  id: '012',
  name: 'v21_profile_and_progress',
  sql: `
CREATE TABLE IF NOT EXISTS user_profile_memories (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('preference', 'person', 'fact')),
  content TEXT NOT NULL CHECK (length(content) <= 500),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_profile_rank ON user_profile_memories(pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS task_progress (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  goal TEXT NOT NULL,
  completed_steps_json TEXT NOT NULL DEFAULT '[]',
  dead_ends_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'needs_you')),
  updated_at TEXT NOT NULL,
  UNIQUE(thread_id, bot_id)
);

CREATE INDEX IF NOT EXISTS idx_task_progress_thread_bot ON task_progress(thread_id, bot_id);
`,
};
