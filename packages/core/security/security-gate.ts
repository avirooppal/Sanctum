import crypto from 'node:crypto';
import type {
  Approval,
  AutonomyLevel,
  RiskCategory,
  SuperpowerId,
  SuperpowerMode,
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
  | 'routine_create';

export interface SecurityEvaluationContext {
  readonly autonomyLevel: AutonomyLevel;
  readonly allowSendAsUser: boolean;
  readonly runTainted: boolean;
  readonly riskClass: ToolRiskClass;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly priorSideEffectExecuted?: boolean;
  readonly powerId?: SuperpowerId;
  readonly superpowerMode?: SuperpowerMode;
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

    // -1. Superpowers gate (when tool is governed by a Superpower)
    if (ctx.powerId !== undefined) {
      if (!ctx.superpowerMode || ctx.superpowerMode === 'off') {
        return {
          decision: 'deny',
          reason: `Superpower "${ctx.powerId}" is Off for this bot; "${ctx.toolName}" is blocked.`,
          argsSha256,
        };
      }
    }

    // 0. Safe Rerun Guard: never auto-repeat an already-executed external side-effect action
    if (ctx.priorSideEffectExecuted && EXTERNAL_SIDE_EFFECT_RISK_CLASSES.has(ctx.riskClass)) {
      return {
        decision: 'ask',
        riskCategory,
        reason: `This action was already taken earlier in this chat ("${ctx.toolName}") — approve to run again?`,
        argsSha256,
      };
    }

    // 1. Hard Always-Ask Floor (cannot be bypassed by any autonomy level or superpower Allow)
    if (ALWAYS_ASK_CLASSES.has(ctx.riskClass) || ctx.powerId === 'delete_files') {
      return {
        decision: 'ask',
        riskCategory: ctx.powerId === 'delete_files' ? 'delete' : riskCategory,
        reason: `Action "${ctx.toolName}" (${ctx.riskClass}) is in the Always-Ask floor.`,
        argsSha256,
      };
    }

    // 2. Persistent Run Taint Override (05-security-privacy.md §4)
    if (
      ctx.runTainted &&
      (TAINT_FORCED_ASK_CLASSES.has(ctx.riskClass) ||
        (ctx.powerId !== undefined && ctx.riskClass === 'bot_local_write'))
    ) {
      return {
        decision: 'ask',
        riskCategory,
        reason: `Run is tainted by untrusted data; "${ctx.toolName}" (${ctx.riskClass}) requires approval.`,
        argsSha256,
      };
    }

    // 3. Superpower 'send' ceiling & 'ask' mode
    if (ctx.powerId !== undefined) {
      if (ctx.riskClass === 'send') {
        return {
          decision: 'ask',
          riskCategory: 'send',
          reason: `External send action "${ctx.toolName}" always requires approval.`,
          argsSha256,
        };
      }
      if (ctx.superpowerMode === 'ask') {
        return {
          decision: 'ask',
          riskCategory,
          reason: `Superpower "${ctx.powerId}" is set to Ask first for "${ctx.toolName}".`,
          argsSha256,
        };
      }
      // superpowerMode === 'allow' and all hard floors / taint checks passed
      return { decision: 'allow', argsSha256 };
    }

    // 4. Separate "Send in my name" toggle (legacy tools without powerId)
    if (ctx.riskClass === 'send') {
      if (ctx.autonomyLevel === 'full_access' && ctx.allowSendAsUser) {
        return { decision: 'allow', argsSha256 };
      }
      return {
        decision: 'ask',
        riskCategory: 'send',
        reason: `Sending as user ("${ctx.toolName}") requires approval.`,
        argsSha256,
      };
    }

    // 4. Container shell / non-destructive app write / routine creation
    if (
      ctx.riskClass === 'container_exec' ||
      ctx.riskClass === 'app_write' ||
      ctx.riskClass === 'routine_create'
    ) {
      if (ctx.autonomyLevel === 'full_access') {
        return { decision: 'allow', argsSha256 };
      }
      return {
        decision: 'ask',
        riskCategory,
        reason: `Action "${ctx.toolName}" requires approval under autonomy "${ctx.autonomyLevel}".`,
        argsSha256,
      };
    }

    // 5. Bot-local write & memory save
    if (ctx.riskClass === 'bot_local_write' || ctx.riskClass === 'memory') {
      if (ctx.autonomyLevel === 'auto_safe' || ctx.autonomyLevel === 'full_access') {
        return { decision: 'allow', argsSha256 };
      }
      return {
        decision: 'ask',
        riskCategory,
        reason: `Action "${ctx.toolName}" requires approval under autonomy "${ctx.autonomyLevel}".`,
        argsSha256,
      };
    }

    // 6. Read / search
    if (ctx.autonomyLevel === 'ask_first') {
      return {
        decision: 'ask',
        riskCategory: 'run',
        reason: `Bot is in "ask_first" mode; "${ctx.toolName}" requires approval.`,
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
