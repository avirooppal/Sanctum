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
