import type { Migration } from './001_initial_schema.js';

/** v1.6 Coding Buddy / Reviewer tables (spec/09-bot-roles.md §6). Additive, FK-cascaded on bot delete. */
export const V20_CODING_PIPELINE_MIGRATION: Migration = {
  id: '010',
  name: 'v20_coding_pipeline',
  sql: `
CREATE TABLE IF NOT EXISTS code_sessions (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  mode TEXT NOT NULL CHECK (mode IN ('build', 'review')),
  working_folder TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'stopped', 'failed')),
  plan_json TEXT,
  verdict TEXT CHECK (verdict IN ('approve', 'changes_requested')),
  test_summary TEXT,
  diff_summary TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_code_sessions_bot_id ON code_sessions(bot_id);
CREATE INDEX IF NOT EXISTS idx_code_sessions_created_at ON code_sessions(created_at);

CREATE TABLE IF NOT EXISTS review_findings (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  severity TEXT NOT NULL CHECK (severity IN ('blocker', 'major', 'minor', 'nit')),
  category TEXT NOT NULL CHECK (category IN ('bug', 'security', 'perf', 'design', 'tests', 'style')),
  file_path TEXT NOT NULL,
  line_start INTEGER NOT NULL CHECK (line_start >= 1),
  line_end INTEGER NOT NULL CHECK (line_end >= 1),
  title TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '',
  explanation TEXT NOT NULL DEFAULT '',
  suggested_patch TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'applied', 'dismissed'))
);

CREATE INDEX IF NOT EXISTS idx_review_findings_session_id ON review_findings(session_id);
CREATE INDEX IF NOT EXISTS idx_review_findings_bot_id ON review_findings(bot_id);
`,
};
