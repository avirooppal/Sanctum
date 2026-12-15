import type Database from 'better-sqlite3';
import {
  ResearchBriefSchema,
  ResearchJobBudgetSchema,
  ResearchPlanSchema,
  type ResearchBrief,
  type ResearchClaim,
  type ResearchJob,
  type ResearchJobBudget,
  type ResearchJobStatus,
  type ResearchPlan,
  type ResearchSource,
  type ResearchStage,
} from '@sanctum/contracts';
import { generateId } from './repositories.js';

interface JobRow {
  id: string;
  bot_id: string;
  thread_id: string | null;
  brief_json: string;
  plan_json: string | null;
  status: ResearchJobStatus;
  stage: ResearchStage;
  budget_json: string;
  report_path: string | null;
  started_at: string;
  finished_at: string | null;
}

interface SourceRow {
  id: string;
  job_id: string;
  url: string;
  canonical_url: string;
  domain: string;
  title: string;
  fetched_at: string;
  content_hash: string;
  text_path: string;
  reliability: string;
}

interface ClaimRow {
  id: string;
  job_id: string;
  source_id: string;
  quote: string;
  claim: string;
  subq_id: string;
  supports_final: number;
}

function mapJob(r: JobRow): ResearchJob {
  return {
    id: r.id,
    botId: r.bot_id,
    threadId: r.thread_id,
    brief: ResearchBriefSchema.parse(JSON.parse(r.brief_json)),
    plan: r.plan_json ? ResearchPlanSchema.parse(JSON.parse(r.plan_json)) : null,
    status: r.status,
    stage: r.stage,
    budget: ResearchJobBudgetSchema.parse(JSON.parse(r.budget_json)),
    reportPath: r.report_path,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

function mapSource(r: SourceRow): ResearchSource {
  return {
    id: r.id,
    jobId: r.job_id,
    url: r.url,
    canonicalUrl: r.canonical_url,
    domain: r.domain,
    title: r.title,
    fetchedAt: r.fetched_at,
    contentHash: r.content_hash,
    textPath: r.text_path,
    reliability: r.reliability,
  };
}

function mapClaim(r: ClaimRow): ResearchClaim {
  return {
    id: r.id,
    jobId: r.job_id,
    sourceId: r.source_id,
    quote: r.quote,
    claim: r.claim,
    subqId: r.subq_id,
    supportsFinal: r.supports_final === 1,
  };
}

export interface CreateResearchJobInput {
  readonly botId: string;
  readonly threadId?: string | null;
  readonly brief: ResearchBrief;
  readonly budget: ResearchJobBudget;
}

export interface AddResearchSourceInput {
  readonly jobId: string;
  readonly url: string;
  readonly canonicalUrl: string;
  readonly domain: string;
  readonly title: string;
  readonly contentHash: string;
  readonly textPath: string;
  readonly reliability: string;
}

export interface AddResearchClaimInput {
  readonly jobId: string;
  readonly sourceId: string;
  readonly quote: string;
  readonly claim: string;
  readonly subqId: string;
}

/** Persistence for Researcher jobs. Stage state lives in the row so jobs resume after a restart. */
export class ResearchRepository {
  constructor(private readonly db: Database.Database) {}

  public createJob(input: CreateResearchJobInput): ResearchJob {
    const id = generateId('rjob');
    this.db
      .prepare(
        `INSERT INTO research_jobs (id, bot_id, thread_id, brief_json, status, stage, budget_json, started_at)
         VALUES (?, ?, ?, ?, 'pending', 'scope', ?, ?)`,
      )
      .run(
        id,
        input.botId,
        input.threadId ?? null,
        JSON.stringify(input.brief),
        JSON.stringify(input.budget),
        new Date().toISOString(),
      );
    return this.getJob(id)!;
  }

  public getJob(id: string): ResearchJob | null {
    const row = this.db.prepare('SELECT * FROM research_jobs WHERE id = ?').get(id) as JobRow | undefined;
    return row ? mapJob(row) : null;
  }

  public listJobsByBot(botId: string, limit = 50): ResearchJob[] {
    const rows = this.db
      .prepare('SELECT * FROM research_jobs WHERE bot_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(botId, limit) as JobRow[];
    return rows.map(mapJob);
  }

  /** Jobs left `running` by a crash/restart; the pipeline resumes them at the last saved stage. */
  public listResumableJobs(): ResearchJob[] {
    const rows = this.db
      .prepare("SELECT * FROM research_jobs WHERE status IN ('pending', 'running') ORDER BY started_at")
      .all() as JobRow[];
    return rows.map(mapJob);
  }

  public countJobsByBot(botId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM research_jobs WHERE bot_id = ?')
      .get(botId) as { c: number };
    return row.c;
  }

  public saveProgress(
    id: string,
    patch: {
      status?: ResearchJobStatus;
      stage?: ResearchStage;
      plan?: ResearchPlan | null;
      budget?: ResearchJobBudget;
      reportPath?: string | null;
      finished?: boolean;
    },
  ): ResearchJob {
    const cur = this.getJob(id);
    if (!cur) throw new Error(`Research job ${id} not found.`);
    this.db
      .prepare(
        `UPDATE research_jobs SET status = ?, stage = ?, plan_json = ?, budget_json = ?,
           report_path = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.stage ?? cur.stage,
        patch.plan !== undefined
          ? patch.plan
            ? JSON.stringify(patch.plan)
            : null
          : cur.plan
            ? JSON.stringify(cur.plan)
            : null,
        JSON.stringify(patch.budget ?? cur.budget),
        patch.reportPath !== undefined ? patch.reportPath : cur.reportPath,
        patch.finished ? new Date().toISOString() : cur.finishedAt,
        id,
      );
    return this.getJob(id)!;
  }

  public addSource(input: AddResearchSourceInput): ResearchSource {
    const existing = this.getSourceByCanonicalUrl(input.jobId, input.canonicalUrl);
    if (existing) return existing;
    const id = generateId('rsrc');
    this.db
      .prepare(
        `INSERT INTO research_sources
           (id, job_id, url, canonical_url, domain, title, fetched_at, content_hash, text_path, reliability)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.jobId,
        input.url,
        input.canonicalUrl,
        input.domain,
        input.title,
        new Date().toISOString(),
        input.contentHash,
        input.textPath,
        input.reliability,
      );
    return this.getSource(id)!;
  }

  public getSource(id: string): ResearchSource | null {
    const row = this.db.prepare('SELECT * FROM research_sources WHERE id = ?').get(id) as
      | SourceRow
      | undefined;
    return row ? mapSource(row) : null;
  }

  public getSourceByCanonicalUrl(jobId: string, canonicalUrl: string): ResearchSource | null {
    const row = this.db
      .prepare('SELECT * FROM research_sources WHERE job_id = ? AND canonical_url = ?')
      .get(jobId, canonicalUrl) as SourceRow | undefined;
    return row ? mapSource(row) : null;
  }

  public listSources(jobId: string): ResearchSource[] {
    const rows = this.db
      .prepare('SELECT * FROM research_sources WHERE job_id = ? ORDER BY rowid')
      .all(jobId) as SourceRow[];
    return rows.map(mapSource);
  }

  public addClaim(input: AddResearchClaimInput): ResearchClaim {
    const id = generateId('rclm');
    this.db
      .prepare(
        `INSERT INTO research_claims (id, job_id, source_id, quote, claim, subq_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.jobId, input.sourceId, input.quote, input.claim, input.subqId);
    return mapClaim(this.db.prepare('SELECT * FROM research_claims WHERE id = ?').get(id) as ClaimRow);
  }

  public listClaims(jobId: string): ResearchClaim[] {
    const rows = this.db
      .prepare('SELECT * FROM research_claims WHERE job_id = ? ORDER BY rowid')
      .all(jobId) as ClaimRow[];
    return rows.map(mapClaim);
  }

  public markClaimsSupportingFinal(claimIds: readonly string[]): void {
    const stmt = this.db.prepare('UPDATE research_claims SET supports_final = 1 WHERE id = ?');
    for (const id of claimIds) stmt.run(id);
  }
}
