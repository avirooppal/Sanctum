export const SECURITY_MODULE = 'security' as const;

export {
  wrapUntrustedContent,
  neutralizeDelimiterBreakout,
  type UntrustedContentKind,
} from './taint.js';

export {
  SecurityGate,
  canonicalizeJson,
  canonicalArgsSha256,
  type ToolRiskClass,
  type SecurityEvaluationContext,
  type PermissionDecision,
  type ApprovalBindingCheck,
  type ApprovalVerificationResult,
} from './security-gate.js';

export {
  AuditLog,
  verifyAuditChain,
  GENESIS_HMAC,
  type AuditEntry,
  type AuditHead,
  type AuditLogOptions,
  type VerifyAuditChainResult,
} from './audit-log.js';
