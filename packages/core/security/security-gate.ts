import crypto from 'node:crypto';
import {
  normalizeAutonomyLevel,
  type Approval,
  type AutonomyLevel,
  type RiskCategory,
  type SendPolicy,
  type SuperpowerId,
} from '@sanctum/contracts';

export type ToolRiskClass =
  | 'read'
  | 'bot_local_write'
  | 'container_exec'
  | 'app_write'
  | 'send'
  | 'buy'
  | 'delete'
  | 'publish'
  | 'permission'
  | 'question'
  | 'signin'
  | 'memory'
  | 'routine_create'
  | 'propose_bot'
  | 'delegate_task';

export interface SecurityEvaluationContext {
  readonly autonomyLevel: AutonomyLevel;
  readonly allowSendAsUser?: boolean;
  readonly sendPolicy?: SendPolicy;
  readonly sendDailyLimit?: number;
  readonly sendUsedToday?: number;
  readonly commandAllowlisted?: boolean;
  readonly firstAppUsePending?: boolean;
  readonly askBeforeContactingBots?: boolean;
  readonly runTainted: boolean;
  readonly riskClass: ToolRiskClass;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly priorSideEffectExecuted?: boolean;
  readonly powerId?: SuperpowerId;
}

export type PermissionDecision =
  | {
      readonly decision: 'allow';
      readonly argsSha256: string;
    }
  | {
      readonly decision: 'ask';
      readonly riskCategory: RiskCategory;
      readonly reason: string;
      readonly argsSha256: string;
    }
  | {
      readonly decision: 'deny';
      readonly reason: string;
      readonly argsSha256: string;
    };

export interface ApprovalBindingCheck {
  readonly runId: string;
  readonly callId: string;
  readonly args: Record<string, unknown>;
  readonly now?: Date;
}

export type ApprovalVerificationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: 'invalid_approval_binding' | 'approval_expired';
      readonly reason: string;
    };

/**
 * Deterministic canonical JSON serialization (sorted object keys recursively)
 * so cryptographic call bindings are invariant to key ordering.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`);
  return `{${entries.join(',')}}`;
}

export function canonicalArgsSha256(args: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(canonicalizeJson(args), 'utf8').digest('hex');
}

function toRiskCategory(riskClass: ToolRiskClass): RiskCategory {
  switch (riskClass) {
    case 'question':
      return 'question';
    case 'signin':
      return 'signin';
    case 'send':
      return 'send';
    case 'buy':
      return 'buy';
    case 'delete':
      return 'delete';
    case 'publish':
      return 'publish';
    case 'permission':
    case 'propose_bot':
    case 'delegate_task':
      return 'permission';
    case 'memory':
      return 'memory';
    case 'routine_create':
      return 'permission';
    case 'container_exec':
    case 'app_write':
    case 'bot_local_write':
    case 'read':
      return 'run';
  }
}

export const EXTERNAL_SIDE_EFFECT_RISK_CLASSES = new Set<ToolRiskClass>([
  'send',
  'app_write',
  'buy',
  'delete',
  'publish',
  'container_exec',
  'routine_create',
]);

const ALWAYS_ASK_CLASSES = new Set<ToolRiskClass>([
  'question',
  'signin',
  'buy',
  'delete',
  'publish',
  'permission',
  'propose_bot',
]);

const TAINT_FORCED_ASK_CLASSES = new Set<ToolRiskClass>([
  'memory',
  'routine_create',
  'send',
  'buy',
  'delete',
  'publish',
  'container_exec',
  'app_write',
  'permission',
]);

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Single enforcement point for Sanctum Desktop's autonomy matrix, taint restrictions,
 * and single-use call-bound approval verification (05-security-privacy.md §2 & §4).
 */
export class SecurityGate {
  private readonly consumedApprovalIds = new Set<string>();

  public evaluateCall(ctx: SecurityEvaluationContext): PermissionDecision {
    const argsSha256 = canonicalArgsSha256(ctx.args);
    const riskCategory = toRiskCategory(ctx.riskClass);
    const level = normalizeAutonomyLevel(ctx.autonomyLevel);

    // 0. Safe Rerun Guard: never auto-repeat an already-executed external side-effect action
    if (ctx.priorSideEffectExecuted && EXTERNAL_SIDE_EFFECT_RISK_CLASSES.has(ctx.riskClass)) {
      return {
        decision: 'ask',
        riskCategory,
        reason: `This action was already taken earlier in this chat ("${ctx.toolName}") — approve to run again?`,
        argsSha256,
      };
    }

    // 1. Hard Always-Ask Floor at EVERY level (cannot be bypassed by full_access or allowlist)
    if (ALWAYS_ASK_CLASSES.has(ctx.riskClass) || ctx.powerId === 'delete_files') {
      return {
        decision: 'ask',
        riskCategory: ctx.powerId === 'delete_files' ? 'delete' : riskCategory,
        reason: `Action "${ctx.toolName}" (${ctx.riskClass}) is in the Always-Ask floor.`,
        argsSha256,
      };
    }

    // 1b. First use of a newly connected app always asks once
    if (ctx.firstAppUsePending) {
      return {
        decision: 'ask',
        riskCategory: 'permission',
        reason: `First use of connected app for "${ctx.toolName}" requires one-time approval.`,
        argsSha256,
      };
    }

    // 1c. Chief of Staff delegation gate ("Ask before contacting other bots")
    if (ctx.riskClass === 'delegate_task') {
      if (ctx.askBeforeContactingBots || ctx.runTainted) {
        return {
          decision: 'ask',
          riskCategory: 'permission',
          reason: ctx.runTainted
            ? `Run is tainted by untrusted data; delegating via "${ctx.toolName}" requires approval.`
            : `Chief of Staff requires approval before contacting another bot ("${ctx.toolName}").`,
          argsSha256,
        };
      }
      return { decision: 'allow', argsSha256 };
    }

    // 2. Daily Send Policy (`never` | `ask_each_time` | `daily_limit`) for `send` risk class
    if (ctx.riskClass === 'send') {
      const sendPolicy: SendPolicy =
        ctx.sendPolicy ??
        (ctx.allowSendAsUser && level === 'full_access' ? 'daily_limit' : 'ask_each_time');
      if (sendPolicy === 'never') {
        return {
          decision: 'deny',
          reason: `Bot send policy is "never"; "${ctx.toolName}" is blocked.`,
          argsSha256,
        };
      }
      if (sendPolicy === 'daily_limit') {
        const limit = ctx.sendDailyLimit ?? 10;
        const usedToday = ctx.sendUsedToday ?? 0;
        if (!ctx.runTainted && usedToday < limit) {
          return { decision: 'allow', argsSha256 };
        }
        return {
          decision: 'ask',
          riskCategory: 'send',
          reason: ctx.runTainted
            ? `Run is tainted by untrusted data; "${ctx.toolName}" (send) requires approval.`
            : `Daily send limit reached (${usedToday}/${limit}); "${ctx.toolName}" requires approval.`,
          argsSha256,
        };
      }
      return {
        decision: 'ask',
        riskCategory: 'send',
        reason: `Sending ("${ctx.toolName}") requires approval under send policy "${sendPolicy}".`,
        argsSha256,
      };
    }

    // 3. `read_only` Deny for working-folder writes & sandbox commands (takes precedence over taint)
    if (
      level === 'read_only' &&
      (ctx.riskClass === 'bot_local_write' || ctx.riskClass === 'container_exec')
    ) {
      return {
        decision: 'deny',
        reason: `Bot is in "read_only" mode; "${ctx.toolName}" (${ctx.riskClass}) is not permitted.`,
        argsSha256,
      };
    }

    // 4. Persistent Run Taint Override (05-security-privacy.md §4)
    if (
      ctx.runTainted &&
      (TAINT_FORCED_ASK_CLASSES.has(ctx.riskClass) || ctx.riskClass === 'bot_local_write')
    ) {
      return {
        decision: 'ask',
        riskCategory,
        reason: `Run is tainted by untrusted data; "${ctx.toolName}" (${ctx.riskClass}) requires approval.`,
        argsSha256,
      };
    }

    // 5. Read / search: Allowed at all 4 levels
    if (ctx.riskClass === 'read') {
      return { decision: 'allow', argsSha256 };
    }

    // 6. Sandbox command execution (`container_exec`)
    if (ctx.riskClass === 'container_exec') {
      if (level === 'full_access') {
        return { decision: 'allow', argsSha256 };
      }
      if ((level === 'ask_first' || level === 'auto_edits') && ctx.commandAllowlisted) {
        return { decision: 'allow', argsSha256 };
      }
      return {
        decision: 'ask',
        riskCategory,
        reason: `Sandbox command "${ctx.toolName}" requires approval under "${level}".`,
        argsSha256,
      };
    }

    // 7. Working-folder writes & memory saves
    if (ctx.riskClass === 'bot_local_write' || ctx.riskClass === 'memory') {
      if (level === 'auto_edits' || level === 'full_access') {
        return { decision: 'allow', argsSha256 };
      }
      return {
        decision: 'ask',
        riskCategory,
        reason: `Action "${ctx.toolName}" requires approval under "${level}".`,
        argsSha256,
      };
    }

    // 8. Non-destructive app write / routine creation
    if (ctx.riskClass === 'app_write' || ctx.riskClass === 'routine_create') {
      if (level === 'full_access') {
        return { decision: 'allow', argsSha256 };
      }
      return {
        decision: 'ask',
        riskCategory,
        reason: `Action "${ctx.toolName}" requires approval under "${level}".`,
        argsSha256,
      };
    }

    return { decision: 'allow', argsSha256 };
  }

  /**
   * Cryptographically verify a single-use call-bound approval `(approvalId, runId, callId, argsSha256)`.
   * Replay or argument mutation fails closed.
   */
  public verifyAndConsumeApproval(
    approval: Approval,
    binding: ApprovalBindingCheck,
  ): ApprovalVerificationResult {
    if (this.consumedApprovalIds.has(approval.id)) {
      return {
        ok: false,
        code: 'invalid_approval_binding',
        reason: `Approval ${approval.id} has already been consumed (replay rejected).`,
      };
    }

    if (approval.status !== 'approved' && approval.status !== 'edited_approved') {
      return {
        ok: false,
        code: 'invalid_approval_binding',
        reason: `Approval ${approval.id} is not approved (status=${approval.status}).`,
      };
    }

    if (approval.expiresAt) {
      const nowMs = (binding.now ?? new Date()).getTime();
      const expMs = Date.parse(approval.expiresAt);
      if (Number.isFinite(expMs) && nowMs > expMs) {
        return {
          ok: false,
          code: 'approval_expired',
          reason: `Approval ${approval.id} expired at ${approval.expiresAt}.`,
        };
      }
    }

    if (approval.runId !== binding.runId) {
      return {
        ok: false,
        code: 'invalid_approval_binding',
        reason: `Approval runId mismatch (expected ${approval.runId}, got ${binding.runId}).`,
      };
    }

    if (approval.callId !== binding.callId) {
      return {
        ok: false,
        code: 'invalid_approval_binding',
        reason: `Approval callId mismatch (expected ${approval.callId}, got ${binding.callId}).`,
      };
    }

    const actualSha = canonicalArgsSha256(binding.args);
    if (!timingSafeHexEqual(approval.argsSha256, actualSha)) {
      return {
        ok: false,
        code: 'invalid_approval_binding',
        reason: `Approval argsSha256 mismatch (arguments mutated after approval).`,
      };
    }

    this.consumedApprovalIds.add(approval.id);
    return { ok: true };
  }
}
