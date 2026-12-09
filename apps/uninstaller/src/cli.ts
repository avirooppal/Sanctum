import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  UNINSTALL_EXIT_CANCELLED,
  type UninstallGroupId,
  type UninstallMode,
} from '@sanctum/contracts';
import {
  INSTALL_LEDGER_FILENAME,
  InstallLedger,
  InventoryScanner,
  EngineFatalError,
  applyPlan,
  buildPlan,
  createDefaultEngineEnvironment,
  exitCodeForResult,
  resumePendingCleanupJob,
  type EngineEnvironment,
} from '@sanctum/core/uninstall';

/**
 * Sanctum headless uninstaller CLI (T-31).
 *
 * Shipped as a self-contained Windows exe via Node SEA (spec/08 §14). It has
 * no Electron or daemon dependency: it scans the live inventory, builds the
 * plan, and applies it with the shared `@sanctum/core/uninstall` engine.
 *
 * Usage:
 *   sanctum-uninstaller.exe --plan [--json]
 *   sanctum-uninstaller.exe --apply --yes [--keep-data | --data-only] [--silent]
 *   sanctum-uninstaller.exe --resume <jobId> [--result <path>]
 *
 * Exit codes (spec/08 §8.4): 0 success, 2 partial, 3 cancelled, 4 fatal.
 */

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
  command: 'plan' | 'apply' | 'resume' | 'help';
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
}

const HELP = `Sanctum uninstaller

Usage:
  sanctum-uninstaller.exe --plan [--json]        Show what would be removed.
  sanctum-uninstaller.exe --apply --yes          Remove Sanctum (asks nothing without --yes).
  sanctum-uninstaller.exe --resume <jobId>       Retry files deferred by an earlier run.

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
  };
  let sawPlan = false;
  let sawApply = false;
  let sawResume = false;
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
  const commandCount = [sawPlan, sawApply, sawResume].filter(Boolean).length;
  if (commandCount > 1) fail('Use only one of --plan / --apply / --resume.');
  if (sawApply) options.command = 'apply';
  else if (sawResume) options.command = 'resume';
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

function printPlanSummary(plan: ReturnType<typeof buildPlan>): void {
  console.log(`Sanctum uninstall plan (${plan.mode})`);
  if (plan.steps.length === 0) {
    console.log('  Nothing to remove.');
  }
  for (const step of plan.steps) {
    const target = step.path ?? step.container?.name ?? step.container?.image ?? step.registry?.key ?? '';
    console.log(`  [${step.action}] ${step.artifactId} ${step.label}${target ? ` — ${target}` : ''}`);
  }
  for (const item of plan.kept) {
    console.log(`  [kept] ${item.artifactId} ${item.label} — ${item.reason}`);
  }
  for (const warning of plan.warnings) {
    console.log(`  Warning: ${warning}`);
  }
}

function reportResult(result: Awaited<ReturnType<typeof applyPlan>>, silent: boolean): number {
  const code = exitCodeForResult(result);
  if (!silent) {
    console.log(`Sanctum uninstall ${result.status}.`);
    console.log(`  Removed: ${result.removed.length}`);
    console.log(`  Kept: ${result.kept.length}`);
    console.log(`  Could not remove: ${result.couldNotRemove.length}`);
    for (const entry of result.couldNotRemove) {
      console.log(`   - ${entry.path ?? entry.label}: ${entry.reason}`);
    }
    if (result.pendingCleanup) {
      console.log(
        `  Locked files scheduled for cleanup at next logon (job ${result.pendingCleanupJobId}).`,
      );
    }
    for (const warning of result.warnings) {
      console.log(`  Warning: ${warning}`);
    }
  }
  return code;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv);
  if (options.command === 'help') {
    console.log(HELP);
    return 0;
  }

  const env: EngineEnvironment = createDefaultEngineEnvironment({
    installDir: options.installDir ?? undefined,
    dataDir: options.dataDir ?? undefined,
    installShellManaged: options.shellManaged || process.env.SANCTUM_NSIS_SHELL === '1',
  });
  const dataDir =
    options.dataDir ?? env.dataDir ?? path.join(env.appData, 'SanctumDesktop');

  if (options.command === 'resume') {
    const result = await resumePendingCleanupJob({
      jobId: options.resumeJob as string,
      env,
      resultPath: options.resultPath ?? undefined,
    });
    return reportResult(result, options.silent);
  }

  const ledger = openLedgerIfPresent(dataDir);
  const scanner = new InventoryScanner({ ledger, env });
  const inventory = await scanner.scan();
  const plan = buildPlan(inventory, {
    mode: options.mode,
    selectedGroups: options.groups ?? undefined,
    ledger,
    env,
  });

  if (options.command === 'plan') {
    if (options.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      printPlanSummary(plan);
    }
    return 0;
  }

  // --apply: never destructive without explicit confirmation.
  if (!options.yes) {
    if (!options.silent) {
      console.error('Refusing to apply without --yes. Run with --plan first to preview.');
    }
    return UNINSTALL_EXIT_CANCELLED;
  }

  const result = await applyPlan(plan, {
    env,
    shutdown: options.shutdown,
    resultPath: options.resultPath ?? undefined,
  });
  return reportResult(result, options.silent);
}