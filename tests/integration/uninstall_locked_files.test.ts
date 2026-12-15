import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  UNINSTALL_EXIT_PARTIAL,
  UNINSTALL_EXIT_SUCCESS,
  type UninstallInventory,
  type UninstallItem,
} from '@sanctum/contracts';
import {
  applyPlan,
  buildPlan,
  createDefaultEngineEnvironment,
  exitCodeForResult,
  pendingCleanupJobPath,
  resumePendingCleanupJob,
  runOnceValueName,
  type EngineEnvironment,
  type PendingCleanupJobFile,
} from '@sanctum/core/uninstall';

/**
 * T-31 acceptance #2: locked files never block the uninstall and are never
 * reported as removed.
 *
 * Windows opens files with FILE_SHARE_DELETE from Node, so an in-process open
 * handle does not block deletion; the lock is therefore simulated
 * deterministically through the injectable `removePath` (exactly the seam the
 * engine exposes for this). Everything else — job file, RunOnce scheduling,
 * result JSON, resume semantics — runs for real inside a temp sandbox.
 */

const RUN_ONCE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-locked-'));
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

function normalizeKey(target: string): string {
  return target.trim().replace(/\//g, '\\').toLowerCase();
}

interface ExecCall {
  readonly command: string;
  readonly args: readonly string[];
}

function createFakeEnv(
  sandbox: Sandbox,
  options: { locked: Set<string>; elevated?: boolean },
): { env: EngineEnvironment; execCalls: ExecCall[] } {
  const execCalls: ExecCall[] = [];
  const env = createDefaultEngineEnvironment({
    platform: 'win32',
    homeDir: sandbox.home,
    appData: sandbox.appData,
    localAppData: sandbox.localAppData,
    programData: sandbox.programData,
    tempDir: sandbox.tempDir,
    installDir: sandbox.installDir,
    dataDir: sandbox.dataDir,
    isElevated: () => options.elevated ?? false,
    now: () => new Date('2026-12-09T12:00:00.000Z'),
    sleep: async () => {},
    verifyShutdown: async () => [],
    exec: async (command, args) => {
      execCalls.push({ command, args: [...args] });
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    removePath: async (targetPath) => {
      if (options.locked.has(normalizeKey(targetPath))) {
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
    installId: 'locked-test-install',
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

describe('T-31 locked files and resume jobs', () => {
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

  function setupLockedData(box: Sandbox): { keepDir: string; lockedDir: string; locked: Set<string> } {
    const keepDir = path.join(box.dataDir, 'keep-folder');
    const lockedDir = path.join(box.dataDir, 'locked-folder');
    fs.mkdirSync(keepDir, { recursive: true });
    fs.writeFileSync(path.join(keepDir, 'chat.txt'), 'chat');
    fs.mkdirSync(lockedDir, { recursive: true });
    fs.writeFileSync(path.join(lockedDir, 'open.bin'), 'open');
    const locked = new Set<string>([normalizeKey(lockedDir)]);
    return { keepDir, lockedDir, locked };
  }

  function lockedItems(box: Sandbox): UninstallItem[] {
    return [
      makeItem({ artifactId: 'B1', kind: 'directory', label: 'Free data', owner: 'sanctum', path: path.join(box.dataDir, 'keep-folder') }),
      makeItem({ artifactId: 'B2', kind: 'directory', label: 'Locked data', owner: 'sanctum', path: path.join(box.dataDir, 'locked-folder') }),
    ];
  }

  it('defers locked files to a RunOnce resume job and never reports success', async () => {
    const box = sandbox();
    const { keepDir, lockedDir, locked } = setupLockedData(box);
    const { env, execCalls } = createFakeEnv(box, { locked });

    const plan = buildPlan(makeInventory(lockedItems(box)), { mode: 'delete_all', env });
    const resultPath = path.join(box.root, 'result.json');
    const result = await applyPlan(plan, {
      env,
      shutdown: false,
      resultPath,
      jobId: 'test-job-1',
    });

    // Never success while anything could not be removed.
    expect(result.status).toBe('partial');
    expect(exitCodeForResult(result)).toBe(UNINSTALL_EXIT_PARTIAL);
    expect(result.couldNotRemove).toHaveLength(1);
    const deferredEntry = result.couldNotRemove[0]!;
    expect(deferredEntry.path).toBe(lockedDir);
    expect(deferredEntry.deferred).toBe(true);
    expect(deferredEntry.reason).toMatch(/Locked or in use after retries/i);
    expect(result.pendingCleanup).toBe(true);
    expect(result.pendingCleanupJobId).toBe('test-job-1');

    // The free folder was removed for real; the locked one is still on disk.
    expect(fs.existsSync(keepDir)).toBe(false);
    expect(fs.existsSync(lockedDir)).toBe(true);

    // Job file written with the deferred path.
    const jobFile = pendingCleanupJobPath(env, 'test-job-1');
    expect(fs.existsSync(jobFile)).toBe(true);
    const job = JSON.parse(fs.readFileSync(jobFile, 'utf8')) as PendingCleanupJobFile;
    expect(job.v).toBe(1);
    expect(job.jobId).toBe('test-job-1');
    expect(job.paths).toEqual([{ path: lockedDir, label: 'Locked data' }]);

    // Per-user RunOnce scheduled (no admin needed); PFRO NOT attempted.
    const runOnceCall = execCalls.find((call) => call.command === 'reg.exe');
    expect(runOnceCall).toBeDefined();
    expect(runOnceCall!.args[0]).toBe('add');
    expect(runOnceCall!.args[1]).toBe(RUN_ONCE_KEY);
    expect(runOnceCall!.args).toContain('/v');
    expect(runOnceCall!.args).toContain(runOnceValueName('test-job-1'));
    const script = runOnceCall!.args[runOnceCall!.args.indexOf('/d') + 1] ?? '';
    expect(script).toContain(jobFile);
    expect(script).toContain('Remove-Item');
    expect(execCalls.some((call) => call.command === 'powershell.exe')).toBe(false);

    // Result JSON on disk mirrors the partial result.
    const written = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as {
      status: string;
      couldNotRemove: Array<{ path: string; deferred?: boolean }>;
    };
    expect(written.status).toBe('partial');
    expect(written.couldNotRemove[0]?.path).toBe(lockedDir);
    expect(written.couldNotRemove[0]?.deferred).toBe(true);
  });

  it('only attempts PendingFileRenameOperations when already elevated', async () => {
    const box = sandbox();
    const { lockedDir, locked } = setupLockedData(box);
    const { env, execCalls } = createFakeEnv(box, { locked, elevated: true });

    const plan = buildPlan(makeInventory(lockedItems(box)), { mode: 'delete_all', env });
    const result = await applyPlan(plan, {
      env,
      shutdown: false,
      resultPath: path.join(box.root, 'result.json'),
      jobId: 'test-job-2',
    });
    expect(result.status).toBe('partial');

    const pfroCall = execCalls.find(
      (call) =>
        call.command === 'powershell.exe' &&
        call.args.some((arg) => arg.includes('PendingFileRenameOperations')),
    );
    expect(pfroCall).toBeDefined();
    const script = pfroCall!.args.join(' ');
    expect(script).toContain(lockedDir);
    expect(fs.existsSync(lockedDir)).toBe(true);
  });

  it('resume retries: stays partial while locked, succeeds after unlock', async () => {
    const box = sandbox();
    const { lockedDir, locked } = setupLockedData(box);
    const { env, execCalls } = createFakeEnv(box, { locked });

    const plan = buildPlan(makeInventory(lockedItems(box)), { mode: 'delete_all', env });
    await applyPlan(plan, {
      env,
      shutdown: false,
      resultPath: path.join(box.root, 'result.json'),
      jobId: 'test-job-3',
    });
    const jobFile = pendingCleanupJobPath(env, 'test-job-3');

    // First resume while the file is still locked: partial, job kept for retry.
    const stillLocked = await resumePendingCleanupJob({
      jobId: 'test-job-3',
      env,
      resultPath: path.join(box.root, 'resume-1.json'),
    });
    expect(stillLocked.status).toBe('partial');
    expect(exitCodeForResult(stillLocked)).toBe(UNINSTALL_EXIT_PARTIAL);
    expect(stillLocked.couldNotRemove[0]?.reason).toMatch(/Still locked during resume/i);
    expect(fs.existsSync(jobFile)).toBe(true);

    // Unlock, then resume for real.
    locked.delete(normalizeKey(lockedDir));
    const resumed = await resumePendingCleanupJob({
      jobId: 'test-job-3',
      env,
      resultPath: path.join(box.root, 'resume-2.json'),
    });
    expect(resumed.status).toBe('success');
    expect(exitCodeForResult(resumed)).toBe(UNINSTALL_EXIT_SUCCESS);
    expect(resumed.removed.some((entry) => entry.path === lockedDir)).toBe(true);
    expect(resumed.couldNotRemove).toEqual([]);
    expect(resumed.pendingCleanup).toBe(false);
    expect(fs.existsSync(lockedDir)).toBe(false);
    expect(fs.existsSync(jobFile)).toBe(false);

    // RunOnce entry cleared on success.
    expect(execCalls).toContainEqual({
      command: 'reg.exe',
      args: ['delete', RUN_ONCE_KEY, '/v', runOnceValueName('test-job-3'), '/f'],
    });
    const written = JSON.parse(
      fs.readFileSync(path.join(box.root, 'resume-2.json'), 'utf8'),
    ) as { status: string };
    expect(written.status).toBe('success');
  });

  it('resume validates the job id and the job file', async () => {
    const box = sandbox();
    const { env } = createFakeEnv(box, { locked: new Set() });

    await expect(
      resumePendingCleanupJob({ jobId: '../evil', env, writeResult: false }),
    ).rejects.toThrow(/Invalid resume job id/i);
    await expect(
      resumePendingCleanupJob({ jobId: 'no-such-job', env, writeResult: false }),
    ).rejects.toThrow(/not found/i);
  });

  it('maps results to exit codes 0 (success) and 2 (partial)', () => {
    const base = {
      v: 1 as const,
      completedAt: '2026-12-09T12:00:00.000Z',
      mode: 'delete_all' as const,
      removed: [],
      kept: [],
      couldNotRemove: [],
      warnings: [],
    };
    expect(
      exitCodeForResult({ ...base, status: 'success', pendingCleanup: false }),
    ).toBe(UNINSTALL_EXIT_SUCCESS);
    expect(
      exitCodeForResult({ ...base, status: 'partial', pendingCleanup: true }),
    ).toBe(UNINSTALL_EXIT_PARTIAL);
  });
});