import type { Migration } from './001_initial_schema.js';

/** v2.1 Run traces: prompt, reply, thinking, tool call, result, retries, duration. */
export const V21_RUN_TRACES_MIGRATION: Migration = {
  id: '011',
  name: 'v21_run_traces',
  sql: `
CREATE TABLE IF NOT EXISTS run_traces (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL CHECK (kind IN ('llm_turn', 'tool_call', 'retry')),
  stage TEXT,
  model_id TEXT,
  prompt_json TEXT,
  reply_text TEXT,
  thinking_text TEXT,
  tool_name TEXT,
  tool_args_json TEXT,
  tool_result_text TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1 CHECK (ok IN (0, 1)),
  error_text TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_traces_bot_created ON run_traces(bot_id, created_at DESC, seq DESC);
CREATE INDEX IF NOT EXISTS idx_run_traces_run_seq ON run_traces(run_id, seq ASC);
`,
};
