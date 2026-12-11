import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SANCTUM_DATA_DIR_NAME,
  SANCTUM_ELECTRON_PROFILE_DIR_NAME,
  SANCTUM_LABEL_INSTALL_ID,
  SANCTUM_LABEL_MANAGED,
  SANCTUM_LEGACY_DATA_DIR_NAME,
  type ArtifactKind,
  type ContainerDescriptor,
  type InstallManifest,
  type OwnershipClass,
  type OwnershipConflict,
  type RegistryDescriptor,
  type UninstallInventory,
  type UninstallItem,
  type UninstallItemSource,
} from '@sanctum/contracts';
import type { InstallLedger } from './ledger.js';
import { readInstallManifest, readOwnershipMarker } from './ledger.js';
import { pathSizeBytes } from './paths.js';

export interface InventoryExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface InventoryFileStat {
  readonly isDirectory: boolean;
  readonly size: number;
}

/**
 * All OS access goes through this interface so the scanner is deterministic and
 * testable without touching the user's real profile.
 */
export interface InventoryEnvironment {
  readonly platform: NodeJS.Platform;
  /** PID of the running uninstaller; its own process is never a kill target. */
  readonly currentPid?: number;
  readonly homeDir: string;
  readonly appData: string;
  readonly localAppData: string;
  readonly programData: string;
  readonly tempDir: string;
  readonly installDir?: string;
  readonly dataDir?: string;
  exists(targetPath: string): boolean;
  readdir(targetPath: string): string[];
  stat(targetPath: string): InventoryFileStat | null;
  sizeOf(targetPath: string): number | null;
  exec(
    command: string,
    args: readonly string[],
    options?: { timeoutMs?: number },
  ): Promise<InventoryExecResult>;
}

export interface CreateInventoryEnvironmentOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly appData?: string;
  readonly localAppData?: string;
  readonly programData?: string;
  readonly tempDir?: string;
  readonly installDir?: string;
  readonly dataDir?: string;
  readonly exec?: InventoryEnvironment['exec'];
}

export function createDefaultInventoryEnvironment(
  options: CreateInventoryEnvironmentOptions = {},
): InventoryEnvironment {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const appData =
    options.appData ??
    process.env.APPDATA ??
    path.join(homeDir, 'AppData', 'Roaming');
  const localAppData =
    options.localAppData ??
    process.env.LOCALAPPDATA ??
    path.join(homeDir, 'AppData', 'Local');
  const programData = options.programData ?? process.env.PROGRAMDATA ?? 'C:\\ProgramData';
  const tempDir = options.tempDir ?? os.tmpdir();
  const installDir =
    options.installDir ??
    (platform === 'win32'
      ? path.join(localAppData, 'Programs', 'Sanctum Desktop')
      : path.join(homeDir, 'sanctum-desktop'));

  const run: InventoryEnvironment['exec'] =
    options.exec ??
    ((command, args, execOptions) =>
      new Promise((resolve) => {
        execFile(
          command,
          [...args],
          {
            timeout: execOptions?.timeoutMs ?? 10_000,
            windowsHide: true,
            maxBuffer: 8 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            const exitCode =
              error && typeof (error as NodeJS.ErrnoException & { code?: number }).code === 'number'
                ? Number((error as NodeJS.ErrnoException & { code?: number }).code)
                : error
                  ? 1
                  : 0;
            resolve({
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? ''),
              exitCode,
            });
          },
        );
      }));

  return {
    platform,
    currentPid: process.pid,
    homeDir,
    appData,
    localAppData,
    programData,
    tempDir,
    installDir,
    dataDir: options.dataDir,
    exists: (targetPath) => {
      try {
        return requireExists(targetPath);
      } catch {
        return false;
      }
    },
    readdir: (targetPath) => {
      try {
        return requireReaddir(targetPath);
      } catch {
        return [];
      }
    },
    stat: (targetPath) => {
      try {
        return requireStat(targetPath);
      } catch {
        return null;
      }
    },
    sizeOf: (targetPath) => pathSizeBytes(targetPath),
    exec: run,
  };
}

// Kept as tiny wrappers so the default environment is the only place that
// imports filesystem sync APIs indirectly, and fake environments stay trivial.
function requireExists(targetPath: string): boolean {
  return fs.existsSync(targetPath);
}

function requireReaddir(targetPath: string): string[] {
  return fs.readdirSync(targetPath);
}

function requireStat(targetPath: string): InventoryFileStat | null {
  const stat = fs.statSync(targetPath);
  return { isDirectory: stat.isDirectory(), size: stat.size };
}

export interface InventoryScanOptions {
  readonly env?: InventoryEnvironment;
  readonly ledger?: InstallLedger | null;
  readonly manifest?: InstallManifest | null;
  readonly installId?: string;
  readonly now?: () => Date;
  readonly includeContainers?: boolean;
  readonly execTimeoutMs?: number;
}

interface ItemDraft {
  artifactId: string;
  kind: ArtifactKind;
  label: string;
  owner: OwnershipClass;
  path?: string | null;
  registry?: RegistryDescriptor | null;
  container?: ContainerDescriptor | null;
  bytes?: number | null;
  present?: boolean;
  removable?: boolean;
  keepWithKeepData?: boolean;
  sources?: UninstallItemSource[];
  evidence?: string | null;
  reason?: string | null;
  conflict?: string | null;
}

export function itemIdentity(item: Pick<
  UninstallItem,
  'kind' | 'path' | 'registry' | 'container' | 'artifactId'
>): string {
  if (item.path) {
    const normalized = item.path.trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
    return `${item.kind}|path:${normalized}`;
  }
  if (item.registry) {
    const reg = item.registry;
    return `${item.kind}|reg:${reg.hive.toLowerCase()}\\${reg.key.toLowerCase()}${reg.name ? `#${reg.name.toLowerCase()}` : ''}`;
  }
  if (item.container) {
    const container = item.container;
    const target =
      container.name ?? container.id ?? container.volume ?? container.network ?? container.image ?? 'unknown';
    return `${item.kind}|container:${container.engine}|${target.toLowerCase()}`;
  }
  return `${item.kind}|artifact:${item.artifactId}`;
}

function parseJsonLines(text: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object') rows.push(parsed as Record<string, unknown>);
    } catch {
      // Ignore malformed adapter output.
    }
  }
  return rows;
}

function parseJsonValue(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

function asArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is Record<string, unknown> =>
      Boolean(entry) && typeof entry === 'object',
    );
  }
  if (value && typeof value === 'object') return [value as Record<string, unknown>];
  return [];
}

function parseLabelString(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const labels: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    labels[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
  return labels;
}

function parseRegistryValues(output: string): Array<{ name: string; value: string }> {
  const values: Array<{ name: string; value: string }> = [];
  const pattern = /^\s{2,}(.+?)\s+REG_[A-Z_]+\s+(.*)$/;
  for (const line of output.split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (!match) continue;
    values.push({ name: (match[1] ?? '').trim(), value: (match[2] ?? '').trim() });
  }
  return values;
}

const HEX_GUID = '1b2f62e7-56bf-5b8a-b72d-29612fce33b0';

const PS_PROCESSES =
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress';
const PS_LISTENERS =
  'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress';
const PS_PIPES =
  "[System.IO.Directory]::GetFiles('\\\\.\\pipe\\') | Where-Object { $_ -match 'sanctum' } | ForEach-Object { $_ }";
const PS_FIREWALL =
  "Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'Sanctum' } | Select-Object DisplayName | ConvertTo-Json -Compress";

/**
 * reg.exe requires hive and key as ONE argument (`HKCU\Software\...`).
 * Passing them as two arguments fails with "Invalid syntax" (exit 1) on real
 * Windows, which silently disabled every registry check in the scanner.
 * Exported so tests can pin the exact argument shape.
 */
export function regQueryArgs(hive: string, key: string, recursive = false): string[] {
  return ['query', `${hive}\\${key}`, ...(recursive ? ['/s'] : [])];
}

const REG_RUN_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const REG_RUN_ONCE_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
const REG_UNINSTALL_KEY = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${HEX_GUID}`;
const REG_APP_KEY = `Software\\${HEX_GUID}`;

/**
 * Registry keys the scanner attributes to Sanctum by exact GUID even though
 * the key text does not contain "sanctum" (spec/08 §A: A4/A5 are removed via
 * the exact manifest key). The engine uses this to widen its ownership guard
 * without accepting arbitrary keys.
 */
export function isKnownSanctumRegistryKey(key: string): boolean {
  const normalized = key.trim().replace(/\//g, '\\').toLowerCase();
  return normalized === REG_UNINSTALL_KEY.toLowerCase() || normalized === REG_APP_KEY.toLowerCase();
}

export class InventoryScanner {
  private readonly env: InventoryEnvironment;
  private readonly ledger: InstallLedger | null;
  private readonly manifest: InstallManifest | null;
  private readonly now: () => Date;
  private readonly includeContainers: boolean;
  private readonly execTimeoutMs: number;
  private readonly items: UninstallItem[] = [];
  private readonly conflicts: OwnershipConflict[] = [];
  private readonly warnings: string[] = [];
  private installId = 'unregistered';
  private detectedEngines: Array<'docker' | 'podman'> = [];

  constructor(options: InventoryScanOptions = {}) {
    this.env = options.env ?? createDefaultInventoryEnvironment({
      installDir: options.manifest?.installDir,
      dataDir: options.ledger ? path.dirname(options.ledger.ledgerPath) : undefined,
    });
    this.ledger = options.ledger ?? null;
    this.manifest =
      options.manifest ??
      readInstallManifest(this.env.installDir) ??
      null;
    this.now = options.now ?? (() => new Date());
    this.includeContainers = options.includeContainers ?? true;
    this.execTimeoutMs = options.execTimeoutMs ?? 10_000;
    this.installId =
      options.installId ??
      this.ledger?.installId ??
      this.manifest?.installId ??
      'unregistered';
  }

  public async scan(): Promise<UninstallInventory> {
    this.items.length = 0;
    this.conflicts.length = 0;
    this.warnings.length = 0;
    this.execCache.clear();

    await this.primeExecResults();

    this.scanInstallerArtifacts();
    this.scanRuntimeData();
    this.scanTempArtifacts();
    this.scanShellIntegration();
    this.scanProcesses();
    this.scanContainers();
    this.scanModelsAndComponents();
    this.scanCredentials();
    this.scanOtherApplications();
    this.mergeLedger();

    this.deduplicate();
    this.attachOwnershipConflicts();

    const totals = this.computeTotals();
    return {
      v: 1,
      scannedAt: this.now().toISOString(),
      platform: this.env.platform,
      installId: this.installId === 'unregistered' ? null : this.installId,
      items: [...this.items],
      conflicts: [...this.conflicts],
      totals,
      warnings: [...this.warnings],
    };
  }

  // ---------------------------------------------------------------------------
  // A. Installer-created artifacts
  // ---------------------------------------------------------------------------

  private scanInstallerArtifacts(): void {
    const installDir = this.manifest?.installDir ?? this.env.installDir;
    if (installDir) {
      this.addPathItem({
        artifactId: 'A1',
        kind: 'install_dir',
        label: 'Sanctum app files',
        owner: 'sanctum',
        path: installDir,
        removable: true,
        sources: this.manifest ? ['scan', 'manifest'] : ['scan'],
        evidence: 'install directory',
      });
    }

    const desktopShortcut = path.join(this.env.homeDir, 'Desktop', 'Sanctum Desktop.lnk');
    const startMenuShortcut = path.join(
      this.env.appData,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Sanctum Desktop.lnk',
    );
    const startupShortcut = path.join(
      this.env.appData,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Startup',
      'Sanctum Desktop.lnk',
    );
    this.addPathItem({
      artifactId: 'A2',
      kind: 'shortcut',
      label: 'Desktop shortcut',
      owner: 'sanctum',
      path: desktopShortcut,
      removable: true,
    });
    this.addPathItem({
      artifactId: 'A3',
      kind: 'shortcut',
      label: 'Start Menu shortcut',
      owner: 'sanctum',
      path: startMenuShortcut,
      removable: true,
    });
    this.addPathItem({
      artifactId: 'C2',
      kind: 'shortcut',
      label: 'Startup folder shortcut',
      owner: 'sanctum',
      path: startupShortcut,
      removable: true,
    });

    const uninstallKey = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${HEX_GUID}`;
    const appKey = `Software\\${HEX_GUID}`;
    this.addRegistryKeyItem({
      artifactId: 'A4',
      label: 'Apps & features entry',
      registry: { hive: 'HKCU', key: uninstallKey },
    });
    this.addRegistryKeyItem({
      artifactId: 'A5',
      label: 'Sanctum app registry key',
      registry: { hive: 'HKCU', key: appKey },
    });

    const updaterDir = path.join(this.env.localAppData, '@sanctumdesktop-updater');
    if (this.env.exists(updaterDir)) {
      const entries = this.env.readdir(updaterDir);
      // The folder name itself is Sanctum-scoped; any installer exe inside it
      // (known Setup name, or the generic `installer.exe` electron-updater
      // downloads) proves ownership. Non-exe contents stay review-only.
      const recognized = entries.some(
        (entry) => /^SanctumDesktop-Setup-.*\.exe$/i.test(entry) || /\.exe$/i.test(entry),
      );
      this.addPathItem({
        artifactId: 'A6',
        kind: 'cache',
        label: 'Installer download cache',
        owner: 'sanctum',
        path: updaterDir,
        removable: recognized,
        reason: recognized
          ? 'Installer cache left by Sanctum'
          : 'Unrecognized files; review before removing',
        conflict: recognized ? null : 'Cache contents did not match the Sanctum installer name.',
      });
    }
  }

  // ---------------------------------------------------------------------------
  // B. Runtime data, caches, logs and crash dumps
  // ---------------------------------------------------------------------------

  private scanRuntimeData(): void {
    const dataDir = this.env.dataDir ??
      (this.ledger
        ? path.dirname(this.ledger.ledgerPath)
        : path.join(this.env.appData, SANCTUM_DATA_DIR_NAME));

    this.addPathItem({
      artifactId: 'B1',
      kind: 'directory',
      label: 'Bots, chats, memory & vault',
      owner: 'sanctum',
      path: dataDir,
      removable: true,
      keepWithKeepData: true,
      evidence: 'Sanctum data folder',
    });
    const marker = readOwnershipMarker(dataDir);
    if (marker) {
      this.replaceEvidence('B1', `ownership marker (${marker.installId.slice(0, 8)}…)`);
    }

    // B13: pre-consolidation data root. After first-run migration this folder
    // is normally gone; if the app was uninstalled before ever launching the
    // new version, it still holds the user's database and delete-all must
    // remove it (with the data group, like B1).
    this.addPathItem({
      artifactId: 'B13',
      kind: 'directory',
      label: 'Older Sanctum data folder',
      owner: 'sanctum',
      path: path.join(this.env.appData, SANCTUM_LEGACY_DATA_DIR_NAME),
      removable: true,
      keepWithKeepData: true,
      evidence: 'Pre-.sanctum data folder',
    });

    // Electron profiles by the names Sanctum has actually used: the pinned
    // `.sanctum\profile` (current), `Sanctum Desktop` (packaged productName),
    // and `@sanctum\desktop` (unpacked runs, app name from package.json).
    // A ledger-recorded userData path (including generic dev `Electron`) is
    // merged in from the ledger and allowed as a root by the engine.
    const profileDirs = [
      path.join(this.env.appData, SANCTUM_DATA_DIR_NAME, SANCTUM_ELECTRON_PROFILE_DIR_NAME),
      path.join(this.env.appData, 'Sanctum Desktop'),
      path.join(this.env.appData, '@sanctum', 'desktop'),
    ];
    for (const userDataDir of profileDirs) {
      this.addPathItem({
        artifactId: 'B2',
        kind: 'directory',
        label: 'App profile (window & local storage)',
        owner: 'sanctum',
        path: userDataDir,
        removable: true,
        keepWithKeepData: true,
      });
      this.addPathItem({
        artifactId: 'B3',
        kind: 'log',
        label: 'App logs',
        owner: 'sanctum',
        path: path.join(userDataDir, 'logs'),
        removable: true,
        keepWithKeepData: true,
      });
    }
    const crashpadDirs = [
      path.join(this.env.localAppData, 'Sanctum Desktop', 'Crashpad'),
      path.join(this.env.localAppData, '@sanctum', 'desktop', 'Crashpad'),
      path.join(this.env.appData, 'Sanctum Desktop', 'Crashpad'),
      path.join(this.env.appData, '@sanctum', 'desktop', 'Crashpad'),
      path.join(dataDir, SANCTUM_ELECTRON_PROFILE_DIR_NAME, 'Crashpad'),
    ];
    for (const crashpadDir of crashpadDirs) {
      this.addPathItem({
        artifactId: 'B4',
        kind: 'crash_dump',
        label: 'Crash reports',
        owner: 'sanctum',
        path: crashpadDir,
        removable: true,
        keepWithKeepData: true,
      });
    }

    const cacheCandidates: string[] = [];
    for (const base of [
      path.join(this.env.localAppData, 'Sanctum Desktop'),
      path.join(this.env.appData, 'Sanctum Desktop'),
      path.join(this.env.localAppData, '@sanctum', 'desktop'),
      path.join(this.env.appData, '@sanctum', 'desktop'),
    ]) {
      for (const sub of ['Cache', 'Code Cache', 'GPUCache', 'ShaderCache']) {
        cacheCandidates.push(path.join(base, sub));
      }
    }
    for (const candidate of cacheCandidates) {
      this.addPathItem({
        artifactId: 'B5',
        kind: 'cache',
        label: 'App caches',
        owner: 'sanctum',
        path: candidate,
        removable: true,
      });
    }

    const werQueue = path.join(
      this.env.localAppData,
      'Microsoft',
      'Windows',
      'WER',
      'ReportQueue',
    );
    for (const entry of this.env.readdir(werQueue)) {
      if (!/^AppCrash_Sanctum/i.test(entry)) continue;
      this.addPathItem({
        artifactId: 'B8',
        kind: 'crash_dump',
        label: 'Windows crash report',
        owner: 'sanctum',
        path: path.join(werQueue, entry),
        removable: true,
        evidence: 'Windows Error Reporting queue',
      });
    }
    const werArchive = path.join(
      this.env.programData,
      'Microsoft',
      'Windows',
      'WER',
      'ReportArchive',
    );
    for (const entry of this.env.readdir(werArchive)) {
      if (!/^AppCrash_Sanctum/i.test(entry)) continue;
      this.addPathItem({
        artifactId: 'B8',
        kind: 'crash_dump',
        label: 'Windows crash archive',
        owner: 'sanctum',
        path: path.join(werArchive, entry),
        removable: true,
        evidence: 'Windows Error Reporting archive',
        reason: 'May require administrator',
      });
    }

    this.addPathItem({
      artifactId: 'B9',
      kind: 'directory',
      label: 'ProgramData folder',
      owner: 'sanctum',
      path: path.join(this.env.programData, 'SanctumDesktop'),
      removable: true,
    });

    const legacySanctumData = path.join(this.env.appData, 'Sanctum');
    this.addPathItem({
      artifactId: 'B12',
      kind: 'directory',
      label: 'Older Sanctum data used for migration',
      owner: 'user',
      path: legacySanctumData,
      removable: false,
      reason: 'Your data from an older Sanctum install — never deleted',
    });
  }

  private scanTempArtifacts(): void {
    for (const entry of this.env.readdir(this.env.tempDir)) {
      if (!/^sanctum-/i.test(entry)) continue;
      const target = path.join(this.env.tempDir, entry);
      this.addPathItem({
        artifactId: 'B6',
        kind: 'temp',
        label: 'Temporary working folder',
        owner: 'sanctum',
        path: target,
        removable: true,
        evidence: 'sanctum-* in the temp folder',
      });
    }
    for (const entry of this.env.readdir(this.env.tempDir)) {
      if (!/^(ns.*\.tmp|~nsu.*\.tmp)$/i.test(entry)) continue;
      this.addPathItem({
        artifactId: 'A7',
        kind: 'temp',
        label: 'Installer temporary file',
        owner: 'sanctum',
        path: path.join(this.env.tempDir, entry),
        removable: true,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // C. Autostart and shell integration
  // ---------------------------------------------------------------------------

  private scanShellIntegration(): void {
    const runKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const runOutput = this.regQuery('HKCU', runKey);
    const installDir = (this.manifest?.installDir ?? this.env.installDir ?? '').toLowerCase();
    const exePath = (this.manifest?.exePath ?? '').toLowerCase();
    for (const value of parseRegistryValues(runOutput)) {
      const name = value.name;
      const data = value.value.toLowerCase();
      const nameMatches = name.startsWith('electron.app.');
      const targetMatches =
        (installDir && data.includes(installDir)) || (exePath && data.includes(exePath));
      if (!nameMatches && !/sanctum/i.test(name)) continue;
      const owned = nameMatches && (targetMatches || /sanctum/i.test(data));
      if (!owned) continue;
      this.addRegistryValueItem({
        artifactId: 'C1',
        label: 'Start with Windows',
        registry: { hive: 'HKCU', key: runKey, name },
        removable: true,
        conflict: targetMatches
          ? null
          : 'Startup entry points to a folder that no longer exists.',
      });
    }

    // Orphaned cleanup resume entries (T-33): the uninstall engine schedules
    // `SanctumCleanup-<jobId>` under RunOnce so locked files are removed at the
    // next logon. If the app was hand-deleted before the job ran, the entry is
    // leftover Sanctum state and is reported as removable.
    const runOnceOutput = this.regQuery('HKCU', REG_RUN_ONCE_KEY);
    for (const value of parseRegistryValues(runOnceOutput)) {
      const name = value.name;
      const data = value.value.toLowerCase();
      const isCleanupJob = /^SanctumCleanup-/i.test(name);
      if (!isCleanupJob && !/sanctum/i.test(name) && !/sanctum/i.test(data)) continue;
      this.addRegistryValueItem({
        artifactId: 'C11',
        label: 'Cleanup resume entry',
        registry: { hive: 'HKCU', key: REG_RUN_ONCE_KEY, name },
        removable: true,
        conflict: isCleanupJob
          ? null
          : 'RunOnce entry mentions Sanctum; review before removing.',
      });
    }

    const uninstallDisplayOutput = this.regQuery('HKCU', REG_UNINSTALL_KEY);
    if (uninstallDisplayOutput) {
      this.replaceEvidence('A4', 'Apps & features entry found');
    }

    for (const protocol of ['sanctum-desktop', 'sanctum']) {
      const key = `Software\\Classes\\${protocol}`;
      if (this.regKeyExists('HKCU', key)) {
        this.addRegistryKeyItem({
          artifactId: 'C5',
          label: 'Sanctum link handler',
          registry: { hive: 'HKCU', key },
        });
      }
    }

    const aumidRoot = 'Software\\Classes\\AppUserModelId';
    for (const sub of this.regSubKeys('HKCU', aumidRoot)) {
      if (!/sanctum/i.test(sub)) continue;
      this.addRegistryKeyItem(
        {
          artifactId: 'C6',
          label: 'Notification identity',
          registry: { hive: 'HKCU', key: `${aumidRoot}\\${sub}` },
        },
        true,
      );
    }

    if (this.env.platform === 'win32') {
      this.scanScheduledTasks();
      this.scanFirewallRules();
      this.scanNamedPipes();
    }
  }

  private scanScheduledTasks(): void {
    const output = this.execSync('schtasks.exe', ['/Query', '/FO', 'CSV', '/NH']);    if (!output) return;
    for (const line of output.split(/\r?\n/)) {
      if (!/sanctum/i.test(line)) continue;
      const name = line.split('","')[0]?.replace(/^"/, '').trim();
      if (!name) continue;
      this.items.push(
        this.buildItem({
          artifactId: 'C3',
          kind: 'scheduled_task',
          label: 'Scheduled task',
          owner: 'sanctum',
          present: true,
          // Spec/08 §C: scheduled tasks are detect-only; the engine never
          // deletes them (the user can remove them in Task Scheduler).
          removable: false,
          path: name,
          evidence: 'Task name contains Sanctum',
          reason: 'Reported only — remove in Task Scheduler if you want it gone',
        }),
      );
    }
  }

  private scanFirewallRules(): void {
    const output = this.execSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      PS_FIREWALL,
    ]);
    if (!output) return;
    for (const row of asArray(parseJsonValue(output))) {
      const name = typeof row.DisplayName === 'string' ? row.DisplayName : '';
      if (!name) continue;
      this.items.push(
        this.buildItem({
          artifactId: 'C7',
          kind: 'firewall_rule',
          label: 'Windows Firewall rule',
          owner: 'sanctum',
          present: true,
          removable: true,
          path: name,
          reason: 'May require administrator',
        }),
      );
    }
  }

  private scanNamedPipes(): void {
    const output = this.execSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      PS_PIPES,
    ]);
    if (!output) return;
    for (const line of output.split(/\r?\n/)) {
      const pipe = line.trim();
      if (!pipe || !/sanctum/i.test(pipe)) continue;
      this.items.push(
        this.buildItem({
          artifactId: 'B7',
          kind: 'named_pipe',
          label: 'Daemon named pipe',
          owner: 'sanctum',
          present: true,
          removable: true,
          path: pipe,
          evidence: 'Live named pipe owned by the daemon',
        }),
      );
    }
  }

  // ---------------------------------------------------------------------------
  // D. Processes, listeners and container resources
  // ---------------------------------------------------------------------------

  private scanProcesses(): void {
    const processItems = this.scanWindowsProcesses();
    for (const item of processItems) this.items.push(item);
  }

  private scanWindowsProcesses(): UninstallItem[] {
    if (this.env.platform !== 'win32') return [];
    const output = this.execSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      PS_PROCESSES,
    ]);
    if (!output) return [];
    const installDir = (this.manifest?.installDir ?? this.env.installDir ?? '').toLowerCase();
    const daemonMarker = 'apps\\daemon\\dist\\cli.js';
    const rows = asArray(parseJsonValue(output));
    const items: UninstallItem[] = [];
    const sanctumPids = new Set<number>();
    for (const row of rows) {
      const pid = typeof row.ProcessId === 'number' ? row.ProcessId : Number(row.ProcessId);
      const imagePath = typeof row.ExecutablePath === 'string' ? row.ExecutablePath : '';
      const commandLine = typeof row.CommandLine === 'string' ? row.CommandLine : '';
      const haystack = `${imagePath} ${commandLine}`.toLowerCase();
      // The running uninstaller lives inside the install dir in shell-managed
      // mode; matching it as a Sanctum process made the engine kill itself.
      // Its NSIS parent (the uninstaller stub that launched us via nsExec)
      // matches the install-dir test too — killing it aborts the section
      // before the shell can remove the install dir. Exclude both.
      const ownPid = this.env.currentPid ?? process.pid;
      const parentPid = row.ParentProcessId;
      if (pid === ownPid) continue;
      if (typeof parentPid === 'number' && parentPid === ownPid) continue;
      if (typeof parentPid === 'string' && Number(parentPid) === ownPid) continue;
      const isApp = Boolean(installDir && haystack.includes(installDir));
      const isDaemon =
        haystack.includes(daemonMarker) ||
        (haystack.includes('sanctum_data_dir') && haystack.includes('sanctum'));
      if (!isApp && !isDaemon) continue;
      if (Number.isFinite(pid)) sanctumPids.add(pid);
      items.push(
        this.buildItem({
          artifactId: isDaemon ? 'D2' : 'D1',
          kind: 'process',
          label: isDaemon ? 'Background daemon' : 'Sanctum process',
          owner: 'sanctum',
          present: true,
          removable: true,
          path: imagePath || `pid:${pid}`,
          evidence: `PID ${pid}`,
        }),
      );
    }

    const listenerOutput = this.execSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      PS_LISTENERS,
    ]);
    if (listenerOutput) {
      for (const row of asArray(parseJsonValue(listenerOutput))) {
        const pid = Number(row.OwningProcess);
        if (!Number.isFinite(pid) || !sanctumPids.has(pid)) continue;
        const address = typeof row.LocalAddress === 'string' ? row.LocalAddress : '127.0.0.1';
        const port = Number(row.LocalPort);
        if (!Number.isFinite(port)) continue;
        items.push(
          this.buildItem({
            artifactId: 'D4',
            kind: 'listener',
            label: 'Local port',
            owner: 'sanctum',
            present: true,
            removable: true,
            path: `${address}:${port}`,
            evidence: `Owned by PID ${pid}`,
          }),
        );
      }
    }
    return items;
  }

  private scanContainers(): void {
    if (!this.includeContainers) return;
    const engines = this.detectContainerEngines();
    if (engines.length === 0) {
      this.warnings.push('Docker and Podman were not available; container resources were not scanned.');
      return;
    }
    const ledgerImageOwnership = this.ledger ? this.ledgerImageOwnership() : new Map<string, 'sanctum' | 'preexisting'>();

    for (const engine of engines) {
      const containers = parseJsonLines(
        this.execSync(engine, ['ps', '-a', '--format', '{{json .}}']) ?? '',
      );
      const knownBotContainers = new Set<string>();
      for (const row of containers) {
        const name = typeof row.Names === 'string' ? row.Names : typeof row.Name === 'string' ? row.Name : '';
        const image = typeof row.Image === 'string' ? row.Image : '';
        if (!name) continue;
        const labels = parseLabelString(row.Labels);
        const descriptorLabels = labels;
        const managed = labels[SANCTUM_LABEL_MANAGED] === 'true';
        const labelInstallId = labels[SANCTUM_LABEL_INSTALL_ID];
        const isCompanion = name === 'sanctum-searxng' || name === 'sanctum-firecrawl';
        const isBot = /^sanctum-bot-[a-z0-9_-]+$/i.test(name);
        if (!managed && !isCompanion && !isBot) continue;

        if (managed && labelInstallId && labelInstallId !== this.installId) {
          this.conflicts.push({
            artifactId: 'D7',
            identity: `container:${engine}|${name}`,
            message: `Container "${name}" belongs to a different Sanctum install id.`,
            severity: 'warning',
          });
          continue;
        }
        if (isBot) knownBotContainers.add(name);
        const legacyUnlabeled = !managed;
        this.items.push(
          this.buildItem({
            artifactId: isCompanion ? 'D9' : 'D7',
            kind: 'container',
            label: isCompanion ? 'Companion container' : 'Bot sandbox container',
            owner: 'sanctum',
            present: true,
            removable: true,
            container: {
              engine,
              name,
              image,
              labels: descriptorLabels,
            },
            conflict: legacyUnlabeled
              ? 'Created before ownership labels were added; matched by exact name and image.'
              : null,
            evidence: managed ? 'Ownership label' : 'Exact name + expected image',
          }),
        );
      }

      const volumes = parseJsonLines(
        this.execSync(engine, ['volume', 'ls', '--format', '{{json .}}']) ?? '',
      );
      for (const row of volumes) {
        const name = typeof row.Name === 'string' ? row.Name : '';
        if (!name) continue;
        const labels = parseLabelString(row.Labels);
        const managed = labels[SANCTUM_LABEL_MANAGED] === 'true';
        const labelInstallId = labels[SANCTUM_LABEL_INSTALL_ID];
        const isBotVolume = /^sanctum-bot-[a-z0-9_-]+$/i.test(name);
        if (!managed && !isBotVolume) continue;
        if (managed && labelInstallId && labelInstallId !== this.installId) continue;
        this.items.push(
          this.buildItem({
            artifactId: 'D8',
            kind: 'volume',
            label: 'Bot workspace volume',
            owner: 'sanctum',
            present: true,
            removable: true,
            keepWithKeepData: true,
            // The engine reads `container.volume` for D8; `name` alone made
            // every real volume "missing or invalid" at plan time.
            container: { engine, name, volume: name, labels },
            conflict: managed ? null : 'Matched by exact bot volume name.',
          }),
        );
      }

      const images = parseJsonLines(
        this.execSync(engine, ['images', '--format', '{{json .}}']) ?? '',
      );
      for (const row of images) {
        const repository = typeof row.Repository === 'string' ? row.Repository : '';
        const tag = typeof row.Tag === 'string' && row.Tag !== '<none>' ? row.Tag : 'latest';
        if (!repository || repository === '<none>') continue;
        const reference = `${repository}:${tag}`;
        const labels = parseLabelString(row.Labels);
        const managed = labels[SANCTUM_LABEL_MANAGED] === 'true';
        const builtBySanctum = /^sanctum-/i.test(repository);
        const ledgerOwner = ledgerImageOwnership.get(reference.toLowerCase());
        if (!managed && !builtBySanctum && ledgerOwner !== 'sanctum') continue;
        const owner: OwnershipClass =
          ledgerOwner === 'preexisting' ? 'preexisting' : 'sanctum';
        if (owner === 'preexisting') continue;
        this.items.push(
          this.buildItem({
            artifactId: builtBySanctum ? 'D10' : 'E5',
            kind: 'image',
            label: builtBySanctum ? 'Sanctum-built image' : 'Companion image',
            owner: 'sanctum',
            present: true,
            removable: true,
            container: { engine, name: reference, image: reference, labels },
            conflict:
              managed || ledgerOwner === 'sanctum'
                ? null
                : 'Matched by Sanctum image name; no ownership label.',
          }),
        );
      }

      // Networks are only removed when an ownership label proves Sanctum made them.
      const networks = parseJsonLines(
        this.execSync(engine, ['network', 'ls', '--format', '{{json .}}']) ?? '',
      );
      for (const row of networks) {
        const name = typeof row.Name === 'string' ? row.Name : '';
        if (!name) continue;
        const labels = parseLabelString(row.Labels);
        if (labels[SANCTUM_LABEL_MANAGED] !== 'true') continue;
        this.items.push(
          this.buildItem({
            artifactId: 'D11',
            kind: 'network',
            label: 'Sanctum network',
            owner: 'sanctum',
            present: true,
            removable: true,
            container: { engine, name, labels },
          }),
        );
      }
    }
  }

  private detectContainerEngines(): Array<'docker' | 'podman'> {
    return this.detectedEngines;
  }

  private ledgerImageOwnership(): Map<string, 'sanctum' | 'preexisting'> {
    const result = new Map<string, 'sanctum' | 'preexisting'>();
    if (!this.ledger) return result;
    for (const event of this.ledger.readOwnedEvents()) {
      if (event.kind !== 'image' || !event.container?.image) continue;
      const reference = event.container.image.toLowerCase();
      if (event.action === 'delete') {
        result.delete(reference);
        continue;
      }
      result.set(reference, event.owner === 'preexisting' ? 'preexisting' : 'sanctum');
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // E. Models, components and developer artifacts
  // ---------------------------------------------------------------------------

  private scanModelsAndComponents(): void {
    if (this.env.platform === 'win32') {
      const wslOutput = this.execSync('wsl.exe', ['-l', '-v']);
      if (wslOutput) {
        const cleaned = wslOutput.replace(/\0/g, '');
        for (const line of cleaned.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || /^NAME\s+STATE\s+VERSION/i.test(trimmed)) continue;
          const name = trimmed.replace(/^\*\s*/, '').split(/\s+/)[0];
          if (!name) continue;
          this.items.push(
            this.buildItem({
              artifactId: 'D6',
              kind: 'wsl_distro',
              label: 'WSL distro (kept)',
              owner: 'preexisting',
              present: true,
              removable: false,
              path: name,
              reason: 'Installed on this PC before Sanctum — never removed',
            }),
          );
        }
      }
    }

    const ollamaOutput = this.execSync('ollama', ['list']);
    if (ollamaOutput) {
      for (const line of ollamaOutput.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || /^NAME\s+ID\s+SIZE/i.test(trimmed)) continue;
        const name = trimmed.split(/\s+/)[0];
        if (!name) continue;
        this.items.push(
          this.buildItem({
            artifactId: 'E1',
            kind: 'model',
            label: 'Ollama model (kept)',
            owner: 'preexisting',
            present: true,
            removable: false,
            path: name,
            reason: 'Sanctum did not download this model — kept',
          }),
        );
      }
    }

    const lmStudioDir = path.join(this.env.homeDir, '.lmstudio', 'models');
    if (this.env.exists(lmStudioDir)) {
      this.items.push(
        this.buildItem({
          artifactId: 'E2',
          kind: 'model',
          label: 'LM Studio models (kept)',
          owner: 'preexisting',
          present: true,
          removable: false,
          path: lmStudioDir,
          reason: 'LM Studio is installed on this PC — kept',
        }),
      );
    }

    const playwrightDir = path.join(this.env.localAppData, 'ms-playwright');
    if (this.env.exists(playwrightDir)) {
      const owned = this.hasLedgerEntry('component', playwrightDir);
      this.items.push(
        this.buildItem({
          artifactId: 'E3',
          kind: 'component',
          label: 'Playwright browser files',
          owner: owned ? 'sanctum' : 'preexisting',
          present: true,
          removable: owned,
          path: playwrightDir,
          reason: owned ? null : 'Installed before Sanctum — kept',
        }),
      );
    }

    // 1Password is only used through its CLI; never touch its data.
    const onePasswordDir = path.join(this.env.localAppData, '1Password');
    if (this.env.exists(onePasswordDir)) {
      this.items.push(
        this.buildItem({
          artifactId: 'F4',
          kind: 'credential',
          label: '1Password (kept)',
          owner: 'preexisting',
          present: true,
          removable: false,
          path: onePasswordDir,
          reason: 'Managed by 1Password — never touched',
        }),
      );
    }
  }

  private scanCredentials(): void {
    if (this.env.platform !== 'win32') return;
    const output = this.execSync('cmdkey.exe', ['/list']);
    if (!output) return;
    for (const line of output.split(/\r?\n/)) {
      const match = /Target:\s*(.+)$/i.exec(line.trim());
      if (!match) continue;
      const target = (match[1] ?? '').trim();
      if (!/sanctum/i.test(target)) continue;
      this.items.push(
        this.buildItem({
          artifactId: 'F2',
          kind: 'credential',
          label: 'Credential Manager entry',
          owner: 'sanctum',
          present: true,
          removable: true,
          path: target,
        }),
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Other applications that must never be confused with Sanctum
  // ---------------------------------------------------------------------------

  private scanOtherApplications(): void {
    const legacyInstall = path.join(this.env.localAppData, 'Programs', 'Sanctum');
    this.addPathItem({
      artifactId: 'E7',
      kind: 'install_dir',
      label: 'Older Sanctum desktop app (kept)',
      owner: 'preexisting',
      path: legacyInstall,
      removable: false,
      reason: 'Older Sanctum product — remove it from Apps & features or choose it explicitly',
    });

    const sourceRepo = path.join(this.env.homeDir, 'Desktop', 'Sanctum');
    if (this.env.exists(sourceRepo)) {
      this.items.push(
        this.buildItem({
          artifactId: 'E8',
          kind: 'directory',
          label: 'Sanctum source folder (kept)',
          owner: 'user',
          present: true,
          removable: false,
          path: sourceRepo,
          reason: 'Your source folder — never touched',
        }),
      );
    }

    const dpapiKeys = path.join(this.env.appData, 'Microsoft', 'Protect');
    if (this.env.exists(dpapiKeys)) {
      this.items.push(
        this.buildItem({
          artifactId: 'F3',
          kind: 'directory',
          label: 'Windows encryption keys (kept)',
          owner: 'windows',
          present: true,
          removable: false,
          path: dpapiKeys,
          reason: 'Shared by Windows and other apps — never deleted',
        }),
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Ledger merge and conflict reporting
  // ---------------------------------------------------------------------------

  private mergeLedger(): void {
    if (!this.ledger) return;
    const read = this.ledger.readAll();
    this.conflicts.push(...read.conflicts);
    this.warnings.push(...read.warnings);

    const byIdentity = new Map<string, UninstallItem>();
    for (const item of this.items) {
      byIdentity.set(itemIdentity(item), item);
    }

    for (const event of read.events) {
      if (event.installId !== this.ledger.installId) continue;
      if (event.action === 'delete') {
        const identity = itemIdentity({
          artifactId: '',
          kind: event.kind,
          path: event.path ?? null,
          registry: event.registry ?? null,
          container: event.container ?? null,
        });
        const existing = byIdentity.get(identity);
        if (existing) existing.present = false;
        continue;
      }
      if (event.owner !== 'sanctum' && event.action !== 'conflict') {
        // User/preexisting/Windows items are recorded so the checklist can show
        // them under "Kept (yours)" with a reason.
        const identity = itemIdentity({
          artifactId: '',
          kind: event.kind,
          path: event.path ?? null,
          registry: event.registry ?? null,
          container: event.container ?? null,
        });
        if (byIdentity.has(identity)) continue;
        const present = event.path ? this.env.exists(event.path) : true;
        const keptReason =
          event.owner === 'user'
            ? 'Yours — never deleted'
            : event.owner === 'preexisting'
              ? 'Installed on this PC before Sanctum — kept'
              : 'Managed by Windows — not changed';
        const keptItem = this.buildItem({
          artifactId: this.artifactIdForKind(event.kind),
          kind: event.kind,
          label: this.labelForKind(event.kind),
          owner: event.owner,
          path: event.path ?? null,
          registry: event.registry ?? null,
          container: event.container ?? null,
          bytes: event.bytes ?? null,
          present,
          removable: false,
          keepWithKeepData: event.kind === 'volume',
          sources: ['ledger'],
          evidence: 'Install ledger',
          reason: keptReason,
        });
        this.items.push(keptItem);
        byIdentity.set(identity, keptItem);
        continue;
      }

      const identity = itemIdentity({
        artifactId: '',
        kind: event.kind,
        path: event.path ?? null,
        registry: event.registry ?? null,
        container: event.container ?? null,
      });
      const existing = byIdentity.get(identity);
      if (existing) {
        if (!existing.sources.includes('ledger')) existing.sources.push('ledger');
        existing.conflict = existing.owner === 'sanctum' ? existing.conflict : null;
        if (event.path && !this.env.exists(event.path)) {
          existing.present = false;
          this.conflicts.push({
            artifactId: existing.artifactId,
            identity,
            message: `Recorded in the install ledger but not found on this PC: ${event.path}`,
            severity: 'info',
          });
        }
        continue;
      }

      const present = event.path ? this.env.exists(event.path) : true;
      const item = this.buildItem({
        artifactId: this.artifactIdForKind(event.kind),
        kind: event.kind,
        label: this.labelForKind(event.kind),
        owner: event.owner,
        path: event.path ?? null,
        registry: event.registry ?? null,
        container: event.container ?? null,
        bytes: event.bytes ?? null,
        present,
        removable: event.owner === 'sanctum',
        keepWithKeepData: event.kind === 'volume',
        sources: ['ledger'],
        evidence: 'Install ledger',
      });
      this.items.push(item);
      byIdentity.set(identity, item);
      if (!present) {
        this.conflicts.push({
          artifactId: item.artifactId,
          identity,
          message: `Recorded in the install ledger but not found on this PC: ${event.path ?? identity}`,
          severity: 'info',
        });
      }
    }
  }

  private attachOwnershipConflicts(): void {
    if (!this.ledger) {
      return;
    }
    const ownedKeys = new Set(
      this.ledger
        .readOwnedEvents()
        .filter((event) => event.action !== 'delete')
        .map((event) =>
          itemIdentity({
            artifactId: '',
            kind: event.kind,
            path: event.path ?? null,
            registry: event.registry ?? null,
            container: event.container ?? null,
          }),
        ),
    );
    for (const item of this.items) {
      if (item.owner !== 'sanctum' || !item.present) continue;
      const identity = itemIdentity(item);
      if (ownedKeys.has(identity)) continue;
      if (item.sources.includes('manifest')) continue;
      if (item.conflict) continue;
      this.conflicts.push({
        artifactId: item.artifactId,
        identity,
        message:
          'Found on this PC without an install-ledger ownership record. Review it before removing.',
        severity: 'info',
      });
    }
  }

  private deduplicate(): void {
    const keep = new Map<string, UninstallItem>();
    for (const item of this.items) {
      const identity = itemIdentity(item);
      const existing = keep.get(identity);
      if (!existing) {
        keep.set(identity, item);
        continue;
      }
      // Merge evidence and preserve the more cautious ownership/removal decision.
      const merged: UninstallItem = {
        ...existing,
        owner: existing.owner === 'sanctum' && item.owner !== 'sanctum' ? item.owner : existing.owner,
        present: existing.present || item.present,
        removable: existing.removable && item.removable,
        keepWithKeepData: existing.keepWithKeepData || item.keepWithKeepData,
        bytes: existing.bytes ?? item.bytes,
        sources: [...new Set([...existing.sources, ...item.sources])],
        conflict: existing.conflict ?? item.conflict,
        reason: existing.reason ?? item.reason,
        evidence: existing.evidence ?? item.evidence,
      };
      keep.set(identity, merged);
    }
    this.items.length = 0;
    this.items.push(...keep.values());
  }

  private computeTotals(): UninstallInventory['totals'] {
    const byOwner: Record<string, number> = {
      sanctum: 0,
      preexisting: 0,
      user: 0,
      windows: 0,
    };
    let removableBytes = 0;
    let keptBytes = 0;
    for (const item of this.items) {
      const bytes = item.bytes ?? 0;
      byOwner[item.owner] = (byOwner[item.owner] ?? 0) + bytes;
      if (item.present && item.owner === 'sanctum' && item.removable) {
        removableBytes += bytes;
      } else if (item.present) {
        keptBytes += bytes;
      }
    }
    return { removableBytes, keptBytes, byOwner };
  }

  // ---------------------------------------------------------------------------
  // Item helpers
  // ---------------------------------------------------------------------------

  private buildItem(draft: ItemDraft): UninstallItem {
    return {
      artifactId: draft.artifactId,
      kind: draft.kind,
      label: draft.label,
      owner: draft.owner,
      path: draft.path ?? null,
      registry: draft.registry ?? null,
      container: draft.container ?? null,
      bytes: draft.bytes ?? null,
      present: draft.present ?? true,
      removable: draft.removable ?? draft.owner === 'sanctum',
      keepWithKeepData: draft.keepWithKeepData ?? false,
      sources: draft.sources ?? ['scan'],
      evidence: draft.evidence ?? null,
      reason: draft.reason ?? null,
      conflict: draft.conflict ?? null,
    };
  }

  private addPathItem(draft: Omit<ItemDraft, 'kind' | 'present'> & {
    kind: ArtifactKind;
  }): void {
    const present = this.env.exists(draft.path ?? '');
    const bytes = present && draft.path ? this.env.sizeOf(draft.path) : null;
    this.items.push(
      this.buildItem({
        ...draft,
        present,
        bytes: bytes ?? draft.bytes ?? null,
      }),
    );
  }

  private addRegistryKeyItem(
    draft: {
      artifactId: string;
      label: string;
      registry: RegistryDescriptor;
    },
    // True when the key was just enumerated (e.g. an AppUserModelId subkey
    // from the recursive query): its individual query was never primed, so
    // the cache lookup would wrongly report it absent.
    knownPresent = false,
  ): void {
    const present = knownPresent || this.regKeyExists(draft.registry.hive, draft.registry.key);
    this.items.push(
      this.buildItem({
        artifactId: draft.artifactId,
        kind: 'registry_key',
        label: draft.label,
        owner: 'sanctum',
        registry: draft.registry,
        present,
        removable: true,
      }),
    );
  }

  private addRegistryValueItem(draft: {
    artifactId: string;
    label: string;
    registry: RegistryDescriptor;
    removable: boolean;
    conflict: string | null;
  }): void {
    this.items.push(
      this.buildItem({
        artifactId: draft.artifactId,
        kind: 'registry_value',
        label: draft.label,
        owner: 'sanctum',
        registry: draft.registry,
        present: true,
        removable: draft.removable,
        conflict: draft.conflict,
      }),
    );
  }

  private replaceEvidence(artifactId: string, evidence: string): void {
    for (const item of this.items) {
      if (item.artifactId === artifactId) item.evidence = evidence;
    }
  }

  private hasLedgerEntry(kind: ArtifactKind, targetPath: string): boolean {
    if (!this.ledger) return false;
    const normalized = targetPath.replace(/\//g, '\\').toLowerCase();
    return this.ledger.readOwnedEvents().some(
      (event) =>
        event.kind === kind &&
        typeof event.path === 'string' &&
        event.path.replace(/\//g, '\\').toLowerCase() === normalized,
    );
  }

  private labelForKind(kind: ArtifactKind): string {
    switch (kind) {
      case 'container':
        return 'Sanctum container';
      case 'image':
        return 'Sanctum image';
      case 'volume':
        return 'Sanctum volume';
      case 'network':
        return 'Sanctum network';
      case 'working_folder':
        return 'Working folder';
      case 'backup_export':
        return 'Exported backup';
      case 'component':
        return 'Sanctum component';
      case 'model':
        return 'Model';
      case 'temp':
        return 'Temporary folder';
      default:
        return this.architectureLabelFallback(kind);
    }
  }

  private architectureLabelFallback(kind: ArtifactKind): string {
    return `Sanctum ${kind.replace(/_/g, ' ')}`;
  }

  private artifactIdForKind(kind: ArtifactKind): string {
    switch (kind) {
      case 'container':
        return 'D7';
      case 'image':
        return 'D10';
      case 'volume':
        return 'D8';
      case 'network':
        return 'D11';
      case 'working_folder':
        return 'B10';
      case 'backup_export':
        return 'B11';
      case 'model':
        return 'E1';
      case 'component':
        return 'E3';
      default:
        return 'B1';
    }
  }

  // ---------------------------------------------------------------------------
  // Registry / command helpers
  // ---------------------------------------------------------------------------

  private execCache = new Map<string, string | null>();

  private commandKey(command: string, args: readonly string[]): string {
    return `${command} ${args.join(' ')}`;
  }

  /**
   * Runs every external command the scan needs up front, in parallel, then
   * serves the results synchronously from a cache. This keeps item building
   * simple while never blocking the event loop.
   */
  private async primeExecResults(): Promise<void> {
    const isWindows = this.env.platform === 'win32';
    const commands: Array<[string, string[]]> = [];

    if (isWindows) {
      commands.push(
        ['reg.exe', regQueryArgs('HKCU', REG_RUN_KEY)],
        ['reg.exe', regQueryArgs('HKCU', REG_RUN_ONCE_KEY)],
        ['reg.exe', regQueryArgs('HKCU', REG_UNINSTALL_KEY)],
        ['reg.exe', regQueryArgs('HKCU', REG_APP_KEY)],
        ['reg.exe', regQueryArgs('HKCU', 'Software\\Classes\\sanctum-desktop')],
        ['reg.exe', regQueryArgs('HKCU', 'Software\\Classes\\sanctum')],
        ['reg.exe', regQueryArgs('HKCU', 'Software\\Classes\\AppUserModelId', true)],
        ['schtasks.exe', ['/Query', '/FO', 'CSV', '/NH']],
        ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_FIREWALL]],
        ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_PIPES]],
        ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_PROCESSES]],
        ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_LISTENERS]],
        ['wsl.exe', ['-l', '-v']],
        ['cmdkey.exe', ['/list']],
      );
    }
    commands.push(['ollama', ['list']]);

    await Promise.all(
      commands.map(async ([command, args]) => {
        const result = await this.runCommand(command, args);
        this.execCache.set(this.commandKey(command, args), result);
      }),
    );

    if (!this.includeContainers) return;
    const engines: Array<'docker' | 'podman'> = [];
    for (const engine of ['docker', 'podman'] as const) {
      const version = await this.runCommand(engine, ['version', '--format', '{{.Server.Version}}']);
      this.execCache.set(this.commandKey(engine, ['version', '--format', '{{.Server.Version}}']), version);
      if (version !== null && version.trim().length > 0) engines.push(engine);
    }
    for (const engine of engines) {
      const containerCommands: Array<[string, string[]]> = [
        [engine, ['ps', '-a', '--format', '{{json .}}']],
        [engine, ['volume', 'ls', '--format', '{{json .}}']],
        [engine, ['images', '--format', '{{json .}}']],
        [engine, ['network', 'ls', '--format', '{{json .}}']],
      ];
      await Promise.all(
        containerCommands.map(async ([command, args]) => {
          const result = await this.runCommand(command, args);
          this.execCache.set(this.commandKey(command, args), result);
        }),
      );
    }
    this.detectedEngines = engines;
  }

  private async runCommand(command: string, args: readonly string[]): Promise<string | null> {
    try {
      const result = await this.env.exec(command, args, { timeoutMs: this.execTimeoutMs });
      return result.exitCode === 0 ? result.stdout : null;
    } catch {
      return null;
    }
  }

  private execSync(command: string, args: readonly string[]): string | null {
    const key = this.commandKey(command, args);
    const cached = this.execCache.get(key);
    return cached === undefined ? null : cached;
  }

  private regQuery(hive: string, key: string): string {
    const result = this.execSync('reg.exe', regQueryArgs(hive, key));
    return result ?? '';
  }

  private regKeyExists(hive: string, key: string): boolean {
    const result = this.execSync('reg.exe', regQueryArgs(hive, key));
    return result !== null;
  }

  private regSubKeys(hive: string, key: string): string[] {
    const output = this.execSync('reg.exe', regQueryArgs(hive, key, true)) ?? '';
    const prefix = normalizeRegHive(`${hive}\\${key}`);
    const keys = new Set<string>();
    for (const line of output.split(/\r?\n/)) {
      const normalizedLine = normalizeRegHive(line.trim());
      if (!/^HK(CU|LM|CR)\\/i.test(normalizedLine)) continue;
      if (!normalizedLine.toLowerCase().startsWith(prefix.toLowerCase())) continue;
      const rest = normalizedLine.slice(prefix.length + 1);
      if (!rest || rest.includes('\\')) continue;
      keys.add(rest);
    }
    return [...keys];
  }
}

function normalizeRegHive(value: string): string {
  return value
    .replace(/^HKEY_CURRENT_USER/i, 'HKCU')
    .replace(/^HKEY_LOCAL_MACHINE/i, 'HKLM')
    .replace(/^HKEY_CLASSES_ROOT/i, 'HKCR');
}
