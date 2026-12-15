import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  UNINSTALL_EXIT_PARTIAL,
  UNINSTALL_EXIT_SUCCESS,
  type OwnershipEvent,
  type UninstallInventory,
  type UninstallItem,
} from '@sanctum/contracts';
import {
  applyPlan,
  buildPlan,
  createDefaultEngineEnvironment,
  defaultSelectedGroups,
  exitCodeForResult,
  isReparsePointSync,
  type EngineEnvironment,
  type InventoryExecResult,
} from '@sanctum/core/uninstall';

/**
 * T-31 acceptance #1: the shared uninstall engine.
 *
 * The engine runs against a real temporary directory tree (so actual
 * deletion, retry, and idempotency are exercised) with an injected `exec`
 * recorder for all OS commands (docker/ollama/reg/taskkill), an injected
 * `removePath` so a "locked" file can be simulated deterministically, and
 * `platform: 'win32'` so the Windows path-safety rules are tested. Nothing
 * outside the sandbox is ever read or written.
 */

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly appData: string;
  readonly localAppData: string;
  readonly programData: string;
  readonly tempDir: string;
  readonly installDir: string;
  readonly dataDir: string;
  readonly startMenu: string;
}

function createSandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-engine-'));
  const home = path.join(root, 'home');
  const appData = path.join(root, 'roaming');
  const localAppData = path.join(root, 'local');
  const programData = path.join(root, 'programdata');
  const tempDir = path.join(root, 'temp');
  const installDir = path.join(localAppData, 'Programs', 'Sanctum Desktop');
  const dataDir = path.join(appData, 'SanctumDesktop');
  const startMenu = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  for (const dir of [home, appData, localAppData, programData, tempDir, installDir, dataDir, startMenu]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { root, home, appData, localAppData, programData, tempDir, installDir, dataDir, startMenu };
}

export function normalizeKey(target: string): string {
  return target.trim().replace(/\//g, '\\').toLowerCase();
}

interface ExecCall {
  readonly command: string;
  readonly args: readonly string[];
}

interface FakeEnvOptions {
  readonly locked?: Set<string>;
  readonly elevated?: boolean;
  readonly installShellManaged?: boolean;
  readonly leftovers?: string[];
  readonly execResponse?: (command: string, args: readonly string[]) => InventoryExecResult;
}

function createFakeEnv(
  sandbox: Sandbox,
  options: FakeEnvOptions = {},
): { env: EngineEnvironment; execCalls: ExecCall[] } {
  const execCalls: ExecCall[] = [];
  const locked = options.locked ?? new Set<string>();
  const env = createDefaultEngineEnvironment({
    platform: 'win32',
    homeDir: sandbox.home,
    appData: sandbox.appData,
    localAppData: sandbox.localAppData,
    programData: sandbox.programData,
    tempDir: sandbox.tempDir,
    installDir: sandbox.installDir,
    dataDir: sandbox.dataDir,
    installShellManaged: options.installShellManaged ?? false,
    isElevated: () => options.elevated ?? false,
    now: () => new Date('2026-12-09T12:00:00.000Z'),
    sleep: async () => {},
    verifyShutdown: async () => options.leftovers ?? [],
    exec: async (command, args) => {
      execCalls.push({ command, args: [...args] });
      if (options.execResponse) return options.execResponse(command, args);
      // Success with empty output: tasklist then reports the process gone.
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    removePath: async (targetPath) => {
      if (locked.has(normalizeKey(targetPath))) {
        return {
          ok: false,
          error: 'The process cannot access the file because it is being used by another process.',
        };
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
  return { env, execCalls };
}

function makeItem(
  overrides: Partial<UninstallItem> &
    Pick<UninstallItem, 'artifactId' | 'kind' | 'label' | 'owner'>,
): UninstallItem {
  return {
    path: null,
    registry: null,
    container: null,
    bytes: null,
    present: true,
    removable: true,
    keepWithKeepData: false,
    sources: ['scan'],
    evidence: null,
    reason: null,
    conflict: null,
    ...overrides,
  };
}

function makeInventory(items: UninstallItem[]): UninstallInventory {
  return {
    v: 1,
    scannedAt: '2026-12-09T10:00:00.000Z',
    platform: 'win32',
    installId: 'engine-test-install',
    items,
    conflicts: [],
    totals: {
      removableBytes: 0,
      keptBytes: 0,
      byOwner: { sanctum: 0, preexisting: 0, user: 0, windows: 0 },
    },
    warnings: [],
  };
}

function ledgerEvent(
  overrides: Partial<OwnershipEvent> & {
    action: OwnershipEvent['action'];
    kind: OwnershipEvent['kind'];
    owner: OwnershipEvent['owner'];
  },
): OwnershipEvent {
  return {
    v: 1,
    id: 'ev-1',
    at: '2026-12-01T00:00:00.000Z',
    installId: 'engine-test-install',
    verified: true,
    path: null,
    registry: null,
    container: null,
    bytes: null,
    sha256: null,
    details: null,
    ...overrides,
  };
}

describe('T-31 uninstall engine', () => {
  const sandboxes: string[] = [];

  function sandbox(): Sandbox {
    const box = createSandbox();
    sandboxes.push(box.root);
    return box;
  }

  afterEach(() => {
    for (const root of sandboxes.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('delete_all removes only Sanctum-owned artifacts and never prunes', async () => {
    const box = sandbox();
    fs.writeFileSync(path.join(box.installDir, 'sanctum.exe'), 'exe');
    const shortcut = path.join(box.startMenu, 'Sanctum Desktop.lnk');
    fs.writeFileSync(shortcut, 'lnk');
    fs.writeFileSync(path.join(box.dataDir, 'chats.db'), 'db');
    fs.mkdirSync(path.join(box.dataDir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(box.dataDir, 'backups', 'backup-1.zip'), 'zip');
    fs.mkdirSync(path.join(box.dataDir, 'working'), { recursive: true });
    fs.writeFileSync(path.join(box.dataDir, 'working', 'scratch.txt'), 'x');
    fs.mkdirSync(path.join(box.dataDir, 'vault'), { recursive: true });
    fs.writeFileSync(path.join(box.dataDir, 'vault', 'cred.bin'), 'cred');
    fs.mkdirSync(path.join(box.dataDir, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(box.dataDir, 'cache', 'blob.bin'), 'blob');
    fs.mkdirSync(path.join(box.home, 'Documents'), { recursive: true });
    const notes = path.join(box.home, 'Documents', 'my-notes.txt');
    fs.writeFileSync(notes, 'mine');

    const items = [
      makeItem({ artifactId: 'A1', kind: 'install_dir', label: 'App files', owner: 'sanctum', path: box.installDir }),
      makeItem({ artifactId: 'A2', kind: 'shortcut', label: 'Start menu', owner: 'sanctum', path: shortcut }),
      makeItem({ artifactId: 'B1', kind: 'directory', label: 'Data', owner: 'sanctum', path: box.dataDir, keepWithKeepData: true }),
      makeItem({ artifactId: 'B2', kind: 'backup_export', label: 'Backups', owner: 'sanctum', path: path.join(box.dataDir, 'backups'), keepWithKeepData: true }),
      makeItem({ artifactId: 'B3', kind: 'working_folder', label: 'Working', owner: 'sanctum', path: path.join(box.dataDir, 'working'), keepWithKeepData: true }),
      makeItem({ artifactId: 'B4', kind: 'credential', label: 'Vault', owner: 'sanctum', path: path.join(box.dataDir, 'vault'), keepWithKeepData: true }),
      makeItem({ artifactId: 'B5', kind: 'cache', label: 'Cache', owner: 'sanctum', path: path.join(box.dataDir, 'cache') }),
      makeItem({ artifactId: 'C1', kind: 'registry_key', label: 'HKCU key', owner: 'sanctum', registry: { hive: 'HKCU', key: 'Software\\Sanctum' } }),
      makeItem({ artifactId: 'D1', kind: 'process', label: 'App process', owner: 'sanctum', evidence: 'PID 4242 from install dir' }),
      makeItem({ artifactId: 'D7', kind: 'container', label: 'Bot container', owner: 'sanctum', container: { engine: 'docker', name: 'sanctum-bot-1' } }),
      makeItem({ artifactId: 'D8', kind: 'volume', label: 'Bot volume', owner: 'sanctum', container: { engine: 'docker', volume: 'sanctum-bot-1-data' }, keepWithKeepData: true }),
      makeItem({ artifactId: 'D9', kind: 'image', label: 'Bot image', owner: 'sanctum', container: { engine: 'docker', image: 'sanctum/bot:1.0.0' } }),
      makeItem({ artifactId: 'N1', kind: 'network', label: 'Sanctum network', owner: 'sanctum', container: { engine: 'docker', network: 'sanctum-net' } }),
      makeItem({ artifactId: 'E1', kind: 'model', label: 'Old model', owner: 'preexisting', path: 'llama2:latest' }),
      makeItem({ artifactId: 'U1', kind: 'file', label: 'My notes', owner: 'user', path: notes }),
      makeItem({ artifactId: 'W1', kind: 'file', label: 'Windows file', owner: 'windows', path: 'C:\\Windows\\System32\\config\\SOFTWARE' }),
    ];
    const ledger = {
      readOwnedEvents: () => [
        ledgerEvent({ id: 'ev-model', action: 'create', kind: 'model', owner: 'sanctum', path: 'sanctum-embed-test' }),
        ledgerEvent({ id: 'ev-old', action: 'create', kind: 'model', owner: 'preexisting', path: 'llama2:latest' }),
        ledgerEvent({ id: 'ev-unverified', action: 'create', kind: 'model', owner: 'sanctum', path: 'not-proven', verified: false }),
      ],
    };

    const { env, execCalls } = createFakeEnv(box);
    const plan = buildPlan(makeInventory(items), { mode: 'delete_all', ledger, env });
    const resultPath = path.join(box.root, 'result.json');
    const result = await applyPlan(plan, { env, resultPath });

    expect(result.status).toBe('success');
    expect(exitCodeForResult(result)).toBe(UNINSTALL_EXIT_SUCCESS);
    expect(result.couldNotRemove).toEqual([]);

    const removedPaths = new Set(result.removed.map((entry) => entry.path ?? ''));
    expect(removedPaths.has(box.installDir)).toBe(true);
    expect(removedPaths.has(shortcut)).toBe(true);
    expect(removedPaths.has(box.dataDir)).toBe(true);
    // The ledger-proven model is the only model removed.
    const modelRemovals = result.removed.filter((entry) => entry.path === 'sanctum-embed-test');
    expect(modelRemovals).toHaveLength(1);

    const keptReasons = result.kept.map((entry) => `${entry.artifactId}:${entry.reason}`);
    expect(keptReasons.some((entry) => entry.startsWith('U1:') && /Yours/i.test(entry))).toBe(true);
    expect(keptReasons.some((entry) => entry.startsWith('W1:'))).toBe(true);
    expect(keptReasons.some((entry) => entry.startsWith('E1:') && /before Sanctum/i.test(entry))).toBe(true);
    expect(keptReasons.some((entry) => entry.startsWith('N1:') && /never removed/i.test(entry))).toBe(true);

    // Real filesystem: Sanctum-owned tree gone, user file untouched.
    expect(fs.existsSync(box.installDir)).toBe(false);
    expect(fs.existsSync(shortcut)).toBe(false);
    expect(fs.existsSync(box.dataDir)).toBe(false);
    expect(fs.readFileSync(notes, 'utf8')).toBe('mine');

    // Exact-name container/volume/image/model/registry calls; never a prune.
    expect(execCalls).toContainEqual({ command: 'docker', args: ['rm', '-f', '-v', 'sanctum-bot-1'] });
    expect(execCalls).toContainEqual({ command: 'docker', args: ['volume', 'rm', 'sanctum-bot-1-data'] });
    expect(execCalls).toContainEqual({ command: 'docker', args: ['rmi', 'sanctum/bot:1.0.0'] });
    expect(execCalls.filter((call) => call.command === 'ollama')).toEqual([
      { command: 'ollama', args: ['rm', 'sanctum-embed-test'] },
    ]);
    expect(execCalls).toContainEqual({
      command: 'reg.exe',
      args: ['delete', 'HKEY_CURRENT_USER\\Software\\Sanctum', '/f'],
    });
    expect(execCalls).toContainEqual({ command: 'taskkill.exe', args: ['/PID', '4242'] });
    for (const call of execCalls) {
      expect(call.args.some((arg) => arg.toLowerCase().includes('prune')), call.command).toBe(false);
      expect(call.args).not.toContain('system');
    }

    // Result JSON written with the same content.
    const written = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as { status: string };
    expect(written.status).toBe('success');
  });

  it('keep_data preserves data, volumes, backups, and working folders', async () => {
    const box = sandbox();
    fs.writeFileSync(path.join(box.installDir, 'sanctum.exe'), 'exe');
    fs.writeFileSync(path.join(box.dataDir, 'chats.db'), 'db');
    fs.mkdirSync(path.join(box.dataDir, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(box.dataDir, 'backups', 'backup-1.zip'), 'zip');
    fs.mkdirSync(path.join(box.dataDir, 'working'), { recursive: true });
    fs.writeFileSync(path.join(box.dataDir, 'working', 'scratch.txt'), 'x');
    fs.mkdirSync(path.join(box.dataDir, 'vault'), { recursive: true });
    fs.writeFileSync(path.join(box.dataDir, 'vault', 'cred.bin'), 'cred');

    const items = [
      makeItem({ artifactId: 'A1', kind: 'install_dir', label: 'App files', owner: 'sanctum', path: box.installDir }),
      makeItem({ artifactId: 'B1', kind: 'directory', label: 'Data', owner: 'sanctum', path: box.dataDir, keepWithKeepData: true }),
      makeItem({ artifactId: 'B2', kind: 'backup_export', label: 'Backups', owner: 'sanctum', path: path.join(box.dataDir, 'backups'), keepWithKeepData: true }),
      makeItem({ artifactId: 'B3', kind: 'working_folder', label: 'Working', owner: 'sanctum', path: path.join(box.dataDir, 'working'), keepWithKeepData: true }),
      makeItem({ artifactId: 'B4', kind: 'credential', label: 'Vault', owner: 'sanctum', path: path.join(box.dataDir, 'vault'), keepWithKeepData: true }),
      makeItem({ artifactId: 'D7', kind: 'container', label: 'Bot container', owner: 'sanctum', container: { engine: 'docker', name: 'sanctum-bot-1' } }),
      makeItem({ artifactId: 'D8', kind: 'volume', label: 'Bot volume', owner: 'sanctum', container: { engine: 'docker', volume: 'sanctum-bot-1-data' }, keepWithKeepData: true }),
    ];

    const { env, execCalls } = createFakeEnv(box);
    const plan = buildPlan(makeInventory(items), { mode: 'keep_data', env });
    const result = await applyPlan(plan, { env, resultPath: path.join(box.root, 'result.json') });

    expect(result.status).toBe('success');
    const removedIds = new Set(result.removed.map((entry) => entry.artifactId));
    expect(removedIds.has('A1')).toBe(true);
    expect(removedIds.has('D7')).toBe(true);
    for (const id of ['B1', 'B2', 'B3', 'B4', 'D8']) {
      expect(removedIds.has(id), id).toBe(false);
    }
    // Data-group items are refused because the group itself is unchecked in
    // keep_data mode; keepWithKeepData items in selected groups (the volume)
    // carry the explicit "keep your data" reason.
    expect(result.kept.find((entry) => entry.artifactId === 'B1')?.reason).toMatch(
      /Not selected for removal \(keep_data mode\)/i,
    );
    expect(result.kept.find((entry) => entry.artifactId === 'D8')?.reason).toMatch(
      /keep your data/i,
    );

    // The container is removed by exact name; the volume is never touched.
    expect(execCalls).toContainEqual({ command: 'docker', args: ['rm', '-f', '-v', 'sanctum-bot-1'] });
    expect(execCalls.some((call) => call.args.includes('sanctum-bot-1-data'))).toBe(false);

    // Real filesystem: everything under dataDir survives.
    expect(fs.readFileSync(path.join(box.dataDir, 'chats.db'), 'utf8')).toBe('db');
    expect(fs.existsSync(path.join(box.dataDir, 'backups', 'backup-1.zip'))).toBe(true);
    expect(fs.existsSync(path.join(box.dataDir, 'working', 'scratch.txt'))).toBe(true);
    expect(fs.existsSync(path.join(box.dataDir, 'vault', 'cred.bin'))).toBe(true);
  });

  it('data_only removes data/containers/caches only and keeps the app installed', async () => {
    expect(defaultSelectedGroups('delete_all')).toHaveLength(7);
    expect(defaultSelectedGroups('keep_data')).not.toContain('data');
    expect(defaultSelectedGroups('data_only')).toEqual(['data', 'containers', 'caches']);

    const box = sandbox();
    fs.writeFileSync(path.join(box.installDir, 'sanctum.exe'), 'exe');
    fs.writeFileSync(path.join(box.dataDir, 'chats.db'), 'db');

    const items = [
      makeItem({ artifactId: 'A1', kind: 'install_dir', label: 'App files', owner: 'sanctum', path: box.installDir }),
      makeItem({ artifactId: 'B1', kind: 'directory', label: 'Data', owner: 'sanctum', path: box.dataDir, keepWithKeepData: true }),
      makeItem({ artifactId: 'D7', kind: 'container', label: 'Bot container', owner: 'sanctum', container: { engine: 'docker', name: 'sanctum-bot-1' } }),
      makeItem({ artifactId: 'D1', kind: 'process', label: 'Daemon', owner: 'sanctum', evidence: 'PID 4343 daemon' }),
    ];

    const { env, execCalls } = createFakeEnv(box);
    // Explicit selection so the process step reaches the plan; with
    // `shutdown: false` the engine must keep the running daemon untouched.
    const plan = buildPlan(makeInventory(items), {
      mode: 'data_only',
      selectedGroups: ['data', 'containers', 'system'],
      env,
    });
    const result = await applyPlan(plan, {
      env,
      shutdown: false,
      resultPath: path.join(box.root, 'result.json'),
    });

    const removedIds = new Set(result.removed.map((entry) => entry.artifactId));
    expect(removedIds.has('B1')).toBe(true);
    expect(removedIds.has('D7')).toBe(true);
    expect(result.kept.find((entry) => entry.artifactId === 'A1')?.reason).toMatch(
      /Not selected for removal/i,
    );
    expect(result.kept.find((entry) => entry.artifactId === 'D1')?.reason).toMatch(
      /Shutdown disabled/i,
    );
    expect(execCalls.some((call) => call.command === 'taskkill.exe')).toBe(false);
    expect(fs.existsSync(box.installDir)).toBe(true);
    expect(fs.existsSync(box.dataDir)).toBe(false);
  });

  it('never kills its own process (shell-managed uninstaller lives in install dir)', async () => {
    const box = sandbox();
    fs.writeFileSync(path.join(box.dataDir, 'chats.db'), 'db');
    const selfItem = makeItem({
      artifactId: 'D1',
      kind: 'process',
      label: 'Sanctum process',
      owner: 'sanctum',
      path: path.join(box.installDir, 'resources', 'uninstaller', 'sanctum-uninstaller.exe'),
      evidence: `PID ${process.pid}`,
    });
    const dataItem = makeItem({
      artifactId: 'B1',
      kind: 'directory',
      label: 'Data',
      owner: 'sanctum',
      path: box.dataDir,
      keepWithKeepData: true,
    });
    const { env, execCalls } = createFakeEnv(box);
    const plan = buildPlan(makeInventory([selfItem, dataItem]), { mode: 'delete_all', env });
    expect(plan.steps.some((step) => step.action === 'kill_process')).toBe(false);
    expect(plan.kept.find((entry) => entry.artifactId === 'D1')?.reason).toMatch(/running uninstaller/i);
    // The NSIS launcher (our parent in shell-managed mode) is also refused.
    const parentItem = makeItem({
      artifactId: 'D1',
      kind: 'process',
      label: 'Sanctum process',
      owner: 'sanctum',
      path: path.join(box.installDir, 'Uninstall Sanctum Desktop.exe'),
      evidence: `PID ${process.ppid}`,
    });
    const parentPlan = buildPlan(makeInventory([parentItem]), { mode: 'delete_all', env });
    expect(parentPlan.steps.some((step) => step.action === 'kill_process')).toBe(false);
    expect(parentPlan.kept.find((entry) => entry.artifactId === 'D1')?.reason).toMatch(
      /running uninstaller/i,
    );
    const result = await applyPlan(plan, {
      env,
      resultPath: path.join(box.root, 'result.json'),
    });
    expect(result.status).toBe('success');
    expect(execCalls.some((call) => call.command === 'taskkill.exe')).toBe(false);
    expect(fs.existsSync(box.dataDir)).toBe(false);
  });

  it('refuses traversal, UNC, drive roots, profile roots, and reparse points at plan time', () => {
    const box = sandbox();
    // Real junction (reparse point) inside dataDir pointing at a real target.
    const targetDir = path.join(box.root, 'outside-target');
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, 'keep-me.txt'), 'keep');
    const junction = path.join(box.dataDir, 'reparse-link');
    fs.symlinkSync(targetDir, junction, 'junction');
    expect(isReparsePointSync(junction)).toBe(true);

    const items = [
      makeItem({ artifactId: 'T1', kind: 'directory', label: 'Traversal', owner: 'sanctum', path: `${box.dataDir}\\..\\..\\evil\\x` }),
      makeItem({ artifactId: 'T2', kind: 'file', label: 'UNC', owner: 'sanctum', path: '\\\\fileserver\\share\\sanctum' }),
      makeItem({ artifactId: 'T3', kind: 'directory', label: 'Drive root', owner: 'sanctum', path: 'C:\\' }),
      makeItem({ artifactId: 'T4', kind: 'directory', label: 'Profile root', owner: 'sanctum', path: 'C:\\Users\\me' }),
      makeItem({ artifactId: 'T5', kind: 'file', label: 'Elsewhere', owner: 'sanctum', path: path.join(os.tmpdir(), 'not-sanctum-dir', 'x.txt') }),
      makeItem({ artifactId: 'T6', kind: 'directory', label: 'Junction', owner: 'sanctum', path: junction }),
    ];

    const { env } = createFakeEnv(box);
    const plan = buildPlan(makeInventory(items), { mode: 'delete_all', env });
    expect(plan.steps).toEqual([]);

    const reasonFor = (artifactId: string): string =>
      plan.kept.find((entry) => entry.artifactId === artifactId)?.reason ?? '';
    expect(reasonFor('T1')).toMatch(/traversal/i);
    expect(reasonFor('T2')).toMatch(/UNC/i);
    expect(reasonFor('T3')).toMatch(/drive root/i);
    expect(reasonFor('T4')).toMatch(/profile root/i);
    expect(reasonFor('T5')).toMatch(/outside the approved Sanctum roots/i);
    expect(reasonFor('T6')).toMatch(/reparse point/i);

    // The junction target is untouched.
    expect(fs.readFileSync(path.join(targetDir, 'keep-me.txt'), 'utf8')).toBe('keep');
  });

  it('installShellManaged keeps install-dir paths for the NSIS shell', async () => {
    const box = sandbox();
    fs.writeFileSync(path.join(box.installDir, 'sanctum.exe'), 'exe');
    fs.writeFileSync(path.join(box.dataDir, 'chats.db'), 'db');

    const items = [
      makeItem({ artifactId: 'A1', kind: 'install_dir', label: 'App files', owner: 'sanctum', path: box.installDir }),
      makeItem({ artifactId: 'B1', kind: 'directory', label: 'Data', owner: 'sanctum', path: box.dataDir, keepWithKeepData: true }),
    ];

    const { env } = createFakeEnv(box, { installShellManaged: true });
    const plan = buildPlan(makeInventory(items), { mode: 'delete_all', env });
    const result = await applyPlan(plan, { env, resultPath: path.join(box.root, 'result.json') });

    expect(result.kept.find((entry) => entry.artifactId === 'A1')?.reason).toMatch(/installer shell/i);
    expect(result.removed.some((entry) => entry.artifactId === 'B1')).toBe(true);
    expect(fs.existsSync(box.installDir)).toBe(true);
    expect(fs.existsSync(box.dataDir)).toBe(false);
  });

  it('reports partial (exit 2) when elevation is required and missing', async () => {
    const box = sandbox();
    const items = [
      makeItem({ artifactId: 'F1', kind: 'firewall_rule', label: 'Firewall', owner: 'sanctum', path: 'Sanctum Desktop' }),
      makeItem({ artifactId: 'C2', kind: 'registry_key', label: 'HKLM key', owner: 'sanctum', registry: { hive: 'HKLM', key: 'Software\\Sanctum' } }),
    ];

    const notElevated = createFakeEnv(box, { elevated: false });
    const plan = buildPlan(makeInventory(items), { mode: 'delete_all', env: notElevated.env });
    const result = await applyPlan(plan, {
      env: notElevated.env,
      resultPath: path.join(box.root, 'result.json'),
    });
    expect(result.status).toBe('partial');
    expect(result.couldNotRemove).toHaveLength(2);
    for (const entry of result.couldNotRemove) {
      expect(entry.reason).toMatch(/administrator/i);
    }
    expect(exitCodeForResult(result)).toBe(UNINSTALL_EXIT_PARTIAL);
    expect(notElevated.execCalls).toEqual([]);

    const elevated = createFakeEnv(box, { elevated: true });
    const plan2 = buildPlan(makeInventory(items), { mode: 'delete_all', env: elevated.env });
    const result2 = await applyPlan(plan2, {
      env: elevated.env,
      resultPath: path.join(box.root, 'result2.json'),
    });
    expect(result2.status).toBe('success');
    expect(elevated.execCalls).toContainEqual({
      command: 'netsh.exe',
      args: ['advfirewall', 'firewall', 'delete', 'name=Sanctum Desktop'],
    });
    expect(elevated.execCalls).toContainEqual({
      command: 'reg.exe',
      args: ['delete', 'HKEY_LOCAL_MACHINE\\Software\\Sanctum', '/f'],
    });
    expect(exitCodeForResult(result2)).toBe(UNINSTALL_EXIT_SUCCESS);
  });

  it('a second run against the same inventory is a clean no-op', async () => {
    const box = sandbox();
    fs.writeFileSync(path.join(box.installDir, 'sanctum.exe'), 'exe');
    fs.writeFileSync(path.join(box.dataDir, 'chats.db'), 'db');

    const items = [
      makeItem({ artifactId: 'A1', kind: 'install_dir', label: 'App files', owner: 'sanctum', path: box.installDir }),
      makeItem({ artifactId: 'B1', kind: 'directory', label: 'Data', owner: 'sanctum', path: box.dataDir, keepWithKeepData: true }),
    ];

    const { env } = createFakeEnv(box);
    const first = await applyPlan(buildPlan(makeInventory(items), { mode: 'delete_all', env }), {
      env,
      resultPath: path.join(box.root, 'result.json'),
    });
    expect(first.status).toBe('success');

    const second = await applyPlan(buildPlan(makeInventory(items), { mode: 'delete_all', env }), {
      env,
      resultPath: path.join(box.root, 'result2.json'),
    });
    expect(second.status).toBe('success');
    expect(second.couldNotRemove).toEqual([]);
    expect(second.removed.every((entry) => /Already absent|Deleted|stopped|absent/i.test(entry.reason))).toBe(true);
    expect(exitCodeForResult(second)).toBe(UNINSTALL_EXIT_SUCCESS);
  });
});