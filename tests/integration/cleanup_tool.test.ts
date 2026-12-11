import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SECURE_WIPE_NOTICE,
  UNINSTALL_EXIT_CANCELLED,
  UNINSTALL_EXIT_PARTIAL,
  UNINSTALL_EXIT_SUCCESS,
  type UninstallInventory,
} from '@sanctum/contracts';
import {
  createDefaultEngineEnvironment,
  type CreateEngineEnvironmentOptions,
  type EngineEnvironment,
  type InventoryExecResult,
} from '@sanctum/core/uninstall';
import { runCli } from '../../apps/uninstaller/src/cli.js';
import { isCleanupPathAllowed } from '../../apps/uninstaller/src/cleanup.js';

/**
 * T-33 acceptance #1: the standalone cleanup tool CLI (sanctum-cleanup.exe).
 *
 * The CLI runs the REAL scanner + engine against a real temporary sandbox
 * (actual files, actual deletion) with a stateful fake OS: `exec` answers
 * registry/docker/wsl/ollama/task queries from fixtures and records every
 * deletion, so a second scan sees exactly what the first run removed. Nothing
 * outside the sandbox is ever read or written, and no real docker/reg/process
 * is ever touched.
 */

const HEX_GUID = '1b2f62e7-56bf-5b8a-b72d-29612fce33b0';
const RUN_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_ONCE_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
const UNINSTALL_KEY = `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${HEX_GUID}`;
const APP_KEY = `Software\\${HEX_GUID}`;

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly appData: string;
  readonly localAppData: string;
  readonly programData: string;
  readonly tempDir: string;
  readonly installDir: string;
  readonly dataDir: string;
}

function createSandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-cleanup-'));
  const home = path.join(root, 'home');
  const appData = path.join(root, 'roaming');
  const localAppData = path.join(root, 'local');
  const programData = path.join(root, 'programdata');
  const tempDir = path.join(root, 'temp');
  const installDir = path.join(localAppData, 'Programs', 'Sanctum Desktop');
  const dataDir = path.join(appData, 'SanctumDesktop');
  // Hand-deleted install: the app directory is intentionally NOT created.
  for (const dir of [home, appData, localAppData, programData, tempDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { root, home, appData, localAppData, programData, tempDir, installDir, dataDir };
}

function write(file: string, content = 'x'): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

/** Paths of every leftover fixture, keyed by what must happen to it. */
interface FixturePaths {
  readonly dataDir: string;
  readonly userDataDir: string;
  readonly localUserDataDir: string;
  readonly tempWorkFolder: string;
  readonly nsisTmp: string;
  readonly unrelatedTmp: string;
  readonly updaterDir: string;
  readonly werQueueItem: string;
  readonly werArchiveItem: string;
  readonly desktopShortcut: string;
  readonly startMenuShortcut: string;
  readonly legacyInstall: string;
  readonly sourceRepo: string;
  readonly legacySanctumData: string;
  readonly dpapiProtect: string;
  readonly lmstudioModels: string;
}

function fixturePaths(s: Sandbox): FixturePaths {
  return {
    dataDir: s.dataDir,
    userDataDir: path.join(s.appData, 'Sanctum Desktop'),
    localUserDataDir: path.join(s.localAppData, 'Sanctum Desktop'),
    tempWorkFolder: path.join(s.tempDir, 'sanctum-wrk-1'),
    nsisTmp: path.join(s.tempDir, 'nsA123.tmp'),
    unrelatedTmp: path.join(s.tempDir, 'unrelated.tmp'),
    updaterDir: path.join(s.localAppData, '@sanctumdesktop-updater'),
    werQueueItem: path.join(s.localAppData, 'Microsoft', 'Windows', 'WER', 'ReportQueue', 'AppCrash_SanctumDesktop'),
    werArchiveItem: path.join(s.programData, 'Microsoft', 'Windows', 'WER', 'ReportArchive', 'AppCrash_Sanctum-Desktop_9'),
    desktopShortcut: path.join(s.home, 'Desktop', 'Sanctum Desktop.lnk'),
    startMenuShortcut: path.join(s.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Sanctum Desktop.lnk'),
    legacyInstall: path.join(s.localAppData, 'Programs', 'Sanctum'),
    sourceRepo: path.join(s.home, 'Desktop', 'Sanctum'),
    legacySanctumData: path.join(s.appData, 'Sanctum'),
    dpapiProtect: path.join(s.appData, 'Microsoft', 'Protect'),
    lmstudioModels: path.join(s.home, '.lmstudio', 'models'),
  };
}

/** Builds the full orphan fixture set on disk (what a hand-deleted install leaves). */
function createOrphanFixtures(s: Sandbox): FixturePaths {
  const p = fixturePaths(s);
  write(path.join(p.dataDir, 'sanctum.db'), 'chat rows');
  write(path.join(p.dataDir, 'bots', 'bot-1', 'chat.md'), 'notes');
  write(path.join(p.userDataDir, 'logs', 'main.log'), 'log line');
  write(path.join(p.userDataDir, 'Cache', 'blob'), 'cache');
  write(path.join(p.localUserDataDir, 'Crashpad', 'report.dmp'), 'dump');
  write(path.join(p.localUserDataDir, 'Cache', 'blob'), 'cache');
  write(path.join(p.localUserDataDir, 'GPUCache', 'blob'), 'cache');
  write(path.join(p.tempWorkFolder, 'file.bin'), 'scratch');
  write(p.nsisTmp, 'nsis scratch');
  write(p.unrelatedTmp, 'somebody else temp file');
  write(path.join(p.updaterDir, 'SanctumDesktop-Setup-0.1.0.exe'), 'installer');
  write(path.join(p.werQueueItem, 'report.wer'), 'wer');
  write(path.join(p.werArchiveItem, 'report.wer'), 'wer');
  write(p.desktopShortcut, 'lnk');
  write(p.startMenuShortcut, 'lnk');
  // Must-never-touch fixtures (other apps / user data / Windows).
  write(path.join(p.legacyInstall, 'Sanctum-Desktop.exe'), 'legacy');
  write(path.join(p.sourceRepo, 'package.json'), '{}');
  write(path.join(p.sourceRepo, '.git', 'HEAD'), 'ref: refs/heads/main');
  write(path.join(p.legacySanctumData, 'old.db'), 'old');
  write(path.join(p.dpapiProtect, 'key3.key'), 'windows');
  write(path.join(p.lmstudioModels, 'model.gguf'), 'weights');
  return p;
}

interface ExecCall {
  readonly command: string;
  readonly args: readonly string[];
}

const notFound = (): InventoryExecResult => ({
  stdout: '',
  stderr: 'The system was unable to find the specified registry key or value.',
  exitCode: 1,
});

/**
 * Stateful fake Windows: registry values/keys, docker resources and firewall
 * rules disappear when the engine deletes them, so re-scans observe real
 * state. Every command is recorded for the "no prune / exact names" proofs.
 */
class FakeWindows {
  public readonly calls: ExecCall[] = [];
  public readonly deletedKeys = new Set<string>();
  public readonly deletedValues = new Set<string>();
  public readonly removedContainers = new Set<string>();
  public readonly removedVolumes = new Set<string>();
  public readonly removedImages = new Set<string>();
  public readonly removedFirewallRules = new Set<string>();

  // Mutable fixtures (tests tweak these per scenario).
  public runValues: Array<{ name: string; data: string }> = [];
  public runOnceValues: Array<{ name: string; data: string }> = [];
  public uninstallKeyPresent = true;
  public appKeyPresent = true;
  public protocolDesktopPresent = true;
  public aumidSubkeys: string[] = [];
  public dockerVersion: string | null = null;
  public containers: Array<Record<string, string>> = [];
  public volumes: Array<Record<string, string>> = [];
  public images: Array<Record<string, string>> = [];
  public firewallRules: string[] = [];
  public pipes: string[] = [];
  public schtasksOutput = '';
  public wslOutput = '';
  public ollamaOutput = '';
  public cmdkeyOutput = '';

  private readonly knownKeys = new Set<string>();

  constructor(sandbox: Sandbox, opts: { orphans?: boolean } = {}) {
    const orphans = opts.orphans ?? true;
    if (orphans) {
      this.runValues = [
        {
          name: 'electron.app.Sanctum Desktop',
          data: `"${sandbox.installDir}\\Sanctum Desktop.exe" --sanctum-startup`,
        },
        { name: 'OneDrive', data: '"C:\\Users\\me\\AppData\\Local\\OneDrive\\OneDrive.exe" /background' },
      ];
      this.runOnceValues = [
        { name: 'SanctumCleanup-job9999', data: `cmd /c rmdir /s /q "${sandbox.tempDir}\\sanctum-wrk-1"` },
        { name: 'SanctumTools', data: 'C:\\Tools\\sanctum-tools.exe' },
      ];
      this.aumidSubkeys = ['local.sanctum.desktop', 'Microsoft.Windows.Explorer'];
      this.dockerVersion = '27.5.1\n';
      this.containers = [
        { Names: 'sanctum-searxng', Image: 'searxng/searxng:latest', Labels: 'io.sanctum.managed=true' },
        { Names: 'sanctum-bot-nova', Image: 'sanctum-bot:latest', Labels: 'io.sanctum.managed=true' },
        { Names: 'other-app', Image: 'nginx:latest', Labels: '' },
        { Names: 'sanctum-bot-legacy', Image: 'sanctum-bot:latest', Labels: '' },
      ];
      this.volumes = [
        { Name: 'sanctum-bot-nova', Labels: 'io.sanctum.managed=true' },
        { Name: 'unrelated-volume', Labels: '' },
      ];
      this.images = [
        { Repository: 'sanctum-bot', Tag: 'latest' },
        { Repository: 'searxng/searxng', Tag: 'latest' },
        { Repository: 'nginx', Tag: 'latest' },
      ];
      this.firewallRules = ['Sanctum Desktop'];
      this.schtasksOutput = '"\\SanctumBotRoutine","N/A","Ready"\r\n"\\MicrosoftEdgeUpdateTask","N/A","Ready"';
      this.wslOutput = '  NAME            STATE           VERSION\n  Ubuntu-22.04    Running         2\n';
      this.ollamaOutput = 'NAME\tID\tSIZE\tMODIFIED\nqwen3:4b\tabc123\t2.5 GB\tnow\n';
      this.cmdkeyOutput = [
        'Currently stored credentials:',
        '',
        '    Target: LegacyGeneric:target=SanctumToken',
        '    Type: Generic',
        '',
      ].join('\r\n');
    }
    for (const key of [
      `hkcu\\${RUN_KEY.toLowerCase()}`,
      `hkcu\\${RUN_ONCE_KEY.toLowerCase()}`,
      `hkcu\\${UNINSTALL_KEY.toLowerCase()}`,
      `hkcu\\${APP_KEY.toLowerCase()}`,
      'hkcu\\software\\classes\\sanctum-desktop',
      'hkcu\\software\\classes\\appusermodelid',
    ]) {
      this.knownKeys.add(key);
    }
    for (const sub of this.aumidSubkeys) {
      this.knownKeys.add(`hkcu\\software\\classes\\appusermodelid\\${sub.toLowerCase()}`);
    }
  }

  public async exec(command: string, args: readonly string[]): Promise<InventoryExecResult> {
    this.calls.push({ command, args: [...args] });
    if (command === 'reg.exe' && args[0] === 'query') return this.regQuery(args.slice(1));
    if (command === 'reg.exe' && args[0] === 'delete') return this.regDelete(args.slice(1));
    if (command === 'schtasks.exe') return this.text(this.schtasksOutput);
    if (command === 'wsl.exe') return this.text(this.wslOutput);
    if (command === 'ollama' && args[0] === 'list') return this.text(this.ollamaOutput);
    if (command === 'ollama' && args[0] === 'rm') return { stdout: '', stderr: '', exitCode: 0 };
    if (command === 'cmdkey.exe') return this.text(this.cmdkeyOutput);
    if (command === 'taskkill.exe') return { stdout: '', stderr: '', exitCode: 0 };
    if (command === 'netsh.exe') return this.netsh(args);
    if (command === 'powershell.exe') return this.powershell(args);
    if (command === 'docker' || command === 'podman') return this.containerEngine(command, args);
    return notFound();
  }

  private text(stdout: string): InventoryExecResult {
    return stdout ? { stdout, stderr: '', exitCode: 0 } : notFound();
  }

  private regQuery(args: readonly string[]): InventoryExecResult {
    // Real reg.exe form: one `HKCU\Software\...` argument (+ optional /s).
    const target = args.find((arg) => arg !== '/s') ?? '';
    const sep = target.indexOf('\\');
    const regKey = sep >= 0 ? target.slice(sep + 1) : '';
    const full = target.toLowerCase();
    if (this.deletedKeys.has(full)) return notFound();
    const header = `HKEY_CURRENT_USER\\${regKey}`;
    if (full === `hkcu\\${RUN_KEY.toLowerCase()}`) {
      const lines = [header];
      for (const value of this.runValues) {
        if (this.deletedValues.has(`${full}|${value.name.toLowerCase()}`)) continue;
        lines.push(`    ${value.name}    REG_SZ    ${value.data}`);
      }
      return { stdout: lines.join('\r\n') + '\r\n', stderr: '', exitCode: 0 };
    }
    if (full === `hkcu\\${RUN_ONCE_KEY.toLowerCase()}`) {
      const lines = [header];
      for (const value of this.runOnceValues) {
        if (this.deletedValues.has(`${full}|${value.name.toLowerCase()}`)) continue;
        lines.push(`    ${value.name}    REG_SZ    ${value.data}`);
      }
      return { stdout: lines.join('\r\n') + '\r\n', stderr: '', exitCode: 0 };
    }
    if (full === `hkcu\\${UNINSTALL_KEY.toLowerCase()}`) {
      if (!this.uninstallKeyPresent) return notFound();
      return {
        stdout: [header, '    DisplayName    REG_SZ    Sanctum Desktop', ''].join('\r\n'),
        stderr: '',
        exitCode: 0,
      };
    }
    if (full === `hkcu\\${APP_KEY.toLowerCase()}`) {
      return this.appKeyPresent ? { stdout: `${header}\r\n`, stderr: '', exitCode: 0 } : notFound();
    }
    if (full === 'hkcu\\software\\classes\\sanctum-desktop') {
      return this.protocolDesktopPresent ? { stdout: `${header}\r\n`, stderr: '', exitCode: 0 } : notFound();
    }
    if (full === 'hkcu\\software\\classes\\sanctum') return notFound();
    if (full === 'hkcu\\software\\classes\\appusermodelid') {
      if (!args.includes('/s')) return notFound();
      const lines = [header];
      for (const sub of this.aumidSubkeys) {
        const subFull = `${full}\\${sub.toLowerCase()}`;
        if (this.deletedKeys.has(subFull)) continue;
        lines.push(`${header}\\${sub}`);
      }
      return { stdout: lines.join('\r\n') + '\r\n', stderr: '', exitCode: 0 };
    }
    if (full.startsWith('hkcu\\software\\classes\\appusermodelid\\')) {
      return this.knownKeys.has(full) && !this.deletedKeys.has(full)
        ? { stdout: `${header}\r\n`, stderr: '', exitCode: 0 }
        : notFound();
    }
    return notFound();
  }

  private regDelete(args: readonly string[]): InventoryExecResult {
    const full = (args[0] ?? '')
      .toLowerCase()
      .replace('hkey_current_user', 'hkcu')
      .replace('hkey_local_machine', 'hklm');
    if (!this.knownKeys.has(full)) return notFound();
    const valueIndex = args.findIndex((arg) => arg === '/v');
    if (valueIndex >= 0) {
      const valueName = (args[valueIndex + 1] ?? '').toLowerCase();
      const isRun = full === `hkcu\\${RUN_KEY.toLowerCase()}`;
      const isRunOnce = full === `hkcu\\${RUN_ONCE_KEY.toLowerCase()}`;
      const pool = isRun ? this.runValues : isRunOnce ? this.runOnceValues : [];
      const known = pool.some((value) => value.name.toLowerCase() === valueName);
      if (!known || this.deletedValues.has(`${full}|${valueName}`)) return notFound();
      this.deletedValues.add(`${full}|${valueName}`);
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    this.deletedKeys.add(full);
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  private netsh(args: readonly string[]): InventoryExecResult {
    const nameArg = args.find((arg) => arg.startsWith('name='));
    const name = nameArg ? nameArg.slice('name='.length) : '';
    if (!this.firewallRules.includes(name)) return notFound();
    this.removedFirewallRules.add(name);
    return { stdout: 'Ok.', stderr: '', exitCode: 0 };
  }

  private powershell(args: readonly string[]): InventoryExecResult {
    const command = args[args.length - 1] ?? '';
    if (command.includes('Get-NetFirewallRule')) {
      const rows = this.firewallRules
        .filter((rule) => !this.removedFirewallRules.has(rule))
        .map((rule) => ({ DisplayName: rule }));
      return { stdout: JSON.stringify(rows), stderr: '', exitCode: 0 };
    }
    if (command.includes('GetFiles')) {
      return this.text(this.pipes.join('\r\n'));
    }
    if (command.includes('Win32_Process') || command.includes('Get-NetTCPConnection')) {
      return { stdout: '[]', stderr: '', exitCode: 0 };
    }
    return notFound();
  }

  private containerEngine(engine: 'docker' | 'podman', args: readonly string[]): InventoryExecResult {
    if (engine === 'podman') return notFound();
    const joined = args.join(' ');
    if (joined.startsWith('version')) {
      return this.dockerVersion === null ? notFound() : this.text(this.dockerVersion);
    }
    if (joined.startsWith('ps -a')) {
      const rows = this.containers.filter((row) => !this.removedContainers.has(row.Names ?? ''));
      return { stdout: rows.map((row) => JSON.stringify(row)).join('\n'), stderr: '', exitCode: 0 };
    }
    if (joined.startsWith('volume ls')) {
      const rows = this.volumes.filter((row) => !this.removedVolumes.has(row.Name ?? ''));
      return { stdout: rows.map((row) => JSON.stringify(row)).join('\n'), stderr: '', exitCode: 0 };
    }
    if (joined.startsWith('images')) {
      const rows = this.images.filter(
        (row) => !this.removedImages.has(`${row.Repository ?? ''}:${row.Tag ?? ''}`),
      );
      return { stdout: rows.map((row) => JSON.stringify(row)).join('\n'), stderr: '', exitCode: 0 };
    }
    if (joined.startsWith('network ls')) {
      return { stdout: JSON.stringify({ Name: 'bridge', Labels: '' }), stderr: '', exitCode: 0 };
    }
    if (joined.startsWith('rm ')) {
      const name = args[args.length - 1] ?? '';
      this.removedContainers.add(name);
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (joined.startsWith('volume rm ')) {
      this.removedVolumes.add(args[2] ?? '');
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (joined.startsWith('rmi ')) {
      this.removedImages.add(args[1] ?? '');
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    return notFound();
  }

  /** Every recorded command as a single string (prune/bulk-op assertions). */
  public commandStrings(): string[] {
    return this.calls.map((call) => `${call.command} ${call.args.join(' ')}`);
  }
}

interface RunResult {
  readonly code: number;
  readonly lines: readonly string[];
  readonly errors: readonly string[];
  readonly output: string;
}

/** Runs the cleanup CLI against the sandbox with the fake OS injected. */
async function runCliInSandbox(
  args: readonly string[],
  fw: FakeWindows,
  sandbox: Sandbox,
  options: { readonly elevated?: boolean; readonly lockedPaths?: readonly string[] } = {},
): Promise<RunResult> {
  const createEngineEnvironment = (opts: CreateEngineEnvironmentOptions): EngineEnvironment =>
    createDefaultEngineEnvironment({
      platform: 'win32',
      homeDir: sandbox.home,
      appData: sandbox.appData,
      localAppData: sandbox.localAppData,
      programData: sandbox.programData,
      tempDir: sandbox.tempDir,
      installDir: opts.installDir ?? sandbox.installDir,
      dataDir: opts.dataDir ?? sandbox.dataDir,
      installShellManaged: opts.installShellManaged ?? false,
      isElevated: () => options.elevated ?? false,
      now: () => new Date('2026-12-09T12:00:00.000Z'),
      sleep: async () => {},
      verifyShutdown: async () => [],
      exec: (command, execArgs) => fw.exec(command, execArgs),
      removePath: async (targetPath) => {
        if ((options.lockedPaths ?? []).includes(targetPath)) {
          return { ok: false, error: 'EBUSY: resource busy or locked' };
        }
        try {
          if (!fs.existsSync(targetPath)) return { ok: true };
          fs.rmSync(targetPath, { recursive: true, force: true });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    });

  const lines: string[] = [];
  const errors: string[] = [];
  const code = await runCli([...args], {
    createEngineEnvironment,
    log: (line) => lines.push(line),
    error: (line) => errors.push(line),
  });
  return { code, lines, errors, output: lines.join('\n') };
}

interface ScanJson {
  readonly v: number;
  readonly mode: string;
  readonly selectedIdentities: readonly string[];
  readonly inventory: UninstallInventory;
}

async function scanJson(
  fw: FakeWindows,
  sandbox: Sandbox,
  options: { readonly elevated?: boolean } = {},
): Promise<ScanJson> {
  const res = await runCliInSandbox(['--cleanup', '--scan', '--json'], fw, sandbox, options);
  expect(res.code).toBe(UNINSTALL_EXIT_SUCCESS);
  return JSON.parse(res.output) as ScanJson;
}

function presentItems(inventory: UninstallInventory, artifactId: string) {
  return inventory.items.filter((item) => item.artifactId === artifactId && item.present);
}

describe('T-33 standalone cleanup tool', () => {
  const sandboxes: string[] = [];

  function sandbox(): Sandbox {
    const box = createSandbox();
    sandboxes.push(box.root);
    return box;
  }

  afterEach(() => {
    for (const root of sandboxes.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('scan finds every orphan fixture and deletes nothing', async () => {
    const box = sandbox();
    const paths = createOrphanFixtures(box);
    const fw = new FakeWindows(box);
    // A live daemon pipe is only reported when one exists; enable it for this
    // scan-only case (the apply tests run without a live daemon).
    fw.pipes = ['\\\\.\\pipe\\sanctum-desktop-77'];

    const scan = await scanJson(fw, box);
    expect(scan.v).toBe(1);
    expect(scan.mode).toBe('delete_all');

    // Hand-deleted install: A1 recorded but absent.
    const a1 = scan.inventory.items.find((item) => item.artifactId === 'A1');
    expect(a1?.present).toBe(false);

    // Shortcuts (A2 desktop, A3 start menu), registry keys (A4/A5), updater
    // cache (A6), NSIS temp (A7).
    for (const id of ['A2', 'A3', 'A4', 'A5', 'A6', 'A7']) {
      expect(presentItems(scan.inventory, id).length, id).toBeGreaterThan(0);
    }
    // Data, profile, logs, crash, caches (B1-B5), named pipe (B7), WER (B8).
    for (const id of ['B1', 'B2', 'B3', 'B4', 'B5', 'B7', 'B8']) {
      expect(presentItems(scan.inventory, id).length, id).toBeGreaterThan(0);
    }
    // Temp working folders (B6): exactly the sanctum-* one, not unrelated.tmp.
    const b6 = presentItems(scan.inventory, 'B6');
    expect(b6).toHaveLength(1);
    expect(b6[0]?.path).toBe(paths.tempWorkFolder);
    // Shell integration: Run (C1), protocol (C5), notification id (C6),
    // firewall (C7), scheduled task (C3, detect-only), RunOnce resume (C11).
    expect(presentItems(scan.inventory, 'C1')).toHaveLength(1);
    expect(presentItems(scan.inventory, 'C3')).toHaveLength(1);
    expect(presentItems(scan.inventory, 'C5')).toHaveLength(1);
    expect(presentItems(scan.inventory, 'C6')).toHaveLength(1);
    expect(presentItems(scan.inventory, 'C7')).toHaveLength(1);
    const c11 = presentItems(scan.inventory, 'C11');
    expect(c11).toHaveLength(2);
    const cleanupJob = c11.find((item) => item.registry?.name === 'SanctumCleanup-job9999');
    const reviewEntry = c11.find((item) => item.registry?.name === 'SanctumTools');
    expect(cleanupJob?.conflict).toBeNull();
    expect(reviewEntry?.conflict).toBeTruthy();
    // Containers/images/volumes (D7/D8/D9/D10): labeled Sanctum resources.
    expect(presentItems(scan.inventory, 'D7').length).toBeGreaterThanOrEqual(1);
    expect(presentItems(scan.inventory, 'D8')).toHaveLength(1);
    expect(presentItems(scan.inventory, 'D9')).toHaveLength(1);
    expect(presentItems(scan.inventory, 'D10')).toHaveLength(1);
    // Kept classes: legacy install (E7), source repo (E8), DPAPI (F3),
    // WSL distros (D6), user models (E1), old Sanctum data (B12), credential (F2).
    expect(presentItems(scan.inventory, 'E7')[0]?.owner).toBe('preexisting');
    expect(presentItems(scan.inventory, 'E8')[0]?.owner).toBe('user');
    expect(presentItems(scan.inventory, 'F3')[0]?.owner).toBe('windows');
    expect(presentItems(scan.inventory, 'D6').length).toBeGreaterThanOrEqual(1);
    expect(presentItems(scan.inventory, 'E1')[0]?.owner).toBe('preexisting');
    expect(presentItems(scan.inventory, 'B12')[0]?.owner).toBe('user');
    expect(presentItems(scan.inventory, 'F2')).toHaveLength(1);

    // Ambiguous items are NOT in the default selection; proven ones are.
    expect(scan.selectedIdentities.length).toBeGreaterThan(0);
    const conflictingItems = scan.inventory.items.filter(
      (item) => item.present && item.owner === 'sanctum' && item.removable && item.conflict,
    );
    expect(conflictingItems.length).toBeGreaterThan(0);

    // Scan deletes nothing: every fixture still on disk, no delete commands.
    expect(fs.existsSync(paths.dataDir)).toBe(true);
    expect(fs.existsSync(paths.legacyInstall)).toBe(true);
    expect(fs.existsSync(paths.sourceRepo)).toBe(true);
    expect(fw.commandStrings().some((call) => /\bdelete\b|\brm\b|\brmi\b/i.test(call))).toBe(false);
  });

  it('shows the grouped "What I found" report with owner chips and nothing deleted', async () => {
    const box = sandbox();
    createOrphanFixtures(box);
    const fw = new FakeWindows(box);

    const res = await runCliInSandbox(['--cleanup', '--scan'], fw, box);
    expect(res.code).toBe(UNINSTALL_EXIT_SUCCESS);
    expect(res.output).toContain('Sanctum cleanup — what I found');
    // Grouped rows with selection boxes.
    expect(res.output).toContain('[x]');
    expect(res.output).toContain('[ ]');
    expect(res.output).toContain('Bots, chats, memory & vault');
    expect(res.output).toContain('System entries');
    // Owner chips for the never-selectable rows.
    expect(res.output).toContain('Kept');
    expect(res.output).toContain('Already here');
    expect(res.output).toContain('Yours');
    expect(res.output).toContain('Windows');
    expect(res.output).toContain('Your source folder — never touched');
    // Honest next steps; no silent deletion.
    expect(res.output).toContain('Ambiguous items start unchecked');
    expect(res.output).toContain('--cleanup --apply --yes');
    expect(fs.existsSync(path.join(box.dataDir, 'sanctum.db'))).toBe(true);
  });

  it('apply deletes proven orphans (data, profile, registry, volumes) and keeps review/kept items', async () => {
    const box = sandbox();
    const paths = createOrphanFixtures(box);
    const fw = new FakeWindows(box);

    const res = await runCliInSandbox(['--cleanup', '--apply', '--yes'], fw, box, {
      elevated: true,
    });
    expect(res.code).toBe(UNINSTALL_EXIT_SUCCESS);
    expect(res.output).toContain(SECURE_WIPE_NOTICE);

    // Deleted: data, Electron profile + caches + crashpad, WER, shortcuts,
    // updater cache, temp working folder, NSIS scratch. (The data folder is
    // recreated holding only uninstall\uninstall-result-*.json proof.)
    expect(fs.existsSync(path.join(paths.dataDir, 'sanctum.db'))).toBe(false);
    expect(fs.existsSync(path.join(paths.dataDir, 'bots'))).toBe(false);
    expect(fs.existsSync(paths.userDataDir)).toBe(false);
    expect(fs.existsSync(path.join(paths.localUserDataDir, 'Cache'))).toBe(false);
    expect(fs.existsSync(path.join(paths.localUserDataDir, 'Crashpad'))).toBe(false);
    expect(fs.existsSync(paths.werQueueItem)).toBe(false);
    expect(fs.existsSync(paths.werArchiveItem)).toBe(false);
    expect(fs.existsSync(paths.desktopShortcut)).toBe(false);
    expect(fs.existsSync(paths.startMenuShortcut)).toBe(false);
    expect(fs.existsSync(paths.updaterDir)).toBe(false);
    expect(fs.existsSync(paths.tempWorkFolder)).toBe(false);
    expect(fs.existsSync(paths.nsisTmp)).toBe(false);
    // Removed by exact name in Docker (volume regression: container.volume).
    expect(fw.removedContainers.has('sanctum-searxng')).toBe(true);
    expect(fw.removedContainers.has('sanctum-bot-nova')).toBe(true);
    expect(fw.removedVolumes.has('sanctum-bot-nova')).toBe(true);
    // Unlabeled image is a review item: kept by default, removed by --all.
    expect(fw.removedImages.has('sanctum-bot:latest')).toBe(false);
    expect(fw.removedFirewallRules.has('Sanctum Desktop')).toBe(true);

    // Kept: review items (conflicts start unchecked) and never-delete classes.
    expect(fw.removedContainers.has('sanctum-bot-legacy')).toBe(false);
    expect(fs.existsSync(paths.legacyInstall)).toBe(true);
    expect(fs.existsSync(paths.sourceRepo)).toBe(true);
    expect(fs.existsSync(paths.legacySanctumData)).toBe(true);
    expect(fs.existsSync(paths.dpapiProtect)).toBe(true);
    expect(fs.existsSync(paths.lmstudioModels)).toBe(true);
    expect(fs.existsSync(paths.unrelatedTmp)).toBe(true);

    // Re-scan: registry/startup/containers actually gone from the fake OS.
    const after = await scanJson(fw, box);
    for (const id of ['A4', 'A5', 'C1', 'C5', 'C6', 'D8']) {
      expect(presentItems(after.inventory, id), id).toHaveLength(0);
    }
    // The review RunOnce entry survives a default apply; the proven one is gone.
    const c11 = presentItems(after.inventory, 'C11');
    expect(c11.map((item) => item.registry?.name)).toEqual(['SanctumTools']);
  });

  it('--all also removes review items; --select removes only the picked ids', async () => {
    const boxAll = sandbox();
    createOrphanFixtures(boxAll);
    const fwAll = new FakeWindows(boxAll);
    const all = await runCliInSandbox(['--cleanup', '--apply', '--yes', '--all'], fwAll, boxAll, {
      elevated: true,
    });
    expect(all.code).toBe(UNINSTALL_EXIT_SUCCESS);
    expect(fwAll.removedContainers.has('sanctum-bot-legacy')).toBe(true);
    expect(fwAll.removedImages.has('sanctum-bot:latest')).toBe(true);
    const afterAll = await scanJson(fwAll, boxAll);
    expect(presentItems(afterAll.inventory, 'C11')).toHaveLength(0);

    const boxSel = sandbox();
    const pathsSel = createOrphanFixtures(boxSel);
    const fwSel = new FakeWindows(boxSel);
    const sel = await runCliInSandbox(
      ['--cleanup', '--apply', '--yes', '--select', 'B1'],
      fwSel,
      boxSel,
      { elevated: true },
    );
    expect(sel.code).toBe(UNINSTALL_EXIT_SUCCESS);
    expect(fs.existsSync(path.join(pathsSel.dataDir, 'sanctum.db'))).toBe(false);
    expect(fs.existsSync(pathsSel.desktopShortcut)).toBe(true);
    expect(fs.existsSync(pathsSel.userDataDir)).toBe(true);
  });

  it('refuses to apply without --yes (exit 3, nothing deleted)', async () => {
    const box = sandbox();
    const paths = createOrphanFixtures(box);
    const fw = new FakeWindows(box);
    const res = await runCliInSandbox(['--cleanup', '--apply'], fw, box, { elevated: true });
    expect(res.code).toBe(UNINSTALL_EXIT_CANCELLED);
    expect(fs.existsSync(paths.dataDir)).toBe(true);
  });

  it('--keep-data keeps bots/chats/vault and volumes, removes the rest', async () => {
    const box = sandbox();
    const paths = createOrphanFixtures(box);
    const fw = new FakeWindows(box);
    const res = await runCliInSandbox(['--apply', '--yes', '--keep-data'], fw, box, {
      elevated: true,
    });
    expect(res.code).toBe(UNINSTALL_EXIT_SUCCESS);
    expect(fs.existsSync(paths.dataDir)).toBe(true);
    expect(fs.existsSync(paths.userDataDir)).toBe(true);
    expect(fs.existsSync(paths.desktopShortcut)).toBe(false);
    expect(fw.removedContainers.has('sanctum-searxng')).toBe(true);
    expect(fw.removedVolumes.size).toBe(0);
  });

  it('--save-copy copies the data folder before deleting it', async () => {
    const box = sandbox();
    const paths = createOrphanFixtures(box);
    const fw = new FakeWindows(box);
    const copyRoot = path.join(box.root, 'copies');
    const res = await runCliInSandbox(
      ['--cleanup', '--apply', '--yes', '--save-copy', copyRoot],
      fw,
      box,
      { elevated: true },
    );
    expect(res.code).toBe(UNINSTALL_EXIT_SUCCESS);
    const copiedDb = path.join(copyRoot, fs.readdirSync(copyRoot)[0] ?? '', 'sanctum.db');
    expect(fs.existsSync(copiedDb)).toBe(true);
    expect(fs.readFileSync(copiedDb, 'utf8')).toBe('chat rows');
    expect(fs.existsSync(path.join(paths.dataDir, 'sanctum.db'))).toBe(false);
  });

  it('a locked file yields partial (exit 2) and a pending-cleanup job file', async () => {
    const box = sandbox();
    const paths = createOrphanFixtures(box);
    const fw = new FakeWindows(box);
    const res = await runCliInSandbox(['--cleanup', '--apply', '--yes'], fw, box, {
      elevated: true,
      lockedPaths: [paths.tempWorkFolder],
    });
    expect(res.code).toBe(UNINSTALL_EXIT_PARTIAL);
    expect(fs.existsSync(paths.tempWorkFolder)).toBe(true);
    const jobDir = path.join(paths.dataDir, 'uninstall');
    const jobs = fs.existsSync(jobDir)
      ? fs.readdirSync(jobDir).filter((name) => name.startsWith('pending-cleanup-'))
      : [];
    expect(jobs).toHaveLength(1);
  });

  it('cleanup path guard allows Sanctum roots and refuses user/supplied paths', () => {
    const box = sandbox();
    const paths = fixturePaths(box);
    const env = createDefaultEngineEnvironment({
      platform: 'win32',
      homeDir: box.home,
      appData: box.appData,
      localAppData: box.localAppData,
      programData: box.programData,
      tempDir: box.tempDir,
      dataDir: box.dataDir,
    });
    expect(isCleanupPathAllowed(path.join(box.appData, '.sanctum', 'sanctum.db'), env)).toBe(true);
    expect(isCleanupPathAllowed(paths.userDataDir, env)).toBe(true);
    // The root guard is coarse (Desktop is a root for shortcuts); the
    // ownership gate is what protects the source repo — proven kept in the
    // apply test above. The guard still refuses paths outside all roots.
    expect(isCleanupPathAllowed(paths.sourceRepo, env)).toBe(true);
    expect(isCleanupPathAllowed(paths.legacySanctumData, env)).toBe(true);
    expect(isCleanupPathAllowed(path.join(box.home, 'Documents', 'novel.docx'), env)).toBe(false);
  });
});