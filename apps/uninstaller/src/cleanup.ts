import fs from 'node:fs';
import path from 'node:path';
import {
  SECURE_WIPE_NOTICE,
  type OwnershipClass,
  type UninstallInventory,
  type UninstallItem,
  type UninstallPlan,
  type UninstallResult,
} from '@sanctum/contracts';
import {
  UNINSTALL_GROUP_ORDER,
  exitCodeForResult,
  groupForItem,
  groupLabel,
  isPathWithin,
  itemIdentity,
  sanctumAllowedRoots,
  type EngineEnvironment,
} from '@sanctum/core/uninstall';

/**
 * Standalone cleanup tool helpers (T-33, spec/08 §9, REQ-043).
 *
 * Pure/report-only functions shared by the CLI: the "What I found" report,
 * per-item selection defaults (proven items start checked, ambiguous items
 * start unchecked), the data-folder copy ("Save a copy of my Sanctum data
 * first"), and the honest three-group result report.
 */

/** Owner chips shown next to every row, mirroring spec/06 §12.4. */
export const OWNER_CHIP: Record<OwnershipClass, string> = {
  sanctum: 'Sanctum',
  preexisting: 'Already here',
  user: 'Yours',
  windows: 'Windows',
};

/** Human-readable size; unknown sizes render as an em dash, never invented. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = unit === 0 ? String(Math.round(value)) : value >= 100 ? String(Math.round(value)) : value.toFixed(1);
  return `${text} ${units[unit]}`;
}

export interface CleanupSelection {
  /** Identities of the items the user is about to delete (empty = nothing). */
  readonly identities: readonly string[];
  /** Requested artifact ids that matched nothing in the scan. */
  readonly unknown: readonly string[];
}

/**
 * Default cleanup selection: only items *proven* to be Sanctum's start
 * checked (no open conflict/review note). Ambiguous items start unchecked;
 * `--select <ids>` picks exact artifact ids; `--all` includes review items.
 * Pre-existing/user/Windows rows are never selectable here — the engine keeps
 * them regardless of selection.
 */
export function computeCleanupSelection(
  inventory: UninstallInventory,
  select: readonly string[] | null,
  all: boolean,
): CleanupSelection {
  const present = inventory.items.filter((item) => item.present);
  if (select && select.length > 0) {
    const identities = new Set<string>();
    const unknown: string[] = [];
    for (const raw of select) {
      const wanted = raw.trim().toUpperCase();
      if (!wanted) continue;
      const matches = present.filter((item) => item.artifactId.toUpperCase() === wanted);
      if (matches.length === 0) {
        unknown.push(wanted);
        continue;
      }
      for (const item of matches) identities.add(itemIdentity(item));
    }
    return { identities: [...identities], unknown };
  }
  if (all) {
    return {
      identities: present
        .filter((item) => item.owner === 'sanctum' && item.removable)
        .map((item) => itemIdentity(item)),
      unknown: [],
    };
  }
  return {
    identities: present
      .filter((item) => item.owner === 'sanctum' && item.removable && !item.conflict)
      .map((item) => itemIdentity(item)),
    unknown: [],
  };
}

/**
 * Allowed roots for the standalone tool. Adds the machine-wide ProgramData
 * folder and both Windows Error Reporting locations on top of the shared
 * uninstall roots — the only context where WER cleanup is permitted (T-31
 * decision: WER ProgramData is standalone-tool only).
 */
export function cleanupAllowedRoots(env: EngineEnvironment): readonly string[] {
  return [
    ...sanctumAllowedRoots(env),
    path.join(env.programData, 'SanctumDesktop'),
    path.join(env.programData, '.sanctum'),
    path.join(env.localAppData, 'Microsoft', 'Windows', 'WER', 'ReportQueue'),
    path.join(env.programData, 'Microsoft', 'Windows', 'WER', 'ReportArchive'),
  ];
}

/**
 * Path-safety seam for the cleanup tool: refuses any item whose path is not
 * under `cleanupAllowedRoots`. Used by tests (and the CLI's defensive check)
 * to prove unrelated roots — another app's folder, the user's working repos,
 * system locations — are never touched.
 */
export function isCleanupPathAllowed(
  targetPath: string,
  env: EngineEnvironment,
): boolean {
  if (!targetPath) return false;
  return cleanupAllowedRoots(env).some((root) => isPathWithin(targetPath, root));
}

function rowTarget(item: UninstallItem): string {
  return item.path ?? item.container?.name ?? item.container?.image ?? '';
}

/**
 * The "What I found" report: grouped rows with selection state, owner chips,
 * sizes, and short reasons. Shows everything found; deletes nothing.
 */
export function printCleanupReport(
  inventory: UninstallInventory,
  plan: UninstallPlan,
  selected: ReadonlySet<string>,
  log: (line: string) => void,
): void {
  log('Sanctum cleanup — what I found');
  log('==============================');

  // Plan-time refusals for items that *were* selected (path safety, etc.).
  const refusalByKey = new Map<string, string>();
  for (const entry of plan.kept) {
    refusalByKey.set(`${(entry.path ?? '').toLowerCase()}|${entry.artifactId}`, entry.reason ?? 'kept');
  }

  let selectedCount = 0;
  let selectedBytes = 0;
  for (const group of UNINSTALL_GROUP_ORDER) {
    const members = inventory.items.filter((item) => item.present && groupForItem(item) === group);
    if (members.length === 0) continue;
    log('');
    log(groupLabel(group));
    for (const item of members) {
      const identity = itemIdentity(item);
      const isSelected = selected.has(identity);
      if (isSelected) {
        selectedCount += 1;
        selectedBytes += item.bytes ?? 0;
      }
      const target = rowTarget(item);
      const size = formatBytes(item.bytes);
      const refusal = isSelected
        ? refusalByKey.get(`${(item.path ?? '').toLowerCase()}|${item.artifactId}`)
        : undefined;
      const note = refusal
        ? `  (kept: ${refusal})`
        : item.conflict
          ? `  (review: ${item.conflict})`
          : '';
      const box = isSelected ? '[x]' : '[ ]';
      const id = item.artifactId.padEnd(4);
      const label = item.label.padEnd(38);
      log(`  ${box} ${id} ${label} ${size.padStart(9)}  ${target}${note}`);
    }
  }

  const keptItems = inventory.items.filter((item) => item.present && groupForItem(item) === null);
  if (keptItems.length > 0) {
    log('');
    log('Kept — not Sanctum\'s to delete');
    for (const item of keptItems) {
      const chip = OWNER_CHIP[item.owner];
      const target = item.path;
      const reason = item.reason ?? item.evidence ?? 'kept';
      log(`  [${chip}] ${item.artifactId.padEnd(4)} ${item.label}${target ? ` — ${target}` : ''} — ${reason}`);
    }
  }

  log('');
  log(`Selected: ${selectedCount} item(s) (${formatBytes(selectedBytes)}).`);
  log('Ambiguous items start unchecked; nothing is deleted until you confirm.');
  log('');
  log('Next steps:');
  log('  Save a copy first:   sanctum-cleanup.exe --cleanup --copy-data "D:\\My backups"');
  log('  Remove selected:     sanctum-cleanup.exe --cleanup --apply --yes');
  log('  Include review items: add --all');
  log('  Pick specific ids:    add --select B1,B5');
}

/** Copies the Sanctum data folder to `<destRoot>/sanctum-data-<timestamp>`. */
export function copyDataFolder(srcDir: string, destRoot: string, now: Date): string {
  fs.mkdirSync(destRoot, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const dest = path.join(destRoot, `sanctum-data-${stamp}`);
  // Symlinks/junctions are copied as links (never dereferenced), so the copy
  // cannot follow a reparse point out of the data folder.
  fs.cpSync(srcDir, dest, { recursive: true, force: true, preserveTimestamps: true });
  return dest;
}

const ELEVATION_RE = /administrator|elevation|access is denied|permission/i;

/** Honest hint: which could-not-remove items need an elevated re-run. */
export function elevationHint(result: UninstallResult): string | null {
  const count = result.couldNotRemove.filter((entry) =>
    ELEVATION_RE.test(entry.reason ?? ''),
  ).length;
  if (count === 0) return null;
  return `${count} item(s) need administrator rights. Run again from an elevated prompt (Run as administrator) to remove them.`;
}

/** The same three-group report + secure-wipe disclaimer as the uninstaller. */
export function printCleanupResult(
  result: UninstallResult,
  options: { readonly silent: boolean; readonly saveCopyTo?: string | null },
  log: (line: string) => void,
): number {
  const code = exitCodeForResult(result);
  if (!options.silent) {
    log(`Sanctum cleanup ${result.status}.`);
    log(`  Removed: ${result.removed.length}`);
    log(`  Kept: ${result.kept.length}`);
    log(`  Could not remove: ${result.couldNotRemove.length}`);
    for (const entry of result.couldNotRemove) {
      log(`   - ${entry.path ?? entry.label}: ${entry.reason}`);
    }
    if (options.saveCopyTo) {
      log(`  Saved a copy of your Sanctum data to ${options.saveCopyTo}.`);
    }
    if (result.pendingCleanup) {
      log(
        `  Locked files scheduled for cleanup at next logon (job ${result.pendingCleanupJobId}).`,
      );
    }
    const hint = elevationHint(result);
    if (hint) log(`  ${hint}`);
    for (const warning of result.warnings) {
      log(`  Warning: ${warning}`);
    }
    log(`  ${SECURE_WIPE_NOTICE}`);
  }
  return code;
}