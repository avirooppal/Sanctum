import type { Migration } from './001_initial_schema.js';

/** v1.6 Inbox Helper pipeline tables (spec/09-bot-roles.md §5). Additive, FK-cascaded on bot delete. */
export const V19_INBOX_PIPELINE_MIGRATION: Migration = {
  id: '009',
  name: 'v19_inbox_pipeline',
  sql: `
CREATE TABLE IF NOT EXISTS inbox_digests (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  status TEXT NOT NULL
    CHECK (status IN ('running', 'completed', 'stopped', 'failed')),
  message_count INTEGER NOT NULL DEFAULT 0,
  needs_you_count INTEGER NOT NULL DEFAULT 0,
  draft_count INTEGER NOT NULL DEFAULT 0,
  fyi_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  since_at TEXT,
  markdown TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_inbox_digests_bot_id ON inbox_digests(bot_id);
CREATE INDEX IF NOT EXISTS idx_inbox_digests_created_at ON inbox_digests(created_at);

CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  digest_id TEXT NOT NULL REFERENCES inbox_digests(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  thread_id TEXT,
  from_raw TEXT NOT NULL,
  from_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  received_at TEXT NOT NULL,
  category TEXT NOT NULL
    CHECK (category IN ('needs_reply', 'needs_action', 'fyi', 'newsletter', 'receipt', 'spam_like')),
  urgency INTEGER NOT NULL DEFAULT 0 CHECK (urgency BETWEEN 0 AND 3),
  score REAL NOT NULL DEFAULT 0,
  is_needs_you INTEGER NOT NULL DEFAULT 0 CHECK (is_needs_you IN (0, 1)),
  rank_position INTEGER,
  deadline TEXT,
  asks_user_decision INTEGER NOT NULL DEFAULT 0 CHECK (asks_user_decision IN (0, 1)),
  reason TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1)),
  snoozed_until TEXT,
  UNIQUE (bot_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_inbox_items_digest_id ON inbox_items(digest_id);
CREATE INDEX IF NOT EXISTS idx_inbox_items_bot_id ON inbox_items(bot_id);

CREATE TABLE IF NOT EXISTS inbox_drafts (
  id TEXT PRIMARY KEY,
  digest_id TEXT NOT NULL REFERENCES inbox_digests(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  remote_draft_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'edited', 'sent', 'discarded')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (bot_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_inbox_drafts_digest_id ON inbox_drafts(digest_id);
CREATE INDEX IF NOT EXISTS idx_inbox_drafts_bot_id ON inbox_drafts(bot_id);

CREATE TABLE IF NOT EXISTS voice_profiles (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  profile_json TEXT NOT NULL,
  include_in_backup INTEGER NOT NULL DEFAULT 0 CHECK (include_in_backup IN (0, 1)),
  updated_at TEXT NOT NULL
);
`,
};
