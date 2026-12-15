import type Database from 'better-sqlite3';
import type {
  CodeMode,
  CodeSession,
  CodeSessionStatus,
  ReviewCategory,
  ReviewFinding,
  ReviewFindingStatus,
  ReviewSeverity,
  ReviewVerdict,
} from '@sanctum/contracts';
import { generateId } from './repositories.js';

interface SessionRow {
  id: string;
  bot_id: string;
  thread_id: string | null;
  mode: CodeMode;
  working_folder: string;
  status: CodeSessionStatus;
  plan_json: string | null;
  verdict: ReviewVerdict | null;
  test_summary: string | null;
  diff_summary: string | null;
  created_at: string;
  finished_at: string | null;
}

interface FindingRow {
  id: string;
  session_id: string;
  bot_id: string;
  severity: ReviewSeverity;
  category: ReviewCategory;
  file_path: string;
  line_start: number;
  line_end: number;
  title: string;
  evidence: string;
  explanation: string;
  suggested_patch: string | null;
  status: ReviewFindingStatus;
}

function mapSession(r: SessionRow): CodeSession {
  return {
    id: r.id,
    botId: r.bot_id,
    threadId: r.thread_id,
    mode: r.mode,
    workingFolder: r.working_folder,
    status: r.status,
    planJson: r.plan_json,
    verdict: r.verdict,
    testSummary: r.test_summary,
    diffSummary: r.diff_summary,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  };
}

function mapFinding(r: FindingRow): ReviewFinding {
  return {
    id: r.id,
    sessionId: r.session_id,
    botId: r.bot_id,
    severity: r.severity,
    category: r.category,
    filePath: r.file_path,
    lineStart: r.line_start,
    lineEnd: r.line_end,
    title: r.title,
    evidence: r.evidence,
    explanation: r.explanation,
    suggestedPatch: r.suggested_patch,
    status: r.status,
  };
}

export interface AddReviewFindingInput {
  readonly sessionId: string;
  readonly botId: string;
  readonly severity: ReviewSeverity;
  readonly category: ReviewCategory;
  readonly filePath: string;
  readonly lineStart: number;
  readonly lineEnd?: number;
  readonly title: string;
  readonly evidence: string;
  readonly explanation: string;
  readonly suggestedPatch?: string | null;
}

export class CodingRepository {
  constructor(private readonly db: Database.Database) {}

  public createSession(input: {
    botId: string;
    threadId?: string | null;
    mode: CodeMode;
    workingFolder: string;
  }): CodeSession {
    const id = generateId('cses');
    this.db
      .prepare(
        `INSERT INTO code_sessions (id, bot_id, thread_id, mode, working_folder, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(
        id,
        input.botId,
        input.threadId ?? null,
        input.mode,
        input.workingFolder,
        new Date().toISOString(),
      );
    return this.getSession(id)!;
  }

  public getSession(id: string): CodeSession | null {
    const row = this.db.prepare('SELECT * FROM code_sessions WHERE id = ?').get(id) as
      | SessionRow
      | undefined;
    return row ? mapSession(row) : null;
  }

  public listSessionsByBot(botId: string, limit = 30): CodeSession[] {
    const rows = this.db
      .prepare('SELECT * FROM code_sessions WHERE bot_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(botId, limit) as SessionRow[];
    return rows.map(mapSession);
  }

  public finishSession(
    id: string,
    patch: {
      status: CodeSessionStatus;
      planJson?: string | null;
      verdict?: ReviewVerdict | null;
      testSummary?: string | null;
      diffSummary?: string | null;
    },
  ): CodeSession {
    const cur = this.getSession(id);
    if (!cur) throw new Error(`Code session ${id} not found.`);
    this.db
      .prepare(
        `UPDATE code_sessions
         SET status = ?, plan_json = ?, verdict = ?, test_summary = ?, diff_summary = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.planJson !== undefined ? patch.planJson : cur.planJson,
        patch.verdict !== undefined ? patch.verdict : cur.verdict,
        patch.testSummary !== undefined ? patch.testSummary : cur.testSummary,
        patch.diffSummary !== undefined ? patch.diffSummary : cur.diffSummary,
        new Date().toISOString(),
        id,
      );
    return this.getSession(id)!;
  }

  public addFinding(input: AddReviewFindingInput): ReviewFinding {
    const id = generateId('rfnd');
    const lineStart = Math.max(1, Math.floor(input.lineStart));
    const lineEnd = Math.max(lineStart, Math.floor(input.lineEnd ?? lineStart));
    this.db
      .prepare(
        `INSERT INTO review_findings (
           id, session_id, bot_id, severity, category, file_path, line_start, line_end,
           title, evidence, explanation, suggested_patch, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      )
      .run(
        id,
        input.sessionId,
        input.botId,
        input.severity,
        input.category,
        input.filePath,
        lineStart,
        lineEnd,
        input.title,
        input.evidence,
        input.explanation,
        input.suggestedPatch ?? null,
      );
    return this.getFinding(id)!;
  }

  public getFinding(id: string): ReviewFinding | null {
    const row = this.db.prepare('SELECT * FROM review_findings WHERE id = ?').get(id) as
      | FindingRow
      | undefined;
    return row ? mapFinding(row) : null;
  }

  public listFindingsBySession(sessionId: string): ReviewFinding[] {
    const rows = this.db
      .prepare('SELECT * FROM review_findings WHERE session_id = ? ORDER BY rowid ASC')
      .all(sessionId) as FindingRow[];
    return rows.map(mapFinding);
  }

  public updateFindingStatus(id: string, status: ReviewFindingStatus): ReviewFinding | null {
    const cur = this.getFinding(id);
    if (!cur) return null;
    this.db.prepare('UPDATE review_findings SET status = ? WHERE id = ?').run(status, id);
    return this.getFinding(id);
  }
}
