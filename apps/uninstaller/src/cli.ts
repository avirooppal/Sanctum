import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  SANCTUM_DATA_DIR_NAME,
  SANCTUM_LEGACY_DATA_DIR_NAME,
  UNINSTALL_EXIT_CANCELLED,
  type UninstallGroupId,
  type UninstallMode,
  type UninstallPlan,
} from '@sanctum/contracts';
import {
  INSTALL_LEDGER_FILENAME,
  UNINSTALL_GROUP_ORDER,
  InstallLedger,
  InventoryScanner,
  EngineFatalError,
  applyPlan,
  buildPlan,
  createDefaultEngineEnvironment,
  exitCodeForResult,
  resumePendingCleanupJob,
  type CreateEngineEnvironmentOptions,
  type EngineEnvironment,
} from '@sanctum/core/uninstall';
import {
  cleanupAllowedRoots,
  computeCleanupSelection,
  copyDataFolder,
  printCleanupReport,
  printCleanupResult,
} from './cleanup.js';

/**
 * Sanctum headless uninstaller + standalone cleanup CLI (T-31/T-33).
 *
 * Shipped twice as self-contained Windows exes via Node SEA (spec/08 §14):
 *  - `sanctum-uninstaller.exe` — invoked by the NSIS uninstall hooks.
 *  - `sanctum-cleanup.exe`     — portable cleanup tool for orphaned or
 *    hand-deleted installs (spec/08 §9, REQ-043). Same engine, scan-first:
 *    it shows everything it found and deletes only explicitly selected items.
 *
 * Neither exe needs Electron, the daemon, Node, the ledger, the install
 * manifest, or the original installer.
 *
 * Usage:
 *   sanctum-uninstaller.exe --plan [--json]
 *   sanctum-uninstaller.exe --apply --yes [--keep-data | --data-only] [--silent]
 *   sanctum-uninstaller.exe --resume <jobId> [--result <path>]
 *   sanctum-cleanup.exe --cleanup --scan [--json]
 *   sanctum-cleanup.exe --cleanup --copy-data <dir>
 *   sanctum-cleanup.exe --cleanup --apply --yes [--select <csv> | --all] [--save-copy <dir>]
 *
 * Exit codes (spec/08 §8.4): 0 success, 2 partial, 3 cancelled, 4 fatal.
 */

/** Injectable seams so tests never touch the real profile (T-33). */
export interface CliDeps {
  readonly createEngineEnvironment?: (
    options: CreateEngineEnvironmentOptions,
  ) => EngineEnvironment;
  readonly log?: (line: string) => void;
  readonly error?: (line: string) => void;
}

const VALID_GROUPS: readonly UninstallGroupId[] = [
  'app',
  'data',
  'containers',
  'models',
  'components',
  'caches',
  'system',
];

interface CliOptions {
  command: 'plan' | 'apply' | 'resume' | 'copyData' | 'help';
  json: boolean;
  yes: boolean;
  silent: boolean;
  mode: UninstallMode;
  groups: UninstallGroupId[] | null;
  resumeJob: string | null;
  resultPath: string | null;
  installDir: string | null;
  dataDir: string | null;
  shellManaged: boolean;
  shutdown: boolean;
  /** Standalone cleanup mode (T-33): scan-first report + item selection. */
  cleanup: boolean;
  select: string[] | null;
  selectAll: boolean;
  saveCopy: string | null;
  copyData: string | null;
}

const HELP = `Sanctum uninstaller / cleanup tool

Usage:
  sanctum-uninstaller.exe --plan [--json]        Show what would be removed.
  sanctum-uninstaller.exe --apply --yes          Remove Sanctum (asks nothing without --yes).
  sanctum-uninstaller.exe --resume <jobId>       Retry files deferred by an earlier run.

Cleanup mode (sanctum-cleanup.exe — orphaned or hand-deleted installs):
  sanctum-cleanup.exe --cleanup --scan [--json]  "What I found" report. Deletes nothing.
  sanctum-cleanup.exe --cleanup --copy-data <dir>
                                                 Save a copy of the Sanctum data folder.
  sanctum-cleanup.exe --cleanup --apply --yes    Delete only the selected items.
      [--select <csv>]                           Pick artifact ids (e.g. B1,B5,D7).
      [--all]                                    Include items marked "review".
      [--save-copy <dir>]                        Copy the data folder before deleting.

Mode flags (default: delete everything):
  --keep-data                                    Keep bots, chats, memory, vault & volumes.
  --keep-app, --data-only                        Delete data/containers/caches, keep the app.

Options:
  --groups <csv>                                 Override selected groups (${VALID_GROUPS.join(', ')}).
  --result <path>                                Where to write uninstall-result-<ts>.json.
  --install-dir <path>                           Sanctum install directory override.
  --data-dir <path>                              Sanctum data directory override.
  --shell-managed                                The installer removes the app shell afterwards.
  --no-shutdown                                  Do not stop Sanctum processes (data-only mode).
  --silent                                       No console output (used by the installer).
  --json                                         Machine-readable plan output.

Exit codes: 0 success, 2 partial (see result JSON), 3 cancelled, 4 fatal.`;

function fail(message: string): never {
  throw new EngineFatalError(message, 'cli_usage');
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    command: 'plan',
    json: false,
    yes: false,
    silent: false,
    mode: 'delete_all',
    groups: null,
    resumeJob: null,
    resultPath: null,
    installDir: null,
    dataDir: null,
    shellManaged: false,
    shutdown: true,
    cleanup: false,
    select: null,
    selectAll: false,
    saveCopy: null,
    copyData: null,
  };
  let sawPlan = false;
  let sawApply = false;
  let sawResume = false;
  let sawCopyData = false;
  let modeFlags = 0;

  const needValue = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) fail(`Missing value for ${flag}.`);
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--plan':
        sawPlan = true;
        break;
      case '--apply':
        sawApply = true;
        break;
      case '--resume':
        sawResume = true;
        options.resumeJob = needValue(arg, i);
        i += 1;
        break;
      case '--cleanup':
        options.cleanup = true;
        break;
      case '--scan':
        sawPlan = true;
        break;
      case '--select': {
        const raw = needValue(arg, i);
        i += 1;
        const ids = raw
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        if (ids.length === 0) fail('--select requires at least one artifact id.');
        options.select = [...(options.select ?? []), ...ids];
        break;
      }
      case '--all':
        options.selectAll = true;
        break;
      case '--save-copy':
        options.saveCopy = needValue(arg, i);
        i += 1;
        break;
      case '--copy-data':
        sawCopyData = true;
        options.copyData = needValue(arg, i);
        i += 1;
        break;
      case '--json':
        options.json = true;
        break;
      case '--yes':
      case '--confirm':
        options.yes = true;
        break;
      case '--silent':
      case '--quiet':
        options.silent = true;
        break;
      case '--keep-data':
      case '/KEEP_DATA':
        modeFlags += 1;
        options.mode = 'keep_data';
        break;
      case '--keep-app':
      case '--data-only':
        modeFlags += 1;
        options.mode = 'data_only';
        break;
      case '--groups': {
        const raw = needValue(arg, i);
        i += 1;
        const groups = raw
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0) as UninstallGroupId[];
        for (const group of groups) {
          if (!VALID_GROUPS.includes(group)) fail(`Unknown group "${group}".`);
        }
        options.groups = groups;
        break;
      }
      case '--result':
        options.resultPath = needValue(arg, i);
        i += 1;
        break;
      case '--install-dir':
        options.installDir = needValue(arg, i);
        i += 1;
        break;
      case '--data-dir':
        options.dataDir = needValue(arg, i);
        i += 1;
        break;
      case '--shell-managed':
        options.shellManaged = true;
        break;
      case '--no-shutdown':
        options.shutdown = false;
        break;
      case '--help':
      case '-h':
        return { ...options, command: 'help' };
      default:
        fail(`Unknown argument "${arg}".`);
    }
  }

  if (modeFlags > 1) fail('Use only one of --keep-data / --keep-app / --data-only.');
  const commandCount = [sawPlan, sawApply, sawResume, sawCopyData].filter(Boolean).length;
  if (commandCount > 1) fail('Use only one of --plan / --scan / --apply / --resume / --copy-data.');
  if (options.selectAll && options.select) fail('Use either --all or --select, not both.');
  if (options.saveCopy && !sawApply) fail('--save-copy is used together with --apply.');
  if (sawApply) options.command = 'apply';
  else if (sawResume) options.command = 'resume';
  else if (sawCopyData) options.command = 'copyData';
  else options.command = sawPlan ? 'plan' : options.command;
  if (options.command === 'resume' && !options.resumeJob) fail('--resume requires a job id.');
  return options;
}

/** Open the install ledger read-only; never create a data directory as a side effect. */
function openLedgerIfPresent(dataDir: string): InstallLedger | null {
  try {
    const ledgerPath = path.join(dataDir, INSTALL_LEDGER_FILENAME);
    if (!fs.existsSync(ledgerPath)) return null;
    return new InstallLedger({ dataDir });
  } catch {
    return null;
  }
}

/** Current root first, then the pre-consolidation folder (orphaned installs). */
function openAnyLedger(dataDir: string, appDataDir: string): InstallLedger | null {
  return (
    openLedgerIfPresent(dataDir) ??
    openLedgerIfPresent(path.join(appDataDir, SANCTUM_LEGACY_DATA_DIR_NAME))
  );
}

function printPlanSummary(plan: UninstallPlan, log: (line: string) => void): void {
  log(`Sanctum uninstall plan (${plan.mode})`);
  if (plan.steps.length === 0) {
    log('  Nothing to remove.');
  }
  for (const step of plan.steps) {
    const target = step.path ?? step.container?.name ?? step.container?.image ?? step.registry?.key ?? '';
    log(`  [${step.action}] ${step.artifactId} ${step.label}${target ? ` — ${target}` : ''}`);
  }
  for (const item of plan.kept) {
    log(`  [kept] ${item.artifactId} ${item.label} — ${item.reason}`);
  }
  for (const warning of plan.warnings) {
    log(`  Warning: ${warning}`);
  }
}

function reportResult(
  result: Awaited<ReturnType<typeof applyPlan>>,
  silent: boolean,
  log: (line: string) => void,
): number {
  const code = exitCodeForResult(result);
  if (!silent) {
    log(`Sanctum uninstall ${result.status}.`);
    log(`  Removed: ${result.removed.length}`);
    log(`  Kept: ${result.kept.length}`);
    log(`  Could not remove: ${result.couldNotRemove.length}`);
    for (const entry of result.couldNotRemove) {
      log(`   - ${entry.path ?? entry.label}: ${entry.reason}`);
    }
    if (result.pendingCleanup) {
      log(
        `  Locked files scheduled for cleanup at next logon (job ${result.pendingCleanupJobId}).`,
      );
    }
    for (const warning of result.warnings) {
      log(`  Warning: ${warning}`);
    }
  }
  return code;
}

/** Data folder to copy: the scanner's B1 item when present, else the env default. */
function dataFolderPath(
  inventory: Awaited<ReturnType<InventoryScanner['scan']>>,
  fallback: string,
): string {
  const b1 = inventory.items.find((item) => item.artifactId === 'B1' && item.present && item.path);
  return b1?.path ?? fallback;
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const options = parseArgs(argv);
  const log = deps.log ?? ((line: string) => console.log(line));
  const errorLog = deps.error ?? ((line: string) => console.error(line));
  if (options.command === 'help') {
    log(HELP);
    return 0;
  }

  const createEnv = deps.createEngineEnvironment ?? createDefaultEngineEnvironment;
  const env: EngineEnvironment = createEnv({
    installDir: options.installDir ?? undefined,
    dataDir: options.dataDir ?? undefined,
    installShellManaged: options.shellManaged || process.env.SANCTUM_NSIS_SHELL === '1',
  });
  const dataDir =
    options.dataDir ?? env.dataDir ?? path.join(env.appData, SANCTUM_DATA_DIR_NAME);

  if (options.command === 'resume') {
    const result = await resumePendingCleanupJob({
      jobId: options.resumeJob as string,
      env,
      resultPath: options.resultPath ?? undefined,
    });
    return reportResult(result, options.silent, log);
  }

  const ledger = openAnyLedger(dataDir, env.appData);
  const scanner = new InventoryScanner({ ledger, env });
  const inventory = await scanner.scan();

  // Per-item selection (T-33 cleanup mode): proven items start checked,
  // ambiguous items start unchecked; --select/--all override explicitly.
  let selection: ReturnType<typeof computeCleanupSelection> | null = null;
  if (options.cleanup || options.select || options.selectAll) {
    selection = computeCleanupSelection(inventory, options.select, options.selectAll);
    if (selection.unknown.length > 0) {
      fail(
        `Unknown selection ${selection.unknown.map((id) => `"${id}"`).join(', ')}. ` +
          'Run with --scan to see the artifact ids that were found.',
      );
    }
  }

  // An empty cleanup selection must never delete anything: refuse before any
  // destructive work (an empty filter in buildPlan deletes nothing, but the
  // user gets a clearer message and a cancelled exit code here).
  if (
    options.command === 'apply' &&
    options.cleanup &&
    selection &&
    selection.identities.length === 0
  ) {
    errorLog(
      'Nothing selected for removal. Run with --scan to review the report, ' +
        'then add --select <ids> (or --all to include review items).',
    );
    return UNINSTALL_EXIT_CANCELLED;
  }

  const plan: UninstallPlan = buildPlan(inventory, {
    mode: options.mode,
    selectedGroups: options.cleanup
      ? UNINSTALL_GROUP_ORDER
      : options.groups ?? undefined,
    selectedItemIdentities: selection?.identities,
    ledger,
    env,
    allowedRoots: options.cleanup ? cleanupAllowedRoots(env) : undefined,
  });

  if (options.command === 'plan') {
    if (options.cleanup) {
      if (options.json) {
        log(
          JSON.stringify(
            {
              v: 1,
              mode: plan.mode,
              selectedIdentities: selection?.identities ?? [],
              inventory,
              plan,
            },
            null,
            2,
          ),
        );
      } else {
        printCleanupReport(inventory, plan, new Set(selection?.identities ?? []), log);
      }
    } else if (options.json) {
      log(JSON.stringify(plan, null, 2));
    } else {
      printPlanSummary(plan, log);
    }
    return 0;
  }

  if (options.command === 'copyData') {
    const src = dataFolderPath(inventory, dataDir);
    if (!fs.existsSync(src)) {
      log(`No Sanctum data folder found at ${src} — nothing to save.`);
      return 0;
    }
    const dest = copyDataFolder(src, options.copyData as string, env.now());
    log(`Saved a copy of your Sanctum data to ${dest}.`);
    return 0;
  }

  // --apply: never destructive without explicit confirmation.
  if (!options.yes) {
    errorLog('Refusing to apply without --yes. Run with --plan or --scan first to preview.');
    return UNINSTALL_EXIT_CANCELLED;
  }

  // "Save a copy of my Sanctum data first" — copied before any deletion, and
  // a failure here aborts the deletion (the user asked for the copy first).
  let saveCopyTo: string | null = null;
  if (options.saveCopy) {
    const src = dataFolderPath(inventory, dataDir);
    if (!fs.existsSync(src)) {
      errorLog(`No Sanctum data folder at ${src} — nothing to save; continuing.`);
    } else {
      saveCopyTo = copyDataFolder(src, options.saveCopy, env.now());
      log(`Saved a copy of your Sanctum data to ${saveCopyTo}.`);
    }
  }

  const result = await applyPlan(plan, {
    env,
    shutdown: options.shutdown,
    resultPath: options.resultPath ?? undefined,
  });
  if (options.cleanup) {
    return printCleanupResult(result, { silent: options.silent, saveCopyTo }, log);
  }
  return reportResult(result, options.silent, log);
}