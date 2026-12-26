import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  SANCTUM_DATA_DIR_NAME,
  SANCTUM_LEGACY_DATA_DIR_NAME,
  UNINSTALL_EXIT_PARTIAL,
  UNINSTALL_EXIT_SUCCESS,
  type OwnershipEvent,
  type UninstallGroupId,
  type UninstallInventory,
  type UninstallItem,
  type UninstallKeptItem,
  type UninstallMode,
  type UninstallPlan,
  type UninstallPlanStep,
  type UninstallResult,
  type UninstallResultEntry,
  type UninstallStepAction,
} from '@sanctum/contracts';
import {
  createDefaultInventoryEnvironment,
  isKnownSanctumRegistryKey,
  itemIdentity,
  type InventoryEnvironment,
} from './inventory.js';
import { groupForItem } from './preview.js';
import { checkPathSafety, isPathWithin, isReparsePointSync } from './paths.js';

/**
 * T-31 uninstall execution engine.
 *
 * `buildPlan` merges an inventory scan with the user's group selection and the
 * mode, applying ownership and path-safety guards. Items refused at plan time
 * land in `plan.kept` with a reason (an intentional refusal, never a failure).
 *
 * `applyPlan` executes the plan in a safe order: graceful process shutdown ->
 * exact container/volume/image/model removal -> registry/firewall -> file
 * deletion with retry/backoff. Locked files are deferred to a per-user
 * RunOnce resume job; the engine never reports success while anything it could
 * not remove remains.
 *
 * Hard rules baked into every code path:
 *  - Containers/images/volumes/networks are removed by exact name only. The
 *    engine never issues `prune`, `system prune`, or any bulk cleanup.
 *  - Models are removed only when the install ledger proves Sanctum pulled
 *    them (the scanner/ledger gate this; the engine re-checks ownership).
 *  - Processes are killed only when the scanner proved Sanctum ownership by
 *    image path or command line — never by generic process name.
 *  - Every delete goes through `checkPathSafety` + reparse-point guards.
 */

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

export interface RemovePathOutcome {
  readonly ok: boolean;
  readonly error?: string;
  /** True when only the running uninstaller binary remained (shell handles it). */
  readonly skippedSelf?: boolean;
}

export interface EngineEnvironment extends InventoryEnvironment {
  /** True when the NSIS install shell removes the app directory after us. */
  readonly installShellManaged: boolean;
  isElevated(): boolean;
  removePath(targetPath: string): Promise<RemovePathOutcome>;
  writeFileUtf8(targetPath: string, content: string): void;
  sleep(ms: number): Promise<void>;
  now(): Date;
  /** Descriptions of Sanctum processes/pipes still alive after shutdown. */
  verifyShutdown(): Promise<string[]>;
}

export interface CreateEngineEnvironmentOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly appData?: string;
  readonly localAppData?: string;
  readonly programData?: string;
  readonly tempDir?: string;
  readonly installDir?: string;
  readonly dataDir?: string;
  readonly exec?: InventoryEnvironment['exec'];
  readonly installShellManaged?: boolean;
  readonly isElevated?: () => boolean;
  readonly removePath?: EngineEnvironment['removePath'];
  readonly writeFileUtf8?: (targetPath: string, content: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => Date;
  readonly verifyShutdown?: EngineEnvironment['verifyShutdown'];
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function createDefaultEngineEnvironment(
  options: CreateEngineEnvironmentOptions = {},
): EngineEnvironment {
  const base = createDefaultInventoryEnvironment(options);
  return {
    ...base,
    installShellManaged: options.installShellManaged ?? false,
    isElevated: options.isElevated ?? defaultIsElevated,
    removePath: options.removePath ?? defaultRemovePath,
    writeFileUtf8:
      options.writeFileUtf8 ??
      ((targetPath, content) => {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, content, 'utf8');
      }),
    sleep: options.sleep ?? defaultSleep,
    now: options.now ?? (() => new Date()),
    verifyShutdown: options.verifyShutdown ?? defaultVerifyShutdown(base),
  };
}

function defaultIsElevated(): boolean {
  // `net session` succeeds only for elevated users on Windows.
  if (process.platform !== 'win32') return process.getuid?.() === 0;
  try {
    execFileSync('net.exe', ['session'], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete with retry/backoff (fs.rm maxRetries), falling back to a manual walk
 * that skips the running executable so an uninstaller run from inside the
 * install directory can still clear everything around itself.
 */
async function defaultRemovePath(targetPath: string): Promise<RemovePathOutcome> {
  try {
    if (!fs.existsSync(targetPath)) return { ok: true };
    if (isReparsePointSync(targetPath)) {
      return { ok: false, error: 'Refused: path is a reparse point or symlink.' };
    }
    fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    return { ok: true };
  } catch {
    const selfExe = process.execPath;
    const walk = removeTreeSkippingSelf(targetPath, selfExe);
    if (walk.onlySelfRemained) return { ok: true, skippedSelf: true };
    return { ok: false, error: walk.error ?? 'Deletion failed after retries.' };
  }
}

interface TreeWalkResult {
  readonly onlySelfRemained: boolean;
  readonly error?: string;
}

function removeTreeSkippingSelf(targetPath: string, selfExe: string): TreeWalkResult {
  let selfSkipped = false;
  let firstError: string | undefined;
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = fs.readdirSync(current);
    } catch (err) {
      firstError ??= errorMessage(err);
      return;
    }
    for (const entry of entries) {
      const child = path.join(current, entry);
      try {
        const stat = fs.lstatSync(child);
        if (stat.isDirectory()) {
          walk(child);
          // Directory may still hold the skipped self exe; try and move on.
          try {
            fs.rmdirSync(child);
          } catch {
            selfSkipped = true;
          }
        } else if (normalizeForSelfCompare(child) === normalizeForSelfCompare(selfExe)) {
          selfSkipped = true;
        } else {
          fs.rmSync(child, { force: true, maxRetries: 3, retryDelay: 200 });
        }
      } catch (err) {
        firstError ??= errorMessage(err);
      }
    }
  };
  walk(targetPath);
  try {
    fs.rmSync(targetPath, { force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // The target itself may only be blocked by the skipped self exe.
  }
  let targetGone = true;
  try {
    fs.lstatSync(targetPath);
    targetGone = false;
  } catch {
    targetGone = true;
  }
  if (targetGone) return { onlySelfRemained: false };
  if (selfSkipped && !firstError) return { onlySelfRemained: true };
  if (selfSkipped) return { onlySelfRemained: true };
  return { onlySelfRemained: false, error: firstError };
}

function normalizeForSelfCompare(input: string): string {
  return process.platform === 'win32' ? input.replace(/\//g, '\\').toLowerCase() : input;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Default post-shutdown verification: leftover Sanctum processes and pipes. */
function defaultVerifyShutdown(env: InventoryEnvironment): EngineEnvironment['verifyShutdown'] {
  return async () => {
    if (env.platform !== 'win32') return [];
    const leftovers: string[] = [];
    const installDir = (env.installDir ?? '').replace(/'/g, '');
    const script = [
      `$ErrorActionPreference='SilentlyContinue';`,
      `$out=@();`,
      `Get-CimInstance Win32_Process | Where-Object {`,
      `  ($_.ExecutablePath -and $_.ExecutablePath -like '*${installDir}*') -or`,
      `  ($_.CommandLine -and $_.CommandLine -like '*apps\\daemon\\dist\\cli.js*')`,
      `} | ForEach-Object { $out += "process:$($_.ProcessId):$($_.ExecutablePath)" };`,
      `Get-ChildItem '\\\\.\\pipe\\' | Where-Object { $_.Name -match 'sanctum' } | ForEach-Object { $out += "pipe:$($_.Name)" };`,
      `if ($out.Count -gt 0) { $out -join [char]10 }`,
    ].join(' ');
    const result = await env.exec('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ]);
    for (const line of result.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) leftovers.push(trimmed);
    }
    return leftovers;
  };
}
// ---------------------------------------------------------------------------
// Plan building
// ---------------------------------------------------------------------------

const ALL_GROUPS: readonly UninstallGroupId[] = [
  'app',
  'data',
  'containers',
  'models',
  'components',
  'caches',
  'system',
];

/** Groups selected by default for each mode (mirrors preview `groupChecked`). */
export function defaultSelectedGroups(mode: UninstallMode): UninstallGroupId[] {
  if (mode === 'delete_all') return [...ALL_GROUPS];
  if (mode === 'keep_data') return ALL_GROUPS.filter((group) => group !== 'data');
  // data_only: Settings > Advanced data wipe; app stays installed.
  return ['data', 'containers', 'caches'];
}

/** Exact-name patterns; anything else is refused rather than escaped. */
const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,255}$/;
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;

/** Execution order: shutdown first, files last (locked files release first). */
const ACTION_ORDER: Record<UninstallStepAction, number> = {
  kill_process: 0,
  remove_container: 1,
  remove_volume: 2,
  remove_image: 3,
  remove_model: 4,
  remove_firewall_rule: 5,
  remove_registry: 6,
  remove_path: 7,
};

function parsePid(evidence: string | null): number | null {
  const match = /PID\s+(\d+)/i.exec(evidence ?? '');
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Sanctum-owned roots the engine is allowed to delete under. */
export function sanctumAllowedRoots(env: InventoryEnvironment): string[] {
  const roots: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (candidate && candidate.trim()) roots.push(candidate.trim());
  };
  push(env.installDir);
  push(env.dataDir);
  // Single data root and its pre-consolidation names (B1/B13 + spec/05 local).
  push(path.join(env.appData, SANCTUM_DATA_DIR_NAME));
  push(path.join(env.appData, SANCTUM_LEGACY_DATA_DIR_NAME));
  push(path.join(env.localAppData, SANCTUM_DATA_DIR_NAME));
  push(path.join(env.localAppData, SANCTUM_LEGACY_DATA_DIR_NAME));
  push(path.join(env.appData, 'Sanctum'));
  // Electron profiles Sanctum has actually used (B2/B3/B4/B5). The generic
  // dev profile name is deliberately absent here; a ledger-proven userData
  // path is added per-plan in buildPlan instead.
  push(path.join(env.appData, 'Sanctum Desktop'));
  push(path.join(env.localAppData, 'Sanctum Desktop'));
  push(path.join(env.appData, '@sanctum', 'desktop'));
  push(path.join(env.localAppData, '@sanctum', 'desktop'));
  push(path.join(env.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  push(path.join(env.homeDir, 'Desktop'));
  // B6 working folders / A7 NSIS scratch files live in temp; only files whose
  // name matches a Sanctum pattern can become steps (plan-time name guard).
  push(env.tempDir);
  // A6 installer download cache (legacy electron-updater builds).
  push(path.join(env.localAppData, '@sanctumdesktop-updater'));
  return roots;
}

/**
 * Extra delete roots proven by the install ledger (e.g. the exact Electron
 * userData/logs/crashDumps paths recorded at runtime, whatever the app was
 * named in that run). Only ledger-sourced path items qualify.
 */
function ledgerProvenRoots(inventory: UninstallInventory): string[] {
  const roots: string[] = [];
  for (const item of inventory.items) {
    if (!item.path || !item.sources?.includes('ledger')) continue;
    if (
      item.kind === 'directory' ||
      item.kind === 'log' ||
      item.kind === 'crash_dump' ||
      item.kind === 'cache' ||
      item.kind === 'file'
    ) {
      roots.push(item.path);
    }
  }
  return roots;
}

export interface BuildPlanOptions {
  readonly mode: UninstallMode;
  /** Groups the user checked; defaults to the mode's default selection. */
  readonly selectedGroups?: readonly UninstallGroupId[];
  /**
   * Per-item selection (T-33 standalone cleanup tool). When provided, only
   * inventory items whose `itemIdentity` is in the set become steps; every
   * other item lands in `kept` as "Not selected". An explicitly provided
   * EMPTY array therefore deletes nothing — it must never fall back to "no
   * filter". Used by the cleanup tool where ambiguous items start unchecked
   * and only explicitly confirmed rows may be deleted.
   */
  readonly selectedItemIdentities?: readonly string[];
  /** Ledger used to prove model ownership (only the ledger can prove it). */
  readonly ledger?: { readOwnedEvents(): OwnershipEvent[] } | null;
  /** Environment for allowed-root computation (defaults to real paths). */
  readonly env?: InventoryEnvironment;
  /** Overrides computed allowed roots (standalone tool may add WER etc.). */
  readonly allowedRoots?: readonly string[];
}

function keptReasonFor(item: UninstallItem): string {
  if (item.reason) return item.reason;
  switch (item.owner) {
    case 'user':
      return 'Yours — never deleted';
    case 'preexisting':
      return 'Installed on this PC before Sanctum — kept';
    case 'windows':
      return 'Managed by Windows — not changed';
    default:
      return 'Not removed';
  }
}

interface PlanBuilder {
  steps: UninstallPlanStep[];
  kept: UninstallKeptItem[];
  warnings: string[];
  seenStepKeys: Set<string>;
  keptKeys: Set<string>;
  seq: number;
}

function pushKept(builder: PlanBuilder, item: UninstallItem, reason: string): void {
  const key = `${item.artifactId}|${item.path ?? ''}|${item.container?.name ?? ''}`;
  if (builder.keptKeys.has(key)) return;
  builder.keptKeys.add(key);
  const entry: UninstallKeptItem = {
    artifactId: item.artifactId,
    label: item.label,
    owner: item.owner,
    path: item.path,
    bytes: item.bytes,
    reason,
  };
  builder.kept.push(entry);
}

function pushStep(
  builder: PlanBuilder,
  item: UninstallItem,
  action: UninstallStepAction,
  overrides: Partial<Pick<UninstallPlanStep, 'path' | 'pid' | 'requiresElevation'>> = {},
): void {
  const dedupeKey = [
    action,
    overrides.path ?? item.path ?? '',
    item.container?.name ?? '',
    item.container?.image ?? '',
    item.registry ? `${item.registry.hive}\\${item.registry.key}\\${item.registry.name ?? ''}` : '',
    overrides.pid ?? '',
  ].join('|');
  if (builder.seenStepKeys.has(dedupeKey)) return;
  builder.seenStepKeys.add(dedupeKey);
  builder.seq += 1;
  const step: UninstallPlanStep = {
    stepId: `${item.artifactId}-${builder.seq}`,
    action,
    artifactId: item.artifactId,
    kind: item.kind,
    label: item.label,
    path: overrides.path ?? item.path ?? null,
    registry: item.registry ?? null,
    container: item.container ?? null,
    pid: overrides.pid ?? null,
    requiresElevation: overrides.requiresElevation ?? false,
    evidence: item.evidence ?? null,
  };
  builder.steps.push(step);
}

/**
 * Merge an inventory with a selection into an executable plan. Pure with
 * respect to the OS: only `env`-derived path roots are read.
 */
export function buildPlan(
  inventory: UninstallInventory,
  options: BuildPlanOptions,
): UninstallPlan {
  const mode = options.mode;
  const selected = new Set<UninstallGroupId>(
    options.selectedGroups && options.selectedGroups.length > 0
      ? options.selectedGroups
      : defaultSelectedGroups(mode),
  );
  const env = options.env ?? createDefaultInventoryEnvironment();
  const allowedRoots =
    options.allowedRoots && options.allowedRoots.length > 0
      ? [...options.allowedRoots]
      : [...sanctumAllowedRoots(env), ...ledgerProvenRoots(inventory)];
  // An explicitly provided (possibly empty) selection is a filter; only
  // `undefined` means "no per-item selection". An empty selection deletes
  // nothing — it must never be confused with "no filter".
  const itemFilter = options.selectedItemIdentities
    ? new Set(options.selectedItemIdentities)
    : null;
  const builder: PlanBuilder = {
    steps: [],
    kept: [],
    warnings: [],
    seenStepKeys: new Set(),
    keptKeys: new Set(),
    seq: 0,
  };

  for (const item of inventory.items) {
    if (!item.present) continue;
    if (item.owner !== 'sanctum' || !item.removable) {
      pushKept(builder, item, keptReasonFor(item));
      continue;
    }
    const group = groupForItem(item);
    if (!group || !selected.has(group)) {
      pushKept(builder, item, `Not selected for removal (${mode} mode).`);
      continue;
    }
    if (mode === 'keep_data' && item.keepWithKeepData) {
      pushKept(builder, item, 'Kept because you chose to keep your data.');
      continue;
    }
    if (itemFilter && !itemFilter.has(itemIdentity(item))) {
      pushKept(builder, item, 'Not selected for removal.');
      continue;
    }
    planItem(builder, item, allowedRoots, env);
  }

  // Models proven by the ledger even when the runtime scan missed them
  // (e.g. Ollama was not running). Only ledger events can prove ownership.
  if (selected.has('models') && options.ledger) {
    for (const event of options.ledger.readOwnedEvents()) {
      if (event.kind !== 'model') continue;
      if (event.action !== 'create' && event.action !== 'adopt') continue;
      if (event.owner !== 'sanctum' || !event.verified) continue;
      const name = event.path;
      if (!name || !MODEL_NAME_RE.test(name)) continue;
      const scanned = inventory.items.find(
        (item) => item.present && item.kind === 'model' && item.path === name,
      );
      // Scanner kept it as pre-existing -> conflicting evidence, never remove.
      if (scanned && (scanned.owner !== 'sanctum' || !scanned.removable)) continue;
      if (itemFilter) {
        const modelIdentity = itemIdentity({
          artifactId: 'E1',
          kind: 'model',
          path: name,
          registry: null,
          container: null,
        });
        if (!itemFilter.has(modelIdentity)) continue;
      }
      const synthetic: UninstallItem = {
        artifactId: 'E1',
        kind: 'model',
        label: 'Ollama model Sanctum downloaded',
        owner: 'sanctum',
        path: name,
        registry: null,
        container: null,
        bytes: null,
        present: true,
        removable: true,
        keepWithKeepData: false,
        sources: ['ledger'],
        evidence: `Ledger event ${event.id}`,
        reason: null,
        conflict: null,
      };
      pushStep(builder, synthetic, 'remove_model');
    }
  }

  builder.steps.sort((a, b) => {
    const orderDiff = ACTION_ORDER[a.action] - ACTION_ORDER[b.action];
    if (orderDiff !== 0) return orderDiff;
    // App process before daemon before other Sanctum processes.
    const rank = (step: UninstallPlanStep): number => {
      if (step.action !== 'kill_process') return 9;
      if (step.artifactId === 'D1') return 0;
      if (step.artifactId === 'D2') return 1;
      return 2;
    };
    return rank(a) - rank(b);
  });

  return {
    v: 1,
    generatedAt: new Date().toISOString(),
    mode,
    steps: builder.steps,
    kept: builder.kept,
    warnings: builder.warnings,
  };
}

function planItem(
  builder: PlanBuilder,
  item: UninstallItem,
  allowedRoots: readonly string[],
  env: InventoryEnvironment,
): void {
  switch (item.kind) {
    case 'process': {
      const pid = parsePid(item.evidence);
      if (!pid) {
        pushKept(builder, item, 'Process identity unclear; refused to kill by name.');
        return;
      }
      // Defense in depth (scanner also excludes it): never plan our own death
      // or our parent's (in shell-managed mode the parent is the NSIS
      // uninstaller stub; killing it aborts the section mid-removal).
      if (pid === process.pid || pid === process.ppid) {
        pushKept(builder, item, 'Refused: this is the running uninstaller or its launcher.');
        return;
      }
      pushStep(builder, item, 'kill_process', { pid });
      return;
    }
    case 'listener':
    case 'named_pipe':
      // Released when the owning process exits; verified after shutdown.
      return;
    case 'container': {
      const name = item.container?.name;
      if (!name || !CONTAINER_NAME_RE.test(name)) {
        pushKept(builder, item, 'Container name missing or invalid; refused.');
        return;
      }
      pushStep(builder, item, 'remove_container');
      return;
    }
    case 'image': {
      const image = item.container?.image;
      if (!image || !IMAGE_REF_RE.test(image)) {
        pushKept(builder, item, 'Image reference missing or invalid; refused.');
        return;
      }
      pushStep(builder, item, 'remove_image');
      return;
    }
    case 'volume': {
      const volume = item.container?.volume ?? item.container?.name;
      if (!volume || !CONTAINER_NAME_RE.test(volume)) {
        pushKept(builder, item, 'Volume name missing or invalid; refused.');
        return;
      }
      pushStep(builder, item, 'remove_volume');
      return;
    }
    case 'network':
      // Networks are never removed, even when Sanctum created them.
      pushKept(builder, item, 'Networks are never removed.');
      return;
    case 'model': {
      const name = item.path;
      if (!name) {
        pushKept(builder, item, 'Model name missing or invalid; refused.');
        return;
      }
      // File-backed Sanctum GGUF model under allowed Sanctum roots
      if (/\.gguf$/i.test(name)) {
        const safety = checkPathSafety(name, { platform: env.platform, allowedRoots });
        if (!safety.safe) {
          pushKept(builder, item, `Refused: ${safety.reason ?? 'unsafe model path'}.`);
          return;
        }
        if (isReparsePointSync(name)) {
          pushKept(builder, item, 'Refused: model path is a reparse point or symlink.');
          return;
        }
        pushStep(builder, item, 'remove_model');
        return;
      }
      if (!MODEL_NAME_RE.test(name)) {
        pushKept(builder, item, 'Model name missing or invalid; refused.');
        return;
      }
      pushStep(builder, item, 'remove_model');
      return;
    }
    case 'registry_value':
    case 'registry_key':
    case 'startup':
    case 'protocol':
    case 'notification': {
      const reg = item.registry;
      if (!reg) {
        pushKept(builder, item, 'Registry target missing; refused.');
        return;
      }
      if (!reg.name && !/sanctum/i.test(reg.key) && !isKnownSanctumRegistryKey(reg.key)) {
        pushKept(builder, item, 'Refused to delete a registry key not owned by Sanctum.');
        return;
      }
      pushStep(builder, item, 'remove_registry', { requiresElevation: reg.hive === 'HKLM' });
      return;
    }
    case 'firewall_rule': {
      pushStep(builder, item, 'remove_firewall_rule', { requiresElevation: true });
      return;
    }
    case 'wsl_distro':
      pushKept(builder, item, 'WSL distros are never removed.');
      return;
    default: {
      // install_dir, shortcut, file, directory, cache, log, crash_dump, temp,
      // component, working_folder, backup_export, credential, scheduled_task...
      if (!item.path) {
        pushKept(builder, item, 'No path recorded; nothing to remove.');
        return;
      }
      // Temp paths are only deletable when they are recognisably Sanctum's:
      // a Sanctum-named artifact (B6 `sanctum-*` working folder, A7 NSIS
      // `ns*.tmp` scratch file), or any path under a Sanctum-named location
      // (e.g. an overridden dataDir that happens to live in temp). Anything
      // else under temp is somebody else's file and is refused.
      const tempBase = item.path.split(/[\\/]/).pop() ?? '';
      const sanctumTempName =
        /^sanctum-/i.test(tempBase) ||
        /^(ns.*\.tmp|~nsu.*\.tmp)$/i.test(tempBase) ||
        /sanctum/i.test(item.path);
      if (isPathWithin(item.path, env.tempDir, env.platform) && !sanctumTempName) {
        pushKept(builder, item, 'Refused: temp path without a Sanctum name.');
        return;
      }
      const safety = checkPathSafety(item.path, {
        platform: env.platform,
        allowedRoots,
      });
      if (!safety.safe) {
        pushKept(builder, item, `Refused: ${safety.reason ?? 'unsafe path'}.`);
        return;
      }
      if (isReparsePointSync(item.path)) {
        pushKept(builder, item, 'Refused: path is a reparse point or symlink.');
        return;
      }
      pushStep(builder, item, 'remove_path');
      return;
    }
  }
}
// ---------------------------------------------------------------------------
// Plan application
// ---------------------------------------------------------------------------

export class EngineFatalError extends Error {
  readonly code: string;
  constructor(message: string, code = 'engine_fatal') {
    super(message);
    this.name = 'EngineFatalError';
    this.code = code;
  }
}

export interface ApplyPlanOptions {
  readonly env?: EngineEnvironment;
  /** Default true. False for daemon data-only mode (app stays installed). */
  readonly shutdown?: boolean;
  /** Overrides where `uninstall-result-<ts>.json` is written. */
  readonly resultPath?: string;
  /** Stable job id for the locked-file resume job; generated when omitted. */
  readonly jobId?: string;
  /** Default true. Tests can disable writing the result file. */
  readonly writeResult?: boolean;
}

export async function applyPlan(
  plan: UninstallPlan,
  options: ApplyPlanOptions,
): Promise<UninstallResult> {
  if (!plan || plan.v !== 1 || !Array.isArray(plan.steps)) {
    throw new EngineFatalError('Invalid uninstall plan.', 'invalid_plan');
  }
  const env = options.env ?? createDefaultEngineEnvironment();
  const shutdownEnabled = options.shutdown !== false;
  const removed: UninstallResultEntry[] = [];
  const kept: UninstallResultEntry[] = [];
  const couldNotRemove: UninstallResultEntry[] = [];
  const warnings: string[] = [...plan.warnings];
  const deferredPaths: { path: string; label: string }[] = [];

  // Plan-time refusals carry through as kept items (never failures).
  for (const item of plan.kept) {
    kept.push({
      stepId: null,
      artifactId: item.artifactId,
      label: item.label,
      path: item.path,
      outcome: 'kept',
      reason: item.reason,
    });
  }

  for (const step of plan.steps) {
    let entry: UninstallResultEntry;
    try {
      entry = await applyStep(step, env, shutdownEnabled, deferredPaths, warnings);
    } catch (err) {
      entry = {
        stepId: step.stepId,
        artifactId: step.artifactId,
        label: step.label,
        path: step.path,
        outcome: 'failed',
        reason: errorMessage(err),
      };
    }
    if (entry.outcome === 'removed') removed.push(entry);
    else if (entry.outcome === 'kept') kept.push(entry);
    else couldNotRemove.push(entry);
  }

  // Verify no Sanctum listeners/pipes survive the shutdown sequence.
  if (shutdownEnabled && plan.steps.some((step) => step.action === 'kill_process')) {
    try {
      const leftovers = await env.verifyShutdown();
      for (const leftover of leftovers) {
        warnings.push(`Still present after shutdown: ${leftover}`);
      }
    } catch {
      warnings.push('Post-shutdown verification could not run.');
    }
  }

  // Locked files: schedule the per-user resume job.
  let pendingCleanup = false;
  let pendingCleanupJobId: string | null = null;
  if (deferredPaths.length > 0) {
    const jobId = options.jobId ?? makeJobId(env.now());
    try {
      const scheduled = await schedulePendingCleanupJob(env, jobId, deferredPaths);
      pendingCleanup = scheduled.runOnceScheduled || scheduled.pfroAttempted;
      pendingCleanupJobId = jobId;
      if (!pendingCleanup) {
        warnings.push(
          'Some files are locked and no resume mechanism was available; remove them manually after reboot.',
        );
      }
    } catch (err) {
      warnings.push(`Could not schedule resume cleanup: ${errorMessage(err)}`);
    }
  }

  // Never report success while anything could not be removed.
  const status: UninstallResult['status'] =
    couldNotRemove.length === 0 && !pendingCleanup ? 'success' : 'partial';
  const result: UninstallResult = {
    v: 1,
    completedAt: env.now().toISOString(),
    mode: plan.mode,
    status,
    removed,
    kept,
    couldNotRemove,
    pendingCleanup,
    pendingCleanupJobId,
    warnings,
  };

  if (options.writeResult !== false) {
    const target = options.resultPath ?? defaultResultPath(env);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        env.writeFileUtf8(target, JSON.stringify(result, null, 2));
        break;
      } catch (err) {
        if (attempt === 1) {
          result.warnings.push(`Could not write result file: ${errorMessage(err)}`);
        }
      }
    }
  }
  return result;
}

interface StepContext {
  readonly deferredPaths: { path: string; label: string }[];
  readonly warnings: string[];
}

async function applyStep(
  step: UninstallPlanStep,
  env: EngineEnvironment,
  shutdownEnabled: boolean,
  deferredPaths: StepContext['deferredPaths'],
  warnings: StepContext['warnings'],
): Promise<UninstallResultEntry> {
  const base = {
    stepId: step.stepId,
    artifactId: step.artifactId,
    label: step.label,
    path: step.path,
  };
  const removed = (reason: string): UninstallResultEntry => ({
    ...base,
    outcome: 'removed',
    reason,
  });
  const keptEntry = (reason: string): UninstallResultEntry => ({
    ...base,
    outcome: 'kept',
    reason,
  });
  const failed = (reason: string, deferred = false): UninstallResultEntry => ({
    ...base,
    outcome: 'failed',
    reason,
    ...(deferred ? { deferred: true } : {}),
  });

  switch (step.action) {
    case 'kill_process': {
      if (!shutdownEnabled) return keptEntry('Shutdown disabled (data-only mode).');
      if (step.pid === process.pid || step.pid === process.ppid) {
        return keptEntry('Refused: this is the running uninstaller or its launcher.');
      }
      const stopped = await stopProcess(env, step.pid ?? null);
      return stopped
        ? removed('Process stopped.')
        : failed(`Process ${step.pid ?? '?'} could not be stopped.`);
    }
    case 'remove_container': {
      const name = step.container?.name;
      if (!name || !CONTAINER_NAME_RE.test(name)) return failed('Container name invalid.');
      const engine = step.container?.engine ?? 'docker';
      const res = await env.exec(engine, ['rm', '-f', '-v', name]);
      if (res.exitCode === 0) return removed('Container removed (exact name).');
      if (/no such|no like|not found/i.test(res.stderr)) return removed('Container already absent.');
      return failed(trimOutput(res.stderr) || `${engine} rm failed.`);
    }
    case 'remove_volume': {
      const volume = step.container?.volume ?? step.container?.name ?? step.path ?? '';
      if (!volume || !CONTAINER_NAME_RE.test(volume)) return failed('Volume name invalid.');
      const engine = step.container?.engine ?? 'docker';
      const res = await env.exec(engine, ['volume', 'rm', volume]);
      if (res.exitCode === 0) return removed('Volume removed (exact name).');
      if (/no such|not found|does not exist/i.test(res.stderr + res.stdout)) {
        return removed('Volume already absent.');
      }
      return failed(trimOutput(res.stderr) || `${engine} volume rm failed.`);
    }
    case 'remove_image': {
      const image = step.container?.image ?? step.path ?? '';
      if (!image || !IMAGE_REF_RE.test(image)) return failed('Image reference invalid.');
      const engine = step.container?.engine ?? 'docker';
      const res = await env.exec(engine, ['rmi', image]);
      if (res.exitCode === 0) return removed('Image removed (exact reference).');
      if (/no such|not found|does not exist|is referenced/i.test(res.stderr + res.stdout)) {
        return removed('Image already absent or still referenced.');
      }
      return failed(trimOutput(res.stderr) || `${engine} rmi failed.`);
    }
    case 'remove_model': {
      const name = step.path ?? '';
      if (!name) return failed('Model name invalid.');
      if (/\.gguf$/i.test(name)) {
        if (!env.exists(name)) return removed('GGUF model already absent.');
        const safety = checkPathSafety(name, { platform: env.platform });
        if (!safety.safe) return failed(`Refused at apply time: ${safety.reason ?? 'unsafe path'}.`);
        if (isReparsePointSync(name)) return failed('Refused: model path is a reparse point.');
        const outcome = await env.removePath(name);
        if (outcome.ok) return removed('Sanctum GGUF model deleted.');
        deferredPaths.push({ path: name, label: step.label });
        return failed(`Locked GGUF model deferred to resume job: ${outcome.error ?? 'unknown error'}.`, true);
      }
      if (!MODEL_NAME_RE.test(name)) return failed('Model name invalid.');
      const res = await env.exec('ollama', ['rm', name]);
      if (res.exitCode === 0) return removed('Model removed (ledger-proven).');
      if (/not found|does not exist/i.test(res.stderr + res.stdout)) {
        return removed('Model already absent.');
      }
      return failed(trimOutput(res.stderr) || 'ollama rm failed.');
    }
    case 'remove_firewall_rule': {
      if (step.requiresElevation && !env.isElevated()) {
        return failed('Requires administrator (run the standalone uninstaller elevated).');
      }
      const name = step.path ?? '';
      if (!name) return failed('Firewall rule name missing.');
      const res = await env.exec('netsh.exe', [
        'advfirewall',
        'firewall',
        'delete',
        `name=${name}`,
      ]);
      if (res.exitCode === 0) return removed('Firewall rule removed.');
      if (/ok|no rules/i.test(res.stdout) && res.exitCode === 0) return removed('Firewall rule removed.');
      return failed(trimOutput(res.stderr) || 'netsh delete failed.');
    }
    case 'remove_registry': {
      const reg = step.registry;
      if (!reg) return failed('Registry target missing.');
      if (step.requiresElevation && !env.isElevated()) {
        return failed('Requires administrator for HKLM changes.');
      }
      const hive = reg.hive === 'HKCU' ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE';
      const args = ['delete', `${hive}\\${reg.key}`];
      if (reg.name) args.push('/v', reg.name);
      args.push('/f');
      const res = await env.exec('reg.exe', args);
      if (res.exitCode === 0) return removed('Registry entry removed.');
      if (/cannot find|was not found/i.test(res.stderr + res.stdout)) {
        return removed('Registry entry already absent.');
      }
      return failed(trimOutput(res.stderr) || 'reg delete failed.');
    }
    case 'remove_path': {
      const target = step.path;
      if (!target) return failed('Path missing.');
      if (!env.exists(target)) return removed('Already absent.');
      if (
        env.installShellManaged &&
        env.installDir &&
        isPathWithin(target, env.installDir, env.platform)
      ) {
        return keptEntry('Removed by the installer shell.');
      }
      // Re-check safety at apply time: the plan may be stale.
      const safety = checkPathSafety(target, { platform: env.platform });
      if (!safety.safe) return failed(`Refused at apply time: ${safety.reason ?? 'unsafe path'}.`);
      if (isReparsePointSync(target)) return failed('Refused: path is a reparse point.');
      const outcome = await env.removePath(target);
      if (outcome.ok) {
        if (outcome.skippedSelf) {
          warnings.push('Uninstaller binary left in place; it is removed with the install shell.');
        }
        return removed('Deleted.');
      }
      deferredPaths.push({ path: target, label: step.label });
      return failed(
        `Locked or in use after retries: ${outcome.error ?? 'unknown error'}. Deferred to resume job.`,
        true,
      );
    }
    default:
      return failed(`Unknown action "${String((step as { action: unknown }).action)}".`);
  }
}

function trimOutput(input: string): string {
  return (input ?? '').trim().split(/\r?\n/)[0]?.slice(0, 300) ?? '';
}

async function stopProcess(env: EngineEnvironment, pid: number | null): Promise<boolean> {
  if (!pid || pid <= 0) return false;
  if (env.platform === 'win32') {
    // Graceful first (WM_CLOSE), then force; never touch non-Sanctum PIDs —
    // the scanner only hands us PIDs proven to be Sanctum processes.
    await env.exec('taskkill.exe', ['/PID', String(pid)]);
    if (await processGone(env, pid)) return true;
    for (let i = 0; i < 8; i += 1) {
      await env.sleep(500);
      if (await processGone(env, pid)) return true;
    }
    await env.exec('taskkill.exe', ['/F', '/PID', String(pid)]);
    for (let i = 0; i < 6; i += 1) {
      await env.sleep(500);
      if (await processGone(env, pid)) return true;
    }
    return false;
  }
  await env.exec('kill', ['-TERM', String(pid)]);
  for (let i = 0; i < 6; i += 1) {
    await env.sleep(500);
    if (await processGone(env, pid)) return true;
  }
  await env.exec('kill', ['-KILL', String(pid)]);
  for (let i = 0; i < 4; i += 1) {
    await env.sleep(500);
    if (await processGone(env, pid)) return true;
  }
  return false;
}

async function processGone(env: EngineEnvironment, pid: number): Promise<boolean> {
  if (env.platform === 'win32') {
    const res = await env.exec('tasklist.exe', ['/NH', '/FI', `PID eq ${pid}`]);
    if (res.exitCode !== 0) return true;
    return !res.stdout.includes(String(pid));
  }
  const res = await env.exec('kill', ['-0', String(pid)]);
  return res.exitCode !== 0;
}
// ---------------------------------------------------------------------------
// Locked-file resume jobs (RunOnce + pending-cleanup JSON)
// ---------------------------------------------------------------------------

export interface PendingCleanupJobFile {
  v: 1;
  jobId: string;
  createdAt: string;
  paths: { path: string; label: string }[];
}

export interface ScheduledCleanup {
  readonly jobFile: string;
  readonly runOnceScheduled: boolean;
  readonly pfroAttempted: boolean;
}

/** Data root that survives B1 deletion only as `<root>\uninstall\` proof files. */
function uninstallDataRoot(env: InventoryEnvironment): string {
  return env.dataDir ?? path.join(env.appData, SANCTUM_DATA_DIR_NAME);
}

export function pendingCleanupDir(env: InventoryEnvironment): string {
  return path.join(uninstallDataRoot(env), 'uninstall');
}

export function pendingCleanupJobPath(env: InventoryEnvironment, jobId: string): string {
  return path.join(pendingCleanupDir(env), `pending-cleanup-${jobId}.json`);
}

export function runOnceValueName(jobId: string): string {
  return `SanctumCleanup-${jobId}`;
}

const RUN_ONCE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';

function makeJobId(now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${suffix}`;
}

/**
 * Schedule removal of locked files at next logon (per-user RunOnce, no admin
 * needed) plus, only when already elevated, PendingFileRenameOperations so a
 * reboot clears them sooner. The job JSON is the single source of truth both
 * mechanisms read; deleting twice is harmless (existence-guarded).
 */
export async function schedulePendingCleanupJob(
  env: EngineEnvironment,
  jobId: string,
  entries: { path: string; label: string }[],
): Promise<ScheduledCleanup> {
  const job: PendingCleanupJobFile = {
    v: 1,
    jobId,
    createdAt: env.now().toISOString(),
    paths: entries,
  };
  const jobFile = pendingCleanupJobPath(env, jobId);
  env.writeFileUtf8(jobFile, JSON.stringify(job, null, 2));

  if (env.platform !== 'win32') {
    return { jobFile, runOnceScheduled: false, pfroAttempted: false };
  }

  let runOnceScheduled = false;
  const quoteSafe = !jobFile.includes("'") && entries.every((entry) => !entry.path.includes("'"));
  if (quoteSafe) {
    const script =
      `$ErrorActionPreference='SilentlyContinue'; ` +
      `$j = Get-Content -LiteralPath '${jobFile}' -Raw | ConvertFrom-Json; ` +
      `foreach ($p in $j.paths) { Remove-Item -LiteralPath $p.path -Recurse -Force }; ` +
      `Remove-Item -LiteralPath '${jobFile}' -Force`;
    const res = await env.exec('reg.exe', [
      'add',
      RUN_ONCE_KEY,
      '/v',
      runOnceValueName(jobId),
      '/t',
      'REG_SZ',
      '/d',
      script,
      '/f',
    ]);
    runOnceScheduled = res.exitCode === 0;
  }

  // PendingFileRenameOperations only when the process is already elevated.
  let pfroAttempted = false;
  if (env.isElevated()) {
    pfroAttempted = await trySchedulePendingFileRenameOperations(env, entries);
  }

  return { jobFile, runOnceScheduled, pfroAttempted };
}

async function trySchedulePendingFileRenameOperations(
  env: EngineEnvironment,
  entries: { path: string; label: string }[],
): Promise<boolean> {
  const usable = entries.filter((entry) => !entry.path.includes("'"));
  if (usable.length === 0) return false;
  const additions = usable
    .map((entry) => `'\\\\??\\\\${entry.path.replace(/\//g, '\\')}'`)
    .join(',');
  const script =
    `$ErrorActionPreference='Stop'; ` +
    `$key='HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager'; ` +
    `$item=Get-Item -LiteralPath $key; ` +
    `$cur=@(); $existing=$item.GetValue('PendingFileRenameOperations'); ` +
    `if ($existing) { $cur=@($existing) }; ` +
    `$add=@(${additions}); ` +
    `Set-ItemProperty -LiteralPath $key -Name PendingFileRenameOperations -Value ($cur + $add)`;
  try {
    const res = await env.exec('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ]);
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

export interface ResumeCleanupOptions {
  readonly jobId: string;
  readonly env?: EngineEnvironment;
  readonly resultPath?: string;
  readonly writeResult?: boolean;
}

/**
 * Resume job entry point (`sanctum-uninstaller.exe --resume <jobId>`):
 * delete the deferred paths, remove the job file and its RunOnce entry, and
 * write a fresh result JSON.
 */
export async function resumePendingCleanupJob(
  options: ResumeCleanupOptions,
): Promise<UninstallResult> {
  const env = options.env ?? createDefaultEngineEnvironment();
  const jobId = (options.jobId ?? '').trim();
  if (!jobId || !/^[A-Za-z0-9._-]{1,120}$/.test(jobId)) {
    throw new EngineFatalError('Invalid resume job id.', 'invalid_job_id');
  }
  const jobFile = pendingCleanupJobPath(env, jobId);
  let job: PendingCleanupJobFile;
  try {
    const raw = fs.readFileSync(jobFile, 'utf8');
    job = JSON.parse(raw) as PendingCleanupJobFile;
  } catch {
    throw new EngineFatalError(
      `Pending cleanup job not found: ${jobFile}`,
      'job_not_found',
    );
  }
  if (job.v !== 1 || job.jobId !== jobId || !Array.isArray(job.paths)) {
    throw new EngineFatalError('Pending cleanup job file is malformed.', 'malformed_job');
  }

  const removed: UninstallResultEntry[] = [];
  const kept: UninstallResultEntry[] = [];
  const couldNotRemove: UninstallResultEntry[] = [];
  const warnings: string[] = [];

  for (const entry of job.paths) {
    const base = {
      stepId: null,
      artifactId: 'deferred',
      label: entry.label || 'Deferred file',
      path: entry.path,
    };
    const safety = checkPathSafety(entry.path, { platform: env.platform });
    if (!safety.safe) {
      couldNotRemove.push({
        ...base,
        outcome: 'failed',
        reason: `Refused during resume: ${safety.reason ?? 'unsafe path'}.`,
      });
      continue;
    }
    if (!env.exists(entry.path)) {
      removed.push({ ...base, outcome: 'removed', reason: 'Already gone.' });
      continue;
    }
    const outcome = await env.removePath(entry.path);
    if (outcome.ok) {
      removed.push({ ...base, outcome: 'removed', reason: 'Deleted during resume.' });
    } else {
      couldNotRemove.push({
        ...base,
        outcome: 'failed',
        reason: `Still locked during resume: ${outcome.error ?? 'unknown error'}.`,
      });
    }
  }

  // Only clear the job and its RunOnce entry once everything was removed: a
  // failed resume must keep the job so the next logon (or --resume) retries.
  if (couldNotRemove.length === 0) {
    try {
      await env.removePath(jobFile);
    } catch {
      warnings.push('Could not delete the pending-cleanup job file.');
    }
    if (env.platform === 'win32') {
      try {
        await env.exec('reg.exe', ['delete', RUN_ONCE_KEY, '/v', runOnceValueName(jobId), '/f']);
      } catch {
        // RunOnce entry may already be gone; harmless.
      }
    }
  }

  const status: UninstallResult['status'] = couldNotRemove.length === 0 ? 'success' : 'partial';
  const result: UninstallResult = {
    v: 1,
    completedAt: env.now().toISOString(),
    mode: 'delete_all',
    status,
    removed,
    kept,
    couldNotRemove,
    pendingCleanup: false,
    pendingCleanupJobId: null,
    warnings,
  };

  if (options.writeResult !== false) {
    const target = options.resultPath ?? defaultResultPath(env);
    try {
      env.writeFileUtf8(target, JSON.stringify(result, null, 2));
    } catch (err) {
      result.warnings.push(`Could not write result file: ${errorMessage(err)}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

export function defaultResultPath(env: EngineEnvironment): string {
  const stamp = env.now().toISOString().replace(/[:.]/g, '-');
  return path.join(uninstallDataRoot(env), 'uninstall', `uninstall-result-${stamp}.json`);
}

/** Map a result to the CLI exit code (spec/08 §8.4: 0 success, 2 partial). */
export function exitCodeForResult(result: UninstallResult): number {
  if (result.status === 'partial') return UNINSTALL_EXIT_PARTIAL;
  if (result.status === 'success') return UNINSTALL_EXIT_SUCCESS;
  return UNINSTALL_EXIT_PARTIAL;
}