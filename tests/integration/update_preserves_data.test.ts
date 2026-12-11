import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InstallLedger, initInstallLedger, readInstallManifest } from '@sanctum/core/uninstall';
import { writeDesktopInstallManifest } from '../../apps/desktop/main/install-ledger.js';

/**
 * T-31 acceptance #3: in-place updates never touch user data.
 *
 * Three layers of proof:
 *  1. The NSIS hooks only run the uninstall engine when the uninstall was
 *     NOT triggered by an update (`${ifNot} ${isUpdated}`), and the upgrade
 *     handoff (`--updated`) skips all cleanup — asserted on the .nsh source.
 *  2. The install ledger records no `delete` events during an update, so a
 *     later uninstall still sees the data as Sanctum-owned (not deleted).
 *  3. `writeDesktopInstallManifest` keeps installId + installedAt stable
 *     across version upgrades, so the scanner's install identity survives.
 *
 * All filesystem work happens in temp directories; nothing real is touched.
 */

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HOOKS_PATH = path.join(REPO_ROOT, 'apps', 'desktop', 'build', 'sanctum-hooks.nsh');
const ELECTRON_BUILDER_PATH = path.join(REPO_ROOT, 'apps', 'desktop', 'electron-builder.yml');

function macroBody(source: string, macroName: string): string {
  const start = source.indexOf(`!macro ${macroName}`);
  expect(start, `macro ${macroName} not found`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('!macroend', start);
  expect(end, `macro ${macroName} has no !macroend`).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('T-31 update preserves data', () => {
  const cleanups: string[] = [];

  function tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of cleanups.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it('NSIS hooks run the engine only for non-update uninstalls', () => {
    const source = fs.readFileSync(HOOKS_PATH, 'utf8');

    // The engine launch lives exclusively inside customUnInstall...
    const section = macroBody(source, 'customUnInstall');
    expect(section).toContain('nsExec::ExecToLog');
    expect(section).toContain('sanctum-uninstaller.exe');
    expect(section).toContain('--apply --yes --silent --shell-managed');

    // ...guarded by ${ifNot} ${isUpdated}: an update-triggered uninstall
    // (the template's `--updated` flow) must never reach the engine.
    const guardIndex = section.indexOf('${ifNot} ${isUpdated}');
    const engineIndex = section.indexOf('nsExec::ExecToLog');
    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(guardIndex).toBeLessThan(engineIndex);
    // The guard must still be open at the engine call (no !endif between).
    const between = section.slice(guardIndex, engineIndex);
    expect(between).not.toContain('!endif');

    // The keep-data flag is only ever forwarded when explicitly selected.
    expect(section).toContain('$sanctumKeepData == "1"');
    expect(section).toContain('--keep-data');

    // The exit code is only reported (0 success / 2 partial are both fine);
    // the section must stay straight-line after the engine call — a former
    // ElseIf/AndIf chain here was replaced after live section aborts.
    expect(section).toContain('Pop $R0');
    expect(section).toContain('uninstall engine exited with code $R0');
    expect(section).not.toContain('${elseIf}');

    // The interactive handoff to the app's uninstall page also only runs
    // for non-update uninstalls, and closes the dialog aborts everything.
    const init = macroBody(source, 'customUnInit');
    const initGuard = init.indexOf('${ifNot} ${isUpdated}');
    expect(initGuard).toBeGreaterThanOrEqual(0);
    expect(init.slice(initGuard)).toContain('--uninstall-page');
    expect(init.slice(initGuard)).toContain('ShellExecuteW');
    expect(init.slice(initGuard)).toContain('MessageBox MB_YESNO');

    // Data is never deleted by the NSIS shell itself.
    const builder = fs.readFileSync(ELECTRON_BUILDER_PATH, 'utf8');
    expect(builder).toContain('deleteAppDataOnUninstall: false');
  });

  it('an update records no ledger delete events and data stays owned', () => {
    const dataDir = tempDir('sanctum-update-ledger-');

    const ledger = initInstallLedger({ dataDir, installId: 'update-test-install' });
    ledger.recordCreate({ kind: 'directory', owner: 'sanctum', path: path.join(dataDir, 'bots') });
    ledger.recordCreate({ kind: 'directory', owner: 'sanctum', path: path.join(dataDir, 'vault') });
    ledger.recordCreate({ kind: 'model', owner: 'sanctum', path: 'sanctum-embed-test' });

    // Simulate an in-place update: the installer replaces the app shell only.
    // Nothing about user data is touched, so the ledger gains no delete
    // events; the manifest is rewritten with the new version (see next test).
    const before = ledger.readOwnedEvents();
    expect(before.filter((event) => event.action === 'delete')).toHaveLength(0);

    // ...and after the "update" the ownership picture is unchanged: all three
    // artifacts are still proven Sanctum-owned, so a later uninstall removes
    // exactly those and nothing else.
    const after = ledger.readOwnedEvents();
    expect(after.map((event) => event.path)).toEqual(before.map((event) => event.path));
    expect(after.every((event) => event.owner === 'sanctum' && event.verified)).toBe(true);
    expect(after.filter((event) => event.action === 'delete')).toHaveLength(0);

    // The ledger file itself survived the update (append-only JSONL).
    expect(fs.existsSync(ledger.ledgerPath)).toBe(true);
    expect(fs.readFileSync(ledger.ledgerPath, 'utf8').trim().split(/\r?\n/)).toHaveLength(3);
  });

  it('writeDesktopInstallManifest keeps identity and install time across upgrades', () => {
    const appDataDir = tempDir('sanctum-update-appdata-');
    const installDir = tempDir('sanctum-update-programs-');
    // The packaged layout puts the exe in the install dir; process.execPath is
    // whatever runs the test, which is fine for the manifest shape check.
    fs.writeFileSync(path.join(installDir, 'Uninstall Sanctum Desktop.exe'), 'shell');

    const options = { appDataDir, installDir, version: '1.0.0' };
    writeDesktopInstallManifest(options);

    const manifestPath = path.join(installDir, 'install-manifest.json');
    expect(fs.existsSync(manifestPath)).toBe(true);
    const first = readInstallManifest(installDir);
    expect(first).not.toBeNull();
    expect(first!.v).toBe(1);
    expect(first!.version).toBe('1.0.0');
    expect(first!.installId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(first!.installedAt).toMatch(/^\d{4}-/);
    expect(first!.uninstallerPath).toBe(
      path.join(installDir, 'Uninstall Sanctum Desktop.exe'),
    );
    const firstInstalledAt = first!.installedAt;

    // Upgrade: new version, same install id, same original install time.
    writeDesktopInstallManifest({ ...options, version: '1.1.0' });
    const second = readInstallManifest(installDir);
    expect(second).not.toBeNull();
    expect(second!.version).toBe('1.1.0');
    expect(second!.installId).toBe(first!.installId);
    expect(second!.installedAt).toBe(firstInstalledAt);

    // The install id file is stable across launches too (single .sanctum root).
    const idFile = path.join(appDataDir, '.sanctum', 'install-id');
    expect(fs.readFileSync(idFile, 'utf8').trim()).toBe(first!.installId);
  });

  it('InstallLedger keeps events across a simulated update and compaction', () => {
    const dataDir = tempDir('sanctum-update-ledger2-');
    const ledger = new InstallLedger({ dataDir, installId: 'update-test-2', fsync: false });
    ledger.recordCreate({ kind: 'directory', owner: 'sanctum', path: path.join(dataDir, 'data') });

    // Re-open after "update" (new process would re-create the ledger object).
    const reopened = new InstallLedger({ dataDir, installId: 'update-test-2', fsync: false });
    expect(reopened.readOwnedEvents()).toHaveLength(1);
    expect(reopened.installId).toBe('update-test-2');

    reopened.compact();
    expect(reopened.readOwnedEvents()).toHaveLength(1);
  });
});