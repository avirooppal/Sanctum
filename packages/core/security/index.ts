export const SECURITY_MODULE = 'security' as const;

export {
  BROWSER_PROMPT_INJECTION_SYSTEM_RULE,
  isPrivateOrReservedIp,
  requiresExplicitBrowserActionApproval,
  validateBrowserNavigationUrl,
  validateConnectTarget,
  validateEgressUrl,
  wrapUntrustedWebContent,
  type BrowserActionDescriptor,
  type BrowserPolicyConfig,
  type DomainPermission,
  type UrlValidationCode,
  type UrlValidationResult,
} from './browser-policy.js';

export {
  EgressLedger,
  sanitizeDomainForLedger,
  sanitizeReasonForLedger,
  type EgressAction,
  type EgressLedgerEntry,
  type EgressLedgerOptions,
} from './egress-ledger.js';

export {
  EgressProxy,
  type EgressProxyAddress,
  type EgressProxyOptions,
  type UpstreamDialer,
} from './egress-proxy.js';

export {
  wrapUntrustedContent,
  neutralizeDelimiterBreakout,
  type UntrustedContentKind,
} from './taint.js';

export {
  SecurityGate,
  EXTERNAL_SIDE_EFFECT_RISK_CLASSES,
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

export {
  UpdateVerifier,
  UpdateVerificationError,
  UpdateManifestSchema,
  parseStrictSemVer,
  compareSemVer,
  canonicalizeUpdateManifest,
  signUpdateManifest,
  type ParsedSemVer,
  type UpdateManifest,
  type UnsignedUpdateManifest,
  type UpdateVerificationErrorCode,
  type UpdateVerificationResult,
  type InstallerInput,
  type UpdateVerifierOptions,
} from './update-verifier.js';

export {
  WindowsDpapiCipher,
  TestDpapiCipher,
  type IDpapiCipher,
  type SafeStorageBridge,
  type WindowsDpapiCipherOptions,
  type TestDpapiCipherOptions,
} from './dpapi.js';

export {
  SecretsVault,
  SecretVaultError,
  OpCliOnePasswordAdapter,
  normalizePinnedOrigin,
  extractExactOrigin,
  originsMatchExact,
  type BotSecretHandle,
  type CreateSecretInput,
  type ResolvedSecret,
  type IOnePasswordAdapter,
  type OpCliOnePasswordAdapterOptions,
  type SecretsVaultOptions,
} from './secrets-vault.js';

export {
  SecretScrubber,
  REDACTED_SECRET_PLACEHOLDER,
  buildSecretVariants,
  type SecretScrubberOptions,
} from './secret-scrubber.js';

export {
  BlindSecretInjector,
  scrubActionResult,
  type BlindFillResult,
  type BlindSecretInjectorOptions,
} from './blind-fill.js';

export {
  PairingManager,
  normalizePairingCode,
  formatPairingCode,
  type PairingManagerOptions,
  type ExchangeCodeResult,
} from './pairing.js';

export {
  AppLockService,
  AppLockError,
  type AppLockServiceOptions,
} from './app-lock.js';
