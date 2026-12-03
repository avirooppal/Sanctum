import fs from 'node:fs';
import path from 'node:path';

export type PlanState = 'idle' | 'draft' | 'approved' | 'rejected';

export interface BotPlanRecord {
  readonly botId: string;
  readonly state: PlanState;
  readonly planPath: string;
  readonly content: string;
  readonly feedback?: string;
  readonly updatedAt: string;
}

export class PlanApprovalRequiredError extends Error {
  public readonly code = 'approval_required' as const;
  public readonly botId: string;

  constructor(botId: string, state: PlanState) {
    super(
      `Plan mode is active for bot "${botId}" (state=${state}). Explicit user approval of PLAN.md is required before mutating workspace files.`,
    );
    this.name = 'PlanApprovalRequiredError';
    this.botId = botId;
  }
}

function sanitizeBotIdSegment(botId: string): string {
  const cleaned = botId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleaned) throw new Error('Invalid botId for PlanModeManager.');
  return cleaned;
}

/**
 * Carried-over Sanctum Plan Mode manager (REQ-020):
 * - Drafts `PLAN.md` inside `<dataDir>/bots/<botId>/files/PLAN.md`.
 * - Tracks explicit review state (`idle` | `draft` | `approved` | `rejected`).
 * - Gates file mutations via `assertMutationAllowed(botId)` until the user explicitly approves.
 */
export class PlanModeManager {
  private readonly dataDir: string;
  private readonly states = new Map<string, { state: PlanState; feedback?: string; updatedAt: string }>();
  private readonly activePlanModeBots = new Set<string>();

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
  }

  public getPlanPath(botId: string): string {
    return path.join(this.dataDir, 'bots', sanitizeBotIdSegment(botId), 'files', 'PLAN.md');
  }

  public enablePlanMode(botId: string): void {
    this.activePlanModeBots.add(botId);
    if (!this.states.has(botId)) {
      this.states.set(botId, { state: 'idle', updatedAt: new Date().toISOString() });
    }
  }

  public disablePlanMode(botId: string): void {
    this.activePlanModeBots.delete(botId);
  }

  public isPlanModeEnabled(botId: string): boolean {
    return this.activePlanModeBots.has(botId);
  }

  public createDraft(botId: string, planMarkdown: string): BotPlanRecord {
    const planPath = this.getPlanPath(botId);
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, planMarkdown, 'utf8');
    const now = new Date().toISOString();
    this.activePlanModeBots.add(botId);
    this.states.set(botId, { state: 'draft', updatedAt: now });
    return {
      botId,
      state: 'draft',
      planPath,
      content: planMarkdown,
      updatedAt: now,
    };
  }

  public getPlan(botId: string): BotPlanRecord {
    const planPath = this.getPlanPath(botId);
    const content = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8') : '';
    const entry = this.states.get(botId) ?? {
      state: content ? ('draft' as PlanState) : ('idle' as PlanState),
      updatedAt: new Date().toISOString(),
    };
    return {
      botId,
      state: entry.state,
      planPath,
      content,
      feedback: entry.feedback,
      updatedAt: entry.updatedAt,
    };
  }

  public approvePlan(botId: string): BotPlanRecord {
    const current = this.getPlan(botId);
    if (current.state !== 'draft') {
      throw new Error(`Cannot approve plan for bot "${botId}" when state is "${current.state}".`);
    }
    const now = new Date().toISOString();
    this.states.set(botId, { state: 'approved', updatedAt: now });
    return {
      ...current,
      state: 'approved',
      feedback: undefined,
      updatedAt: now,
    };
  }

  public rejectPlan(botId: string, feedback?: string): BotPlanRecord {
    const current = this.getPlan(botId);
    const now = new Date().toISOString();
    this.states.set(botId, { state: 'rejected', feedback, updatedAt: now });
    return {
      ...current,
      state: 'rejected',
      feedback,
      updatedAt: now,
    };
  }

  public assertMutationAllowed(botId: string): void {
    if (!this.activePlanModeBots.has(botId)) return;
    const entry = this.states.get(botId);
    const state: PlanState = entry?.state ?? 'idle';
    if (state !== 'approved') {
      throw new PlanApprovalRequiredError(botId, state);
    }
  }

  public resetPlan(botId: string): void {
    this.states.set(botId, { state: 'idle', updatedAt: new Date().toISOString() });
  }
}
