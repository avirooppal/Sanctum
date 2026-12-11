export const UNINSTALL_MODULE = 'uninstall' as const;

export {
  checkPathSafety,
  assertSafeDeletePath,
  isPathWithin,
  isAbsolutePath,
  isUncOrDevicePath,
  isReparsePointSync,
  directorySizeBytes,
  pathSizeBytes,
  sanctumDataRoot,
  sanctumLegacyDataRoot,
  migrateLegacyDataDir,
  type LegacyMigrationResult,
  type PathSafetyOptions,
  type PathSafetyResult,
} from './paths.js';

export {
  InstallLedger,
  initInstallLedger,
  getInstallLedger,
  resetInstallLedgerForTests,
  resolveInstallId,
  ensureOwnershipMarker,
  readOwnershipMarker,
  readInstallManifest,
  ownershipIdentity,
  isSecretLikeKey,
  INSTALL_LEDGER_FILENAME,
  INSTALL_ID_FILENAME,
  OWNERSHIP_MARKER_FILENAME,
  DEFAULT_MAX_LEDGER_LINES,
  type InstallLedgerOptions,
  type LedgerReadResult,
  type OwnershipMarker,
} from './ledger.js';

export {
  InventoryScanner,
  createDefaultInventoryEnvironment,
  isKnownSanctumRegistryKey,
  itemIdentity,
  regQueryArgs,
  type InventoryEnvironment,
  type InventoryExecResult,
  type InventoryFileStat,
  type InventoryScanOptions,
  type CreateInventoryEnvironmentOptions,
} from './inventory.js';

export {
  buildUninstallPreview,
  groupForItem,
  groupLabel,
  UNINSTALL_GROUP_ORDER,
} from './preview.js';

export {
  reconcileOwnership,
  type ReconcileOwnershipOptions,
  type ReconcileOwnershipResult,
} from './reconcile.js';

export {
  EngineFatalError,
  buildPlan,
  applyPlan,
  resumePendingCleanupJob,
  schedulePendingCleanupJob,
  defaultSelectedGroups,
  sanctumAllowedRoots,
  exitCodeForResult,
  defaultResultPath,
  pendingCleanupDir,
  pendingCleanupJobPath,
  runOnceValueName,
  createDefaultEngineEnvironment,
  type EngineEnvironment,
  type CreateEngineEnvironmentOptions,
  type RemovePathOutcome,
  type BuildPlanOptions,
  type ApplyPlanOptions,
  type ResumeCleanupOptions,
  type PendingCleanupJobFile,
  type ScheduledCleanup,
} from './engine.js';
