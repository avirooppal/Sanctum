import type Database from 'better-sqlite3';

export interface Migration {
  readonly id: string;
  readonly name: string;
  readonly sql: string;
  readonly disableForeignKeys?: boolean;
  readonly preBackupSuffix?: string;
  readonly run?: (db: Database.Database) => void;
}

export const INITIAL_SCHEMA_MIGRATION: Migration = {
  id: '001',
  name: 'initial_schema',
  sql: `
-- 1. bots
CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  job TEXT NOT NULL,
  instructions TEXT NOT NULL,
  avatar TEXT,
  provider_id TEXT NOT NULL CHECK (provider_id IN ('ollama', 'lmstudio', 'openai-local', 'mock')),
  model_id TEXT NOT NULL,
  autonomy_level TEXT NOT NULL DEFAULT 'auto_read_only'
    CHECK (autonomy_level IN ('ask_first', 'auto_read_only', 'auto_safe', 'full_access')),
  allow_send_as_user INTEGER NOT NULL DEFAULT 0 CHECK (allow_send_as_user IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'idle'
    CHECK (status IN ('idle', 'working', 'needs_you', 'failed', 'offline')),
  computer_enabled INTEGER NOT NULL DEFAULT 1 CHECK (computer_enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 2. threads
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('direct', 'room')),
  title TEXT NOT NULL,
  primary_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
  max_turns_per_msg INTEGER NOT NULL DEFAULT 8 CHECK (max_turns_per_msg > 0),
  max_ping_pong INTEGER NOT NULL DEFAULT 2 CHECK (max_ping_pong > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_threads_primary_bot_id ON threads(primary_bot_id);

-- 3. thread_participants
CREATE TABLE thread_participants (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  PRIMARY KEY (thread_id, bot_id)
);

-- 4. runs (created before messages so messages.run_id can reference runs.id)
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('chat', 'routine', 'catchup', 'webhook', 'handoff')),
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'running', 'waiting_approval', 'waiting_takeover', 'completed', 'stopped', 'failed')
  ),
  tainted INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0, 1)),
  model_id TEXT NOT NULL,
  step_count INTEGER NOT NULL DEFAULT 0 CHECK (step_count >= 0),
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX idx_runs_thread_id ON runs(thread_id);
CREATE INDEX idx_runs_bot_status ON runs(bot_id, status);

-- 5. messages
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('user', 'bot', 'system')),
  sender_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
  content_md TEXT NOT NULL,
  attachments_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (thread_id, seq)
);

CREATE INDEX idx_messages_thread_seq ON messages(thread_id, seq);

-- 6. approvals
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  call_id TEXT NOT NULL,
  risk_category TEXT NOT NULL CHECK (
    risk_category IN ('question', 'signin', 'send', 'buy', 'delete', 'run', 'publish', 'permission', 'memory')
  ),
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  args_sha256 TEXT NOT NULL,
  summary_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'edited_approved', 'denied', 'expired')),
  expires_at TEXT,
  resolved_at TEXT
);

CREATE INDEX idx_approvals_run_id ON approvals(run_id);
CREATE INDEX idx_approvals_bot_status ON approvals(bot_id, status);

-- 7. bot_memories
CREATE TABLE bot_memories (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('preference', 'person', 'fact')),
  content TEXT NOT NULL CHECK (length(content) <= 500),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  provenance TEXT NOT NULL CHECK (provenance IN ('user', 'bot_approved', 'imported', 'sanctum_migrated')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_bot_memories_bot_rank ON bot_memories(bot_id, pinned DESC, updated_at DESC);

-- 8. routines
CREATE TABLE routines (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  trigger_type TEXT NOT NULL CHECK (
    trigger_type IN ('once', 'daily_weekdays', 'interval_window', 'cron', 'app_event', 'webhook')
  ),
  schedule_json TEXT NOT NULL,
  keep_awake_ac INTEGER NOT NULL DEFAULT 0 CHECK (keep_awake_ac IN (0, 1)),
  catchup_limit_hours INTEGER NOT NULL DEFAULT 12 CHECK (catchup_limit_hours >= 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  next_run_at TEXT,
  last_run_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_routines_bot_enabled ON routines(bot_id, enabled);
CREATE INDEX idx_routines_next_run_at ON routines(next_run_at);

-- 9. routine_runs
CREATE TABLE routine_runs (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  scheduled_for TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (
    outcome IN ('completed', 'catchup_completed', 'skipped_missed', 'expired_unanswered', 'failed', 'stopped')
  ),
  created_at TEXT NOT NULL
);

CREATE INDEX idx_routine_runs_routine_created ON routine_runs(routine_id, created_at DESC);

-- 10. secrets
CREATE TABLE secrets (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('login', 'api_key', 'app_password', 'onepassword_ref')),
  origin_domain TEXT NOT NULL,
  username TEXT,
  dpapi_blob BLOB NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_secrets_origin_domain ON secrets(origin_domain);

-- 11. bot_secret_grants
CREATE TABLE bot_secret_grants (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
  PRIMARY KEY (bot_id, secret_id)
);

-- 12. integrations
CREATE TABLE integrations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('builtin_app', 'mcp_stdio', 'mcp_url')),
  provider TEXT NOT NULL CHECK (provider IN ('github', 'linear', 'gmail', 'mcp')),
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  secret_id TEXT REFERENCES secrets(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL
);

-- 13. bot_integrations
CREATE TABLE bot_integrations (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  integration_id TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  allowed_tools_json TEXT,
  PRIMARY KEY (bot_id, integration_id)
);

-- 14. activity_events
CREATE TABLE activity_events (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (
    kind IN ('tool_call', 'approval', 'egress', 'takeover', 'routine', 'global_stop', 'error')
  ),
  summary TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_activity_events_bot_created ON activity_events(bot_id, created_at DESC);

-- 15. usage_daily
CREATE TABLE usage_daily (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  date_utc TEXT NOT NULL,
  model_id TEXT NOT NULL,
  runs_count INTEGER NOT NULL DEFAULT 0 CHECK (runs_count >= 0),
  tool_calls_count INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls_count >= 0),
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  container_seconds INTEGER NOT NULL DEFAULT 0 CHECK (container_seconds >= 0),
  PRIMARY KEY (bot_id, date_utc, model_id)
);

-- 16. bot_skills
CREATE TABLE bot_skills (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  config_json TEXT,
  PRIMARY KEY (bot_id, skill_id)
);

-- 17. settings
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- FTS5: messages_fts
CREATE VIRTUAL TABLE messages_fts USING fts5(
  content_md,
  content='messages',
  content_rowid='rowid'
);

CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content_md) VALUES (new.rowid, new.content_md);
END;

CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content_md) VALUES ('delete', old.rowid, old.content_md);
END;

CREATE TRIGGER messages_au AFTER UPDATE OF content_md ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content_md) VALUES ('delete', old.rowid, old.content_md);
  INSERT INTO messages_fts(rowid, content_md) VALUES (new.rowid, new.content_md);
END;

-- FTS5: bot_memories_fts
CREATE VIRTUAL TABLE bot_memories_fts USING fts5(
  content,
  content='bot_memories',
  content_rowid='rowid'
);

CREATE TRIGGER bot_memories_ai AFTER INSERT ON bot_memories BEGIN
  INSERT INTO bot_memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER bot_memories_ad AFTER DELETE ON bot_memories BEGIN
  INSERT INTO bot_memories_fts(bot_memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER bot_memories_au AFTER UPDATE OF content ON bot_memories BEGIN
  INSERT INTO bot_memories_fts(bot_memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO bot_memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;
`,
};
