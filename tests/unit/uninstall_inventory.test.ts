import { describe, expect, it } from 'vitest';
import {
  SECURE_WIPE_NOTICE,
  type UninstallInventory,
  type UninstallItem,
} from '@sanctum/contracts';
import {
  InstallLedger,
  InventoryScanner,
  buildUninstallPreview,
  checkPathSafety,
  migrateLegacyDataDir,
  regQueryArgs,
  type InventoryEnvironment,
  type InventoryExecResult,
} from '@sanctum/core/uninstall';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const INSTALL_ID = '11111111-2222-3333-4444-555555555555';

const HOME = 'C:\\Users\\me';
const APPDATA = `${HOME}\\AppData\\Roaming`;
const LOCALAPPDATA = `${HOME}\\AppData\\Local`;
const PROGRAMDATA = 'C:\\ProgramData';
const TEMP = `${LOCALAPPDATA}\\Temp`;
const INSTALL_DIR = `${LOCALAPPDATA}\\Programs\\Sanctum Desktop`;
const DATA_DIR = `${APPDATA}\\.sanctum`;
const LEGACY_DATA_DIR = `${APPDATA}\\SanctumDesktop`;

function normalize(target: string): string {
  return target
    .trim()
    .replace(/\//g, '\\')
    .replace(/\\+/g, '\\')
    .replace(/\\$/, '')
    .toLowerCase();
}

interface FakeEntry {
  readonly isDirectory: boolean;
  readonly size: number;
}

class FakeEnvironment implements InventoryEnvironment {
  public readonly platform: NodeJS.Platform = 'win32';
  public readonly homeDir = HOME;
  public readonly appData = APPDATA;
  public readonly localAppData = LOCALAPPDATA;
  public readonly programData = PROGRAMDATA;
  public readonly tempDir = TEMP;
  public readonly installDir = INSTALL_DIR;
  public readonly dataDir = DATA_DIR;
  private readonly entries = new Map<string, FakeEntry>();
  private readonly execResults = new Map<string, InventoryExecResult>();
  public readonly execCalls: string[] = [];

  public add(target: string, entry: FakeEntry = { isDirectory: false, size: 0 }): this {
    this.entries.set(normalize(target), entry);
    return this;
  }

  public addDir(target: string, size = 0): this {
    return this.add(target, { isDirectory: true, size });
  }

  public addFile(target: string, size: number): this {
    return this.add(target, { isDirectory: false, size });
  }

  public setExec(command: string, args: readonly string[], result: Partial<InventoryExecResult>): this {
    this.execResults.set(`${command} ${args.join(' ')}`, {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      exitCode: result.exitCode ?? 0,
    });
    return this;
  }

  public exists(target: string): boolean {
    const key = normalize(target);
    if (!key) return false;
    if (this.entries.has(key)) return true;
    for (const existing of this.entries.keys()) {
      if (existing.startsWith(`${key}\\`)) return true;
    }
    return false;
  }

  public readdir(target: string): string[] {
    const key = normalize(target);
    const prefix = `${key}\\`;
    const children = new Set<string>();
    for (const existing of this.entries.keys()) {
      if (!existing.startsWith(prefix)) continue;
      const rest = existing.slice(prefix.length).split('\\')[0];
      if (rest) children.add(rest);
    }
    return [...children];
  }

  public stat(target: string): { isDirectory: boolean; size: number } | null {
    const entry = this.entries.get(normalize(target));
    if (entry) return { isDirectory: entry.isDirectory, size: entry.size };
    return this.exists(target) ? { isDirectory: true, size: 0 } : null;
  }

  public sizeOf(target: string): number | null {
    const key = normalize(target);
    const exact = this.entries.get(key);
    if (exact && !exact.isDirectory) return exact.size;
    let total = exact?.size ?? 0;
    let found = Boolean(exact);
    for (const [existing, entry] of this.entries) {
      if (existing.startsWith(`${key}\\`)) {
        found = true;
        total += entry.size;
      }
    }
    return found ? total : null;
  }

  public async exec(
    command: string,
    args: readonly string[],
    _options?: { timeoutMs?: number },
  ): Promise<InventoryExecResult> {
    this.execCalls.push(`${command} ${args.join(' ')}`);
    const key = `${command} ${args.join(' ')}`;
    return this.execResults.get(key) ?? { stdout: '', stderr: 'not available', exitCode: 1 };
  }
}

function buildFakeEnvironment(): FakeEnvironment {
  const env = new FakeEnvironment();

  env.addDir(INSTALL_DIR, 0);
  env.addFile(`${INSTALL_DIR}\\Sanctum Desktop.exe`, 1_000);
  env.addFile(`${INSTALL_DIR}\\Uninstall.exe`, 200);
  env.addDir(`${INSTALL_DIR}\\resources`, 0);
  env.addFile(`${INSTALL_DIR}\\resources\\daemon.js`, 300);

  env.addDir(DATA_DIR, 0);
  env.addDir(LEGACY_DATA_DIR, 0);
  env.addFile(`${LEGACY_DATA_DIR}\\sanctum.db`, 700);
  env.addFile(`${DATA_DIR}\\sanctum.db`, 500);
  env.addFile(`${DATA_DIR}\\install-id`, 36);
  env.addDir(`${DATA_DIR}\\bots`, 0);
  env.addDir(`${DATA_DIR}\\bots\\bot-1`, 0);
  env.addFile(`${DATA_DIR}\\bots\\bot-1\\note.txt`, 50);

  env.addDir(`${APPDATA}\\Sanctum Desktop`, 0);
  env.addDir(`${APPDATA}\\Sanctum Desktop\\logs`, 100);
  env.addDir(`${APPDATA}\\Sanctum Desktop\\Cache`, 60);
  env.addDir(`${LOCALAPPDATA}\\Sanctum Desktop`, 0);
  env.addDir(`${LOCALAPPDATA}\\Sanctum Desktop\\Crashpad`, 40);
  env.addDir(`${LOCALAPPDATA}\\Sanctum Desktop\\Cache`, 200);
  env.addDir(`${LOCALAPPDATA}\\Sanctum Desktop\\GPUCache`, 80);

  env.addDir(`${TEMP}\\sanctum-test-abc`, 0);
  env.addFile(`${TEMP}\\sanctum-test-abc\\file.bin`, 50);
  env.addFile(`${TEMP}\\ns123.tmp`, 10);
  env.addFile(`${TEMP}\\unrelated.tmp`, 999);

  env.addDir(`${LOCALAPPDATA}\\@sanctumdesktop-updater`, 0);
  // electron-updater downloads as generic installer.exe on real PCs.
  env.addFile(`${LOCALAPPDATA}\\@sanctumdesktop-updater\\installer.exe`, 400);

  env.addDir(`${LOCALAPPDATA}\\Microsoft\\Windows\\WER\\ReportQueue\\AppCrash_SanctumDesktop`, 20);
  env.addDir(`${PROGRAMDATA}\\Microsoft\\Windows\\WER\\ReportArchive\\AppCrash_Sanctum-Desktop_123`, 30);

  env.addFile(`${HOME}\\Desktop\\Sanctum Desktop.lnk`, 1);
  env.addFile(`${APPDATA}\\Microsoft\\Windows\\Start Menu\\Programs\\Sanctum Desktop.lnk`, 1);

  env.addDir(`${LOCALAPPDATA}\\Programs\\Sanctum`, 0);
  env.addFile(`${LOCALAPPDATA}\\Programs\\Sanctum\\Sanctum-Desktop.exe`, 300);
  env.addDir(`${HOME}\\Desktop\\Sanctum`, 0);
  env.addFile(`${HOME}\\Desktop\\Sanctum\\package.json`, 700);
  env.addDir(`${APPDATA}\\Sanctum`, 0);
  env.addFile(`${APPDATA}\\Sanctum\\old.db`, 600);
  env.addDir(`${APPDATA}\\Microsoft\\Protect`, 10);
  env.addDir(`${HOME}\\.lmstudio\\models`, 100_000);
  env.addDir(`${LOCALAPPDATA}\\ms-playwright`, 5_000);
  env.addDir(`${LOCALAPPDATA}\\1Password`, 100);
  env.addDir('D:\\Projects', 0);
  env.addFile('D:\\Backups\\my.sanctumbak', 2_048);

  env.setExec('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], {
    stdout: [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      `    electron.app.Sanctum Desktop    REG_SZ    "${INSTALL_DIR}\\Sanctum Desktop.exe" --sanctum-startup`,
      '    OneDrive    REG_SZ    "C:\\Users\\me\\AppData\\Local\\Microsoft\\OneDrive\\OneDrive.exe" /background',
      '',
    ].join('\r\n'),
  });
  env.setExec(
    'reg.exe',
    ['query', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1b2f62e7-56bf-5b8a-b72d-29612fce33b0`],
    {
      stdout: [
        'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1b2f62e7-56bf-5b8a-b72d-29612fce33b0',
        '    DisplayName    REG_SZ    Sanctum Desktop',
        '',
      ].join('\r\n'),
    },
  );
  env.setExec(
    'reg.exe',
    ['query', 'HKCU\\Software\\1b2f62e7-56bf-5b8a-b72d-29612fce33b0'],
    { stdout: 'HKEY_CURRENT_USER\\Software\\1b2f62e7-56bf-5b8a-b72d-29612fce33b0\r\n' },
  );
  env.setExec('reg.exe', ['query', 'HKCU\\Software\\Classes\\sanctum-desktop'], {
    stdout: 'HKEY_CURRENT_USER\\Software\\Classes\\sanctum-desktop\r\n',
  });
  env.setExec('reg.exe', ['query', 'HKCU\\Software\\Classes\\sanctum'], {
    stdout: '',
    exitCode: 1,
  });
  env.setExec('reg.exe', ['query', 'HKCU\\Software\\Classes\\AppUserModelId', '/s'], {
    stdout: [
      'HKEY_CURRENT_USER\\Software\\Classes\\AppUserModelId',
      'HKEY_CURRENT_USER\\Software\\Classes\\AppUserModelId\\local.sanctum.desktop',
      'HKEY_CURRENT_USER\\Software\\Classes\\AppUserModelId\\Microsoft.Windows.Explorer',
      '',
    ].join('\r\n'),
  });

  env.setExec('schtasks.exe', ['/Query', '/FO', 'CSV', '/NH'], {
    stdout: ['"\\SanctumBotRoutine","N/A","Ready"', '"\\MicrosoftEdgeUpdateTask","N/A","Ready"'].join(
      '\r\n',
    ),
  });

  env.setExec(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'Sanctum' } | Select-Object DisplayName | ConvertTo-Json -Compress",
    ],
    { stdout: '[{"DisplayName":"Sanctum Desktop"}]' },
  );

  env.setExec(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "[System.IO.Directory]::GetFiles('\\\\.\\pipe\\') | Where-Object { $_ -match 'sanctum' } | ForEach-Object { $_ }",
    ],
    { stdout: '\\\\.\\pipe\\sanctum-desktop-123\r\n' },
  );

  env.setExec(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
    ],
    {
      stdout: JSON.stringify([
        {
          ProcessId: 111,
          ExecutablePath: `${INSTALL_DIR}\\Sanctum Desktop.exe`,
          CommandLine: `"${INSTALL_DIR}\\Sanctum Desktop.exe"`,
        },
        {
          ProcessId: 222,
          ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe',
          CommandLine: `node ${INSTALL_DIR}\\resources\\daemon\\apps\\daemon\\dist\\cli.js`,
        },
        {
          ProcessId: 333,
          ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe',
          CommandLine: 'node C:\\Other\\server.js',
        },
      ]),
    },
  );

  env.setExec(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress',
    ],
    {
      stdout: JSON.stringify([
        { LocalAddress: '127.0.0.1', LocalPort: 5555, OwningProcess: 222 },
        { LocalAddress: '127.0.0.1', LocalPort: 8080, OwningProcess: 999 },
      ]),
    },
  );

  env.setExec('wsl.exe', ['-l', '-v'], {
    stdout: '  NAME            STATE           VERSION\n* Ubuntu-22.04    Running         2\n  Ubuntu          Stopped         2\n  docker-desktop  Running         2\n',
  });

  env.setExec('ollama', ['list'], {
    stdout: 'NAME\tID\tSIZE\tMODIFIED\nqwen3:4b\tabc123\t2.5 GB\tnow\n',
  });

  env.setExec('cmdkey.exe', ['/list'], {
    stdout: [
      'Currently stored credentials:',
      '',
      '    Target: LegacyGeneric:target=SanctumToken',
      '    Type: Generic',
      '    Target: LegacyGeneric:target=OtherToken',
      '    Type: Generic',
      '',
    ].join('\r\n'),
  });

  env.setExec('docker', ['version', '--format', '{{.Server.Version}}'], { stdout: '27.5.1\n' });
  env.setExec('docker', ['ps', '-a', '--format', '{{json .}}'], {
    stdout: [
      JSON.stringify({
        Names: 'sanctum-searxng',
        Image: 'searxng/searxng:latest',
        Labels: `io.sanctum.managed=true,io.sanctum.install-id=${INSTALL_ID},io.sanctum.component=searxng`,
      }),
      JSON.stringify({
        Names: 'sanctum-bot-nova',
        Image: 'sanctum-bot:latest',
        Labels: `io.sanctum.managed=true,io.sanctum.install-id=${INSTALL_ID},io.sanctum.component=bot`,
      }),
      JSON.stringify({ Names: 'other-app', Image: 'nginx:latest', Labels: '' }),
      JSON.stringify({ Names: 'sanctum-bot-legacy', Image: 'sanctum-bot:latest', Labels: '' }),
    ].join('\n'),
  });
  env.setExec('docker', ['volume', 'ls', '--format', '{{json .}}'], {
    stdout: [
      JSON.stringify({
        Name: 'sanctum-bot-nova',
        Labels: `io.sanctum.managed=true,io.sanctum.install-id=${INSTALL_ID}`,
      }),
      JSON.stringify({ Name: 'unrelated-volume', Labels: '' }),
    ].join('\n'),
  });
  env.setExec('docker', ['images', '--format', '{{json .}}'], {
    stdout: [
      JSON.stringify({ Repository: 'sanctum-bot', Tag: 'latest' }),
      JSON.stringify({ Repository: 'searxng/searxng', Tag: 'latest' }),
      JSON.stringify({ Repository: 'nginx', Tag: 'latest' }),
    ].join('\n'),
  });
  env.setExec('docker', ['network', 'ls', '--format', '{{json .}}'], {
    stdout: [JSON.stringify({ Name: 'bridge', Labels: '' })].join('\n'),
  });

  return env;
}

async function scanFixture(): Promise<{ inventory: UninstallInventory; env: FakeEnvironment; ledger: InstallLedger }> {
  const env = buildFakeEnvironment();
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-inv-ledger-'));
  const ledger = new InstallLedger({ dataDir: ledgerDir, installId: INSTALL_ID, fsync: false });

  ledger.recordCreate({
    kind: 'temp',
    owner: 'sanctum',
    path: `${TEMP}\\sanctum-test-abc`,
    verified: true,
  });
  ledger.recordCreate({
    kind: 'temp',
    owner: 'sanctum',
    path: `${TEMP}\\sanctum-gone`,
    verified: true,
  });
  ledger.recordAdopt({
    kind: 'image',
    owner: 'preexisting',
    container: { engine: 'docker', name: 'searxng/searxng:latest', image: 'searxng/searxng:latest' },
  });
  ledger.recordAdopt({
    kind: 'working_folder',
    owner: 'user',
    path: 'D:\\Projects',
    verified: true,
  });
  ledger.recordCreate({
    kind: 'backup_export',
    owner: 'user',
    path: 'D:\\Backups\\my.sanctumbak',
    bytes: 2048,
    verified: true,
  });

  const scanner = new InventoryScanner({
    env,
    ledger,
    manifest: {
      v: 1,
      installId: INSTALL_ID,
      appId: 'local.sanctum.desktop',
      version: '0.1.0',
      installedAt: '2026-12-09T10:00:00.000Z',
      installDir: INSTALL_DIR,
      exePath: `${INSTALL_DIR}\\Sanctum Desktop.exe`,
      dataDir: DATA_DIR,
    },
  });
  const inventory = await scanner.scan();
  return { inventory, env, ledger };
}

function byArtifact(inventory: UninstallInventory, artifactId: string): UninstallItem[] {
  return inventory.items.filter((item) => item.artifactId === artifactId);
}

describe('T-30 InventoryScanner: artifact classes, sizes, ownership', () => {
  it('finds every fixture artifact class and computes sizes', async () => {
    const { inventory } = await scanFixture();

    const install = byArtifact(inventory, 'A1')[0];
    expect(install?.present).toBe(true);
    expect(install?.owner).toBe('sanctum');
    expect(install?.bytes).toBe(1_500);

    expect(byArtifact(inventory, 'B1')[0]?.present).toBe(true);
    expect((byArtifact(inventory, 'B1')[0]?.bytes ?? 0)).toBeGreaterThan(0);
    // B13: legacy SanctumDesktop folder is Sanctum data (delete-all removes it).
    const legacy = byArtifact(inventory, 'B13')[0];
    expect(legacy?.present).toBe(true);
    expect(legacy?.owner).toBe('sanctum');
    expect(legacy?.removable).toBe(true);
    expect(legacy?.keepWithKeepData).toBe(true);
    // reg.exe must be called with hive+key as ONE argument (real-Windows form).
    expect(regQueryArgs('HKCU', 'Software\\X')).toEqual(['query', 'HKCU\\Software\\X']);
    expect(regQueryArgs('HKCU', 'Software\\X', true)).toEqual(['query', 'HKCU\\Software\\X', '/s']);
    expect(byArtifact(inventory, 'B2').length).toBeGreaterThan(0);
    expect(byArtifact(inventory, 'B4').length).toBeGreaterThan(0);
    expect(byArtifact(inventory, 'B6').length).toBeGreaterThan(0);
    expect(byArtifact(inventory, 'A7').length).toBeGreaterThan(0);
    expect(byArtifact(inventory, 'A6')[0]?.removable).toBe(true);
    expect(byArtifact(inventory, 'B8')).toHaveLength(2);
    expect(byArtifact(inventory, 'C1')[0]?.registry?.name).toBe('electron.app.Sanctum Desktop');
    expect(byArtifact(inventory, 'A4')[0]?.present).toBe(true);
    expect(byArtifact(inventory, 'C3')[0]?.path).toContain('SanctumBotRoutine');
    expect(byArtifact(inventory, 'C7')[0]?.reason).toMatch(/administrator/i);
    expect(byArtifact(inventory, 'B7')[0]?.path).toContain('sanctum-desktop');
    expect(byArtifact(inventory, 'C5').length).toBeGreaterThan(0);
    expect(byArtifact(inventory, 'C6').length).toBe(1);

    const processes = byArtifact(inventory, 'D1');
    const daemons = byArtifact(inventory, 'D2');
    expect(processes.length).toBeGreaterThan(0);
    expect(daemons.length).toBeGreaterThan(0);
    expect(daemons[0]?.evidence).toMatch(/PID 222/);
    const listeners = byArtifact(inventory, 'D4');
    expect(listeners.some((item) => item.path === '127.0.0.1:5555')).toBe(true);
    expect(listeners.some((item) => item.path === '127.0.0.1:8080')).toBe(false);
  });

  it('resolves legacy unlabeled resources by exact name and never issues prune', async () => {
    const { inventory, env } = await scanFixture();

    const legacy = inventory.items.find(
      (item) => item.container?.name === 'sanctum-bot-legacy',
    );
    expect(legacy).toBeDefined();
    expect(legacy?.owner).toBe('sanctum');
    expect(legacy?.conflict).toMatch(/exact name/i);

    const legacyImage = inventory.items.find(
      (item) => item.container?.name === 'sanctum-bot:latest',
    );
    expect(legacyImage?.conflict).toMatch(/no ownership label/i);

    expect(env.execCalls.some((call) => /prune/.test(call))).toBe(false);
    expect(env.execCalls.some((call) => /rm\s+-f\s+sanctum-bot-nova/.test(call))).toBe(false);
  });

  it('marks pre-existing, user, and Windows-owned items as kept', async () => {
    const { inventory } = await scanFixture();

    const ollama = byArtifact(inventory, 'E1')[0];
    expect(ollama?.owner).toBe('preexisting');
    expect(ollama?.removable).toBe(false);

    const wsl = byArtifact(inventory, 'D6');
    expect(wsl.length).toBeGreaterThanOrEqual(3);
    expect(wsl.every((item) => item.owner === 'preexisting' && !item.removable)).toBe(true);

    const legacyInstall = byArtifact(inventory, 'E7')[0];
    expect(legacyInstall?.owner).toBe('preexisting');
    expect(legacyInstall?.removable).toBe(false);

    const sourceRepo = byArtifact(inventory, 'E8')[0];
    expect(sourceRepo?.owner).toBe('user');
    expect(sourceRepo?.removable).toBe(false);

    const legacyData = byArtifact(inventory, 'B12')[0];
    expect(legacyData?.owner).toBe('user');
    expect(legacyData?.removable).toBe(false);

    const dpapi = byArtifact(inventory, 'F3')[0];
    expect(dpapi?.owner).toBe('windows');
    expect(dpapi?.removable).toBe(false);

    expect(byArtifact(inventory, 'F2')[0]?.path).toContain('SanctumToken');
    expect(byArtifact(inventory, 'F2').some((item) => item.path?.includes('OtherToken'))).toBe(false);
  });

  it('resolves Sanctum containers, volumes, and images without touching other apps', async () => {
    const { inventory } = await scanFixture();

    const botContainer = byArtifact(inventory, 'D7')[0];
    expect(botContainer?.owner).toBe('sanctum');
    expect(botContainer?.container?.name).toBe('sanctum-bot-nova');
    expect(botContainer?.container?.labels?.['io.sanctum.managed']).toBe('true');

    const searxngContainer = byArtifact(inventory, 'D9')[0];
    expect(searxngContainer?.container?.name).toBe('sanctum-searxng');

    const volume = byArtifact(inventory, 'D8')[0];
    expect(volume?.container?.name).toBe('sanctum-bot-nova');
    expect(volume?.keepWithKeepData).toBe(true);

    const images = byArtifact(inventory, 'D10');
    expect(images.some((item) => item.container?.name === 'sanctum-bot:latest')).toBe(true);
    expect(inventory.items.some((item) => item.container?.name === 'nginx:latest')).toBe(false);
    expect(inventory.items.some((item) => item.container?.name === 'other-app')).toBe(false);
    expect(inventory.items.some((item) => item.container?.name === 'unrelated-volume')).toBe(false);
    // searxng image was adopted as pre-existing: never offered for removal.
    expect(
      inventory.items.some(
        (item) => item.container?.name === 'searxng/searxng:latest' && item.owner === 'sanctum',
      ),
    ).toBe(false);
  });

  it('merges the ledger and reports ledger-vs-scan conflicts without deleting anything', async () => {
    const { inventory } = await scanFixture();

    expect(
      inventory.conflicts.some((conflict) => /not found on this PC/i.test(conflict.message)),
    ).toBe(true);
    expect(
      inventory.conflicts.some((conflict) =>
        /without an install-ledger ownership record/i.test(conflict.message),
      ),
    ).toBe(true);

    const temp = inventory.items.find((item) => item.path === `${TEMP}\\sanctum-test-abc`);
    expect(temp?.sources).toContain('ledger');

    const missing = inventory.items.find((item) => item.path === `${TEMP}\\sanctum-gone`);
    expect(missing?.present).toBe(false);

    expect(inventory.totals.byOwner.sanctum).toBeGreaterThan(0);
    expect(inventory.totals.byOwner.preexisting).toBeGreaterThan(0);
    expect(inventory.totals.removableBytes).toBeGreaterThan(0);

    const identities = inventory.items.map((item) =>
      `${item.kind}|${item.path ?? item.container?.name ?? item.registry?.key}`,
    );
    expect(new Set(identities).size).toBe(identities.length);
  });
});

describe('T-30 UninstallPreview: checklist groups and kept list', () => {
  it('checks every removable group by default in delete-all mode', async () => {
    const { inventory } = await scanFixture();
    const preview = buildUninstallPreview(inventory, 'delete_all');

    expect(preview.groups).toHaveLength(7);
    expect(preview.groups.every((group) => group.checkedByDefault)).toBe(true);
    expect(preview.mode).toBe('delete_all');
    expect(preview.secureWipeNotice).toBe(SECURE_WIPE_NOTICE);
    expect(preview.kept.some((item) => item.owner === 'preexisting')).toBe(true);
    expect(preview.kept.some((item) => item.owner === 'user')).toBe(true);
    expect(preview.kept.some((item) => item.path === 'D:\\Projects')).toBe(true);
    expect(preview.kept.some((item) => item.path === 'D:\\Backups\\my.sanctumbak')).toBe(true);

    const containers = preview.groups.find((group) => group.id === 'containers');
    expect(containers?.itemKeys.length).toBeGreaterThan(0);
  });

  it('keeps your data in keep-data mode and leaves the app alone in data-only mode', async () => {
    const { inventory } = await scanFixture();

    const keepData = buildUninstallPreview(inventory, 'keep_data');
    expect(keepData.groups.find((group) => group.id === 'data')?.checkedByDefault).toBe(false);
    expect(keepData.groups.find((group) => group.id === 'app')?.checkedByDefault).toBe(true);
    expect(keepData.warnings.join(' ')).toMatch(/keep-data/i);

    const dataOnly = buildUninstallPreview(inventory, 'data_only');
    expect(dataOnly.groups.find((group) => group.id === 'data')?.checkedByDefault).toBe(true);
    expect(dataOnly.groups.find((group) => group.id === 'app')?.checkedByDefault).toBe(false);
    expect(dataOnly.groups.find((group) => group.id === 'app')?.disabledReason).toMatch(
      /stays installed/i,
    );
  });
});

describe('T-30 path safety', () => {
  it('refuses OS roots, the user-profile roots, UNC paths, and relative paths', () => {
    expect(checkPathSafety('C:\\Windows\\System32\\kernel32.dll').safe).toBe(false);
    expect(checkPathSafety('C:\\Program Files\\Something').safe).toBe(false);
    expect(checkPathSafety('C:\\Users\\me').safe).toBe(false);
    expect(checkPathSafety('C:\\Users').safe).toBe(false);
    expect(checkPathSafety('C:\\').safe).toBe(false);
    expect(checkPathSafety('\\\\server\\share\\file').safe).toBe(false);
    expect(checkPathSafety('relative\\path').safe).toBe(false);
    expect(checkPathSafety('').safe).toBe(false);
  });

  it('allows Sanctum folders and keeps path containment boundary-aware', () => {
    const dataDir = 'C:\\Users\\me\\AppData\\Roaming\\SanctumDesktop';
    const inside = `${dataDir}\\bots\\bot-1\\files`;
    expect(checkPathSafety(inside, { allowedRoots: [dataDir] }).safe).toBe(true);
    expect(checkPathSafety(dataDir, { allowedRoots: [dataDir] }).safe).toBe(true);
    expect(
      checkPathSafety('C:\\Users\\me\\AppData\\Roaming\\SanctumDesktopEvil', {
        allowedRoots: [dataDir],
      }).safe,
    ).toBe(false);
  });
});

describe('legacy data-root migration (SanctumDesktop -> .sanctum)', () => {
  function tempAppData(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-migration-test-'));
  }

  it('moves the legacy folder when its daemon is gone', () => {
    const appData = tempAppData();
    try {
      const legacy = path.join(appData, 'SanctumDesktop');
      fs.mkdirSync(path.join(legacy, 'bots'), { recursive: true });
      fs.writeFileSync(path.join(legacy, 'sanctum.db'), 'db');
      fs.writeFileSync(path.join(legacy, 'sanctum.db-wal'), 'wal');
      fs.writeFileSync(path.join(legacy, 'runtime.json'), JSON.stringify({ pid: 999999999 }));
      const result = migrateLegacyDataDir(appData);
      expect(result.migrated).toBe(true);
      expect(fs.existsSync(path.join(appData, '.sanctum', 'sanctum.db'))).toBe(true);
      expect(fs.existsSync(path.join(appData, '.sanctum', 'sanctum.db-wal'))).toBe(true);
      expect(fs.existsSync(legacy)).toBe(false);
      // Idempotent: a second run finds nothing to do.
      expect(migrateLegacyDataDir(appData).migrated).toBe(false);
    } finally {
      fs.rmSync(appData, { recursive: true, force: true });
    }
  });

  it('refuses to move files under a live legacy daemon', () => {
    const appData = tempAppData();
    try {
      const legacy = path.join(appData, 'SanctumDesktop');
      fs.mkdirSync(legacy, { recursive: true });
      fs.writeFileSync(path.join(legacy, 'sanctum.db'), 'db');
      fs.writeFileSync(path.join(legacy, 'runtime.json'), JSON.stringify({ pid: process.pid }));
      const result = migrateLegacyDataDir(appData);
      expect(result.migrated).toBe(false);
      expect(fs.existsSync(path.join(legacy, 'sanctum.db'))).toBe(true);
      expect(fs.existsSync(path.join(appData, '.sanctum', 'sanctum.db'))).toBe(false);
    } finally {
      fs.rmSync(appData, { recursive: true, force: true });
    }
  });
});
