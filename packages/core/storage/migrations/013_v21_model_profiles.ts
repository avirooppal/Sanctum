import type { Migration } from './001_initial_schema.js';

/** v2.1 Persisted empirical model capability profiles (Basic / Standard / Advanced + user overrides). */
export const V21_MODEL_PROFILES_MIGRATION: Migration = {
  id: '013',
  name: 'v21_model_profiles',
  sql: `
CREATE TABLE IF NOT EXISTS model_profiles (
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  context_length INTEGER NOT NULL CHECK (context_length > 0),
  valid_json_score REAL NOT NULL DEFAULT 0,
  tool_choice_score REAL NOT NULL DEFAULT 0,
  instruction_score REAL NOT NULL DEFAULT 0,
  multi_step_score REAL NOT NULL DEFAULT 0,
  tier TEXT NOT NULL CHECK (tier IN ('basic', 'standard', 'advanced')),
  user_override_tier TEXT CHECK (user_override_tier IS NULL OR user_override_tier IN ('basic', 'standard', 'advanced')),
  user_override_context_length INTEGER CHECK (user_override_context_length IS NULL OR user_override_context_length > 0),
  tested_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider_id, model_id)
);
`,
};
