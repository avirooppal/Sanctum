import { z } from 'zod';
import { IsoTimestampSchema } from './domain.js';

/**
 * Shared ownership, inventory and uninstall contracts.
 *
 * These types are intentionally runtime-agnostic (no Node built-ins) so both the
 * renderer (read-only display) and the backend (ledger/scanner/engine) can use
 * the same shapes. Deletion authority always lives in the backend engine.
 */

export const OwnershipClassSchema = z.enum(['sanctum', 'preexisting', 'user', 'windows']);
export type OwnershipClass = z.infer<typeof OwnershipClassSchema>;

/**
 * Single data root: everything Sanctum owns at runtime (database, vault,
 * audit log, install ledger, Electron profile, uninstall results) lives under
 * `%APPDATA%\.sanctum\`. Deleting that one folder removes all app data.
 * `SanctumDesktop` was the pre-consolidation name; it is migrated on first
 * run and scanned as legacy data (B13) afterwards. `%APPDATA%\Sanctum\` is
 * the older .NET product's folder and stays a never-delete migration source.
 */
export const SANCTUM_DATA_DIR_NAME = '.sanctum';
export const SANCTUM_LEGACY_DATA_DIR_NAME = 'SanctumDesktop';
export const SANCTUM_ELECTRON_PROFILE_DIR_NAME = 'profile';

export const OwnershipActionSchema = z.enum(['create', 'adopt', 'delete', 'keep', 'conflict']);
export type OwnershipAction = z.infer<typeof OwnershipActionSchema>;

export const ArtifactKindSchema = z.enum([
  'install_dir',
  'shortcut',
  'registry_key',
  'registry_value',
  'startup',
  'scheduled_task',
  'wake_timer',
  'file',
  'directory',
  'cache',
  'log',
  'crash_dump',
  'temp',
  'process',
  'listener',
  'named_pipe',
  'container',
  'image',
  'volume',
  'network',
  'wsl_distro',
  'model',
  'component',
  'working_folder',
  'backup_export',
  'credential',
  'protocol',
  'notification',
  'firewall_rule',
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ContainerEngineSchema = z.enum(['docker', 'podman']);
export type ContainerEngine = z.infer<typeof ContainerEngineSchema>;

export const RegistryDescriptorSchema = z
  .object({
    hive: z.enum(['HKCU', 'HKLM']),
    key: z.string().min(1),
    name: z.string().min(1).optional(),
    view: z.enum(['64', '32']).optional(),
  })
  .strict();
export type RegistryDescriptor = z.infer<typeof RegistryDescriptorSchema>;

export const ContainerDescriptorSchema = z
  .object({
    engine: ContainerEngineSchema,
    id: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    image: z.string().min(1).optional(),
    labels: z.record(z.string()).optional(),
    volume: z.string().min(1).optional(),
    network: z.string().min(1).optional(),
  })
  .strict();
export type ContainerDescriptor = z.infer<typeof ContainerDescriptorSchema>;

/**
 * One append-only ledger record. Extra keys are rejected (`strict`) so a forged
 * or accidental secret/content field is surfaced as a conflict, never trusted.
 */
export const OwnershipEventSchema = z
  .object({
    v: z.literal(1),
    id: z.string().min(1),
    at: IsoTimestampSchema,
    installId: z.string().min(1),
    action: OwnershipActionSchema,
    kind: ArtifactKindSchema,
    owner: OwnershipClassSchema,
    path: z.string().min(1).nullable().optional(),
    registry: RegistryDescriptorSchema.nullable().optional(),
    container: ContainerDescriptorSchema.nullable().optional(),
    bytes: z.number().int().nonnegative().nullable().optional(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/, 'sha256 must be 64 lowercase hex characters')
      .nullable()
      .optional(),
    details: z.record(z.unknown()).nullable().optional(),
    verified: z.boolean(),
  })
  .strict();
export type OwnershipEvent = z.infer<typeof OwnershipEventSchema>;

export type OwnershipEventDraft = Omit<OwnershipEvent, 'v' | 'id' | 'at'> & {
  readonly id?: string;
  readonly at?: string;
};

/** Minimal interface the container/companion adapters depend on. */
export interface OwnershipRecorder {
  readonly installId: string;
  recordOwnership(event: OwnershipEventDraft): void;
}

export const OwnershipConflictSchema = z
  .object({
    artifactId: z.string().min(1),
    identity: z.string().min(1),
    message: z.string().min(1),
    severity: z.enum(['info', 'warning', 'blocking']),
  })
  .strict();
export type OwnershipConflict = z.infer<typeof OwnershipConflictSchema>;

export const InstallManifestSchema = z
  .object({
    v: z.literal(1),
    installId: z.string().min(1),
    appId: z.string().min(1),
    version: z.string().min(1),
    installedAt: IsoTimestampSchema,
    installDir: z.string().min(1),
    exePath: z.string().min(1),
    uninstallerPath: z.string().min(1).optional(),
    shortcuts: z.array(z.string().min(1)).optional(),
    registry: z.array(RegistryDescriptorSchema).optional(),
    startup: RegistryDescriptorSchema.optional(),
    dataDir: z.string().min(1).optional(),
  })
  .strict();
export type InstallManifest = z.infer<typeof InstallManifestSchema>;

export const UninstallItemSourceSchema = z.enum(['manifest', 'ledger', 'scan', 'catalog']);
export type UninstallItemSource = z.infer<typeof UninstallItemSourceSchema>;

export const UninstallItemSchema = z
  .object({
    artifactId: z.string().min(1),
    kind: ArtifactKindSchema,
    label: z.string().min(1),
    owner: OwnershipClassSchema,
    path: z.string().nullable(),
    registry: RegistryDescriptorSchema.nullable(),
    container: ContainerDescriptorSchema.nullable(),
    bytes: z.number().int().nonnegative().nullable(),
    present: z.boolean(),
    removable: z.boolean(),
    keepWithKeepData: z.boolean(),
    sources: z.array(UninstallItemSourceSchema),
    evidence: z.string().nullable(),
    reason: z.string().nullable(),
    conflict: z.string().nullable(),
  })
  .strict();
export type UninstallItem = z.infer<typeof UninstallItemSchema>;

export const UninstallTotalsSchema = z
  .object({
    removableBytes: z.number().int().nonnegative(),
    keptBytes: z.number().int().nonnegative(),
    byOwner: z.record(z.number().int().nonnegative()),
  })
  .strict();
export type UninstallTotals = z.infer<typeof UninstallTotalsSchema>;

export const UninstallInventorySchema = z
  .object({
    v: z.literal(1),
    scannedAt: IsoTimestampSchema,
    platform: z.string().min(1),
    installId: z.string().min(1).nullable(),
    items: z.array(UninstallItemSchema),
    conflicts: z.array(OwnershipConflictSchema),
    totals: UninstallTotalsSchema,
    warnings: z.array(z.string()),
  })
  .strict();
export type UninstallInventory = z.infer<typeof UninstallInventorySchema>;

export const UninstallModeSchema = z.enum(['delete_all', 'keep_data', 'data_only']);
export type UninstallMode = z.infer<typeof UninstallModeSchema>;

export const UninstallGroupIdSchema = z.enum([
  'app',
  'data',
  'containers',
  'models',
  'components',
  'caches',
  'system',
]);
export type UninstallGroupId = z.infer<typeof UninstallGroupIdSchema>;

export const UninstallGroupSchema = z
  .object({
    id: UninstallGroupIdSchema,
    label: z.string().min(1),
    description: z.string().min(1),
    checkedByDefault: z.boolean(),
    bytes: z.number().int().nonnegative(),
    itemKeys: z.array(z.string().min(1)),
    disabledReason: z.string().nullable(),
  })
  .strict();
export type UninstallGroup = z.infer<typeof UninstallGroupSchema>;

export const UninstallKeptItemSchema = z
  .object({
    artifactId: z.string().min(1),
    label: z.string().min(1),
    owner: OwnershipClassSchema,
    path: z.string().nullable(),
    bytes: z.number().int().nonnegative().nullable(),
    reason: z.string().min(1),
  })
  .strict();
export type UninstallKeptItem = z.infer<typeof UninstallKeptItemSchema>;

export const UninstallPreviewSchema = z
  .object({
    v: z.literal(1),
    generatedAt: IsoTimestampSchema,
    mode: UninstallModeSchema,
    groups: z.array(UninstallGroupSchema),
    kept: z.array(UninstallKeptItemSchema),
    conflicts: z.array(OwnershipConflictSchema),
    warnings: z.array(z.string()),
    secureWipeNotice: z.string().min(1),
  })
  .strict();
export type UninstallPreview = z.infer<typeof UninstallPreviewSchema>;

// ---------------------------------------------------------------------------
// T-31: Uninstall engine plan & result contracts
// ---------------------------------------------------------------------------

/** Actions the engine knows how to execute against an inventory item. */
export const UninstallStepActionSchema = z.enum([
  'kill_process',
  'remove_path',
  'remove_registry',
  'remove_container',
  'remove_image',
  'remove_volume',
  'remove_model',
  'remove_firewall_rule',
]);
export type UninstallStepAction = z.infer<typeof UninstallStepActionSchema>;

/**
 * One executable unit of the uninstall plan. Steps are ordered: shutdown steps
 * (processes/containers) run before file removal so locked files are released.
 */
export const UninstallPlanStepSchema = z
  .object({
    stepId: z.string().min(1),
    action: UninstallStepActionSchema,
    artifactId: z.string().min(1),
    kind: ArtifactKindSchema,
    label: z.string().min(1),
    path: z.string().nullable(),
    registry: RegistryDescriptorSchema.nullable(),
    container: ContainerDescriptorSchema.nullable(),
    pid: z.number().int().positive().nullable().optional(),
    requiresElevation: z.boolean(),
    evidence: z.string().nullable(),
  })
  .strict();
export type UninstallPlanStep = z.infer<typeof UninstallPlanStepSchema>;

/**
 * The resolved execution plan: `buildPlan(selection, mode)` merges the preview
 * selection with path-safety and ownership guards. Items refused at plan time
 * land in `kept` with a reason (an intentional refusal, not a failure).
 */
export const UninstallPlanSchema = z
  .object({
    v: z.literal(1),
    generatedAt: IsoTimestampSchema,
    mode: UninstallModeSchema,
    steps: z.array(UninstallPlanStepSchema),
    kept: z.array(UninstallKeptItemSchema),
    warnings: z.array(z.string()),
  })
  .strict();
export type UninstallPlan = z.infer<typeof UninstallPlanSchema>;

export const UninstallOutcomeSchema = z.enum(['removed', 'kept', 'failed']);
export type UninstallOutcome = z.infer<typeof UninstallOutcomeSchema>;

/** Per-item outcome written into `uninstall-result-<ts>.json`. */
export const UninstallResultEntrySchema = z
  .object({
    stepId: z.string().nullable(),
    artifactId: z.string().min(1),
    label: z.string().min(1),
    path: z.string().nullable(),
    outcome: UninstallOutcomeSchema,
    reason: z.string().min(1),
    /** True when a locked file was deferred to the RunOnce resume job. */
    deferred: z.boolean().optional(),
  })
  .strict();
export type UninstallResultEntry = z.infer<typeof UninstallResultEntrySchema>;

export const UninstallResultSchema = z
  .object({
    v: z.literal(1),
    completedAt: IsoTimestampSchema,
    mode: UninstallModeSchema,
    status: z.enum(['success', 'partial', 'failed']),
    removed: z.array(UninstallResultEntrySchema),
    kept: z.array(UninstallResultEntrySchema),
    couldNotRemove: z.array(UninstallResultEntrySchema),
    /** A locked-file resume job (RunOnce + pending-cleanup file) was scheduled. */
    pendingCleanup: z.boolean(),
    pendingCleanupJobId: z.string().nullable().optional(),
    warnings: z.array(z.string()),
  })
  .strict();
export type UninstallResult = z.infer<typeof UninstallResultSchema>;

/** CLI exit codes (spec/08 §8.4). */
export const UNINSTALL_EXIT_SUCCESS = 0;
export const UNINSTALL_EXIT_PARTIAL = 2;
export const UNINSTALL_EXIT_CANCELLED = 3;
export const UNINSTALL_EXIT_FATAL = 4;

export const SECURE_WIPE_NOTICE =
  'Deleting files removes them from this PC in the normal way. It is not a secure wipe; copies may remain in Windows restore points, backups, or elsewhere.';

/**
 * Container labels written on every resource Sanctum creates. Presence of these
 * labels is ownership proof; absence forces the legacy exact-name/image path.
 */
export const SANCTUM_LABEL_MANAGED = 'io.sanctum.managed';
export const SANCTUM_LABEL_INSTALL_ID = 'io.sanctum.install-id';
export const SANCTUM_LABEL_COMPONENT = 'io.sanctum.component';
export const SANCTUM_INSTALL_ID_ENV = 'SANCTUM_INSTALL_ID';
export const UNREGISTERED_INSTALL_ID = 'unregistered';

export type SanctumComponent = 'bot' | 'searxng' | 'firecrawl' | 'bot_image' | string;

export function sanctumContainerLabels(
  installId: string,
  component: SanctumComponent,
): Record<string, string> {
  return {
    [SANCTUM_LABEL_MANAGED]: 'true',
    [SANCTUM_LABEL_INSTALL_ID]: installId,
    [SANCTUM_LABEL_COMPONENT]: component,
  };
}

/** Build `--label k=v` argument pairs understood by both Docker and Podman. */
export function sanctumContainerLabelArgs(
  installId: string,
  component: SanctumComponent,
): string[] {
  const labels = sanctumContainerLabels(installId, component);
  const args: string[] = [];
  for (const [key, value] of Object.entries(labels)) {
    args.push('--label', `${key}=${value}`);
  }
  return args;
}

/** Install id available to child processes that create containers. */
export function resolveProcessInstallId(fallback = UNREGISTERED_INSTALL_ID): string {
  if (typeof process !== 'undefined' && process.env) {
    const value = process.env[SANCTUM_INSTALL_ID_ENV];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return fallback;
}
