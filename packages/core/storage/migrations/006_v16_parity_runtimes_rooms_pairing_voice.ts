import type Database from 'better-sqlite3';
import type { Migration } from './001_initial_schema.js';

function getColumnNames(db: Database.Database, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

export const V16_PARITY_RUNTIMES_ROOMS_PAIRING_VOICE_MIGRATION: Migration = {
  id: '006',
  name: 'v16_parity_runtimes_rooms_pairing_voice',
  sql: `
CREATE TABLE IF NOT EXISTS local_runtimes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ollama', 'lmstudio', 'llamacpp', 'vllm', 'koboldcpp', 'localai', 'openai-compatible')),
  base_url TEXT NOT NULL,
  api_key_encrypted TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  is_auto_discovered INTEGER NOT NULL DEFAULT 0 CHECK (is_auto_discovered IN (0, 1)),
  default_model_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_local_runtimes_base_url ON local_runtimes(base_url);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pairing_codes_expires ON pairing_codes(expires_at);

CREATE TABLE IF NOT EXISTS paired_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_paired_sessions_token_hash ON paired_sessions(token_hash);

CREATE TABLE IF NOT EXISTS ssh_tunnels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  ssh_host TEXT NOT NULL,
  ssh_port INTEGER NOT NULL DEFAULT 22 CHECK (ssh_port BETWEEN 1 AND 65535),
  ssh_user TEXT NOT NULL,
  identity_file TEXT,
  remote_port INTEGER NOT NULL DEFAULT 8799 CHECK (remote_port BETWEEN 1 AND 65535),
  local_port INTEGER NOT NULL DEFAULT 18799 CHECK (local_port BETWEEN 1024 AND 65535),
  auto_connect INTEGER NOT NULL DEFAULT 0 CHECK (auto_connect IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  run(db: Database.Database): void {
    const botCols = getColumnNames(db, 'bots');
    const alterations: Array<[string, string]> = [
      ['runtime_id', 'TEXT REFERENCES local_runtimes(id) ON DELETE SET NULL'],
      ['voice_enabled', 'INTEGER NOT NULL DEFAULT 0 CHECK (voice_enabled IN (0, 1))'],
      [
        'voice_provider',
        "TEXT NOT NULL DEFAULT 'none' CHECK (voice_provider IN ('none', 'browser', 'local_tts'))",
      ],
      ['voice_id', 'TEXT'],
      ['voice_tts_url', 'TEXT'],
      ['voice_stt_url', 'TEXT'],
    ];
    for (const [col, def] of alterations) {
      if (!botCols.has(col)) {
        db.exec(`ALTER TABLE bots ADD COLUMN ${col} ${def};`);
      }
    }
  },
};
