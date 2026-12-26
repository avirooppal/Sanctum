import type { Migration } from './001_initial_schema.js';

/**
 * v2.4 Context Intelligence, Multimodal Vision, Hybrid Recall & Daemon App Lock migration.
 * Strictly additive and idempotent for existing SQLite databases.
 */
export const V24_CONTEXT_VISION_LOCK_MIGRATION: Migration = {
  id: '016',
  name: 'v24_context_vision_lock',
  run: (db) => {
    const threadCols = new Set(
      (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!threadCols.has('rolling_summary')) {
      db.exec(`ALTER TABLE threads ADD COLUMN rolling_summary TEXT;`);
    }
    if (!threadCols.has('summary_up_to_msg_id')) {
      db.exec(`ALTER TABLE threads ADD COLUMN summary_up_to_msg_id TEXT;`);
    }
    if (!threadCols.has('summary_updated_at')) {
      db.exec(`ALTER TABLE threads ADD COLUMN summary_updated_at TEXT;`);
    }
    if (!threadCols.has('summary_tainted')) {
      db.exec(`ALTER TABLE threads ADD COLUMN summary_tainted INTEGER NOT NULL DEFAULT 0;`);
    }

    const msgCols = new Set(
      (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!msgCols.has('recalled_context_json')) {
      db.exec(`ALTER TABLE messages ADD COLUMN recalled_context_json TEXT;`);
    }

    const profileCols = new Set(
      (db.prepare('PRAGMA table_info(model_profiles)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!profileCols.has('supports_vision')) {
      db.exec(`ALTER TABLE model_profiles ADD COLUMN supports_vision INTEGER NOT NULL DEFAULT 0;`);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_embeddings (
        id TEXT PRIMARY KEY,
        target_kind TEXT NOT NULL CHECK (target_kind IN ('bot_memory', 'user_profile', 'entity')),
        target_id TEXT NOT NULL,
        scope_bot_id TEXT,
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(target_kind, target_id, model_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_embeddings_scope
        ON memory_embeddings(target_kind, scope_bot_id);

      CREATE TABLE IF NOT EXISTS memory_entities (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('global', 'bot')),
        bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        provenance TEXT NOT NULL DEFAULT 'conversation',
        tainted INTEGER NOT NULL DEFAULT 0,
        mention_count INTEGER NOT NULL DEFAULT 1,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(scope, bot_id, canonical_name)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_entities_bot
        ON memory_entities(scope, bot_id, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS memory_relations (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('global', 'bot')),
        bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE,
        source_entity_id TEXT NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        target_entity_id TEXT NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
        tainted INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE(source_entity_id, relation, target_entity_id)
      );

      CREATE TABLE IF NOT EXISTS message_attachments (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('image')),
        mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
        filename TEXT NOT NULL,
        storage_rel_path TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        width INTEGER,
        height INTEGER,
        ocr_text TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_message_attachments_msg
        ON message_attachments(message_id);
      CREATE INDEX IF NOT EXISTS idx_message_attachments_thread
        ON message_attachments(thread_id);

      CREATE TABLE IF NOT EXISTS run_context_breakdowns (
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        context_limit_tokens INTEGER NOT NULL,
        slots_json TEXT NOT NULL,
        recalled_items_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_context_breakdowns_thread
        ON run_context_breakdowns(thread_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS app_lock_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'passphrase' CHECK (mode IN ('passphrase', 'windows_hello', 'both')),
        passphrase_hash TEXT,
        passphrase_salt TEXT,
        idle_timeout_minutes INTEGER NOT NULL DEFAULT 15,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        lockout_until TEXT,
        updated_at TEXT NOT NULL
      );
    `);
  },
  sql: '',
};
