import type { Migration } from './001_initial_schema.js';

/** v1.6 Researcher pipeline tables (spec/09-bot-roles.md §4.4). Additive, FK-cascaded on bot delete. */
export const V18_RESEARCH_PIPELINE_MIGRATION: Migration = {
  id: '008',
  name: 'v18_research_pipeline',
  sql: `
CREATE TABLE IF NOT EXISTS research_jobs (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  brief_json TEXT NOT NULL,
  plan_json TEXT,
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'running', 'completed', 'stopped', 'failed')),
  stage TEXT NOT NULL
    CHECK (stage IN ('scope', 'plan', 'search', 'read', 'verify', 'synthesize', 'cite_check', 'report')),
  budget_json TEXT NOT NULL,
  report_path TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_research_jobs_bot_id ON research_jobs(bot_id);
CREATE INDEX IF NOT EXISTS idx_research_jobs_thread_id ON research_jobs(thread_id);
CREATE INDEX IF NOT EXISTS idx_research_jobs_status ON research_jobs(status);

CREATE TABLE IF NOT EXISTS research_sources (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  domain TEXT NOT NULL,
  title TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  text_path TEXT NOT NULL,
  reliability TEXT NOT NULL,
  UNIQUE (job_id, canonical_url)
);

CREATE INDEX IF NOT EXISTS idx_research_sources_job_id ON research_sources(job_id);

CREATE TABLE IF NOT EXISTS research_claims (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES research_sources(id) ON DELETE CASCADE,
  quote TEXT NOT NULL,
  claim TEXT NOT NULL,
  subq_id TEXT NOT NULL,
  supports_final INTEGER NOT NULL DEFAULT 0 CHECK (supports_final IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_research_claims_job_id ON research_claims(job_id);
CREATE INDEX IF NOT EXISTS idx_research_claims_source_id ON research_claims(source_id);
CREATE INDEX IF NOT EXISTS idx_research_claims_subq_id ON research_claims(subq_id);
`,
};
