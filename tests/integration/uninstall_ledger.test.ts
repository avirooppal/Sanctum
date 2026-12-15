import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InstallLedger,
  ensureOwnershipMarker,
  isSecretLikeKey,
  ownershipIdentity,
  readInstallManifest,
  readOwnershipMarker,
  resolveInstallId,
} from '@sanctum/core/uninstall';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('T-30 InstallLedger: append-only ownership record', () => {
  it('round-trips create/adopt/delete/keep events and survives a restart', () => {
    const dataDir = makeTempDir('sanctum-ledger-');
    const ledger = new InstallLedger({ dataDir, fsync: false });

    const created = ledger.recordCreate({
      kind: 'container',
      owner: 'sanctum',
      path: null,
      container: { engine: 'docker', name: 'sanctum-searxng', image: 'searxng/searxng:latest' },
    });
    ledger.recordAdopt({
      kind: 'model',
      owner: 'preexisting',
      path: 'C:\\Users\\me\\.ollama\\models',
    });
    ledger.recordKeep({
      kind: 'working_folder',
      owner: 'user',
      path: 'D:\\Projects',
    });
    ledger.recordDelete({
      kind: 'container',
      owner: 'sanctum',
      container: { engine: 'docker', name: 'sanctum-searxng' },
    });

    expect(created.installId).toBe(ledger.installId);
    expect(created.v).toBe(1);
    expect(created.id.startsWith('evt_')).toBe(true);

    const reopened = new InstallLedger({ dataDir, fsync: false });
    expect(reopened.installId).toBe(ledger.installId);
    const read = reopened.readAll();
    expect(read.events).toHaveLength(4);
    expect(read.conflicts).toHaveLength(0);
    expect(read.events.map((event) => event.action)).toEqual([
      'create',
      'adopt',
      'keep',
      'delete',
    ]);
    expect(reopened.readOwnedEvents()).toHaveLength(4);
  });

  it('reuses an existing install id and generates a UUID when none exists', () => {
    const dataDir = makeTempDir('sanctum-installid-');
    const first = resolveInstallId(dataDir);
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    expect(resolveInstallId(dataDir)).toBe(first);
    expect(resolveInstallId(dataDir, 'explicit-id')).toBe('explicit-id');
  });

  it('ignores a torn final line but flags a corrupt complete line', () => {
    const dataDir = makeTempDir('sanctum-ledger-torn-');
    const ledger = new InstallLedger({ dataDir, fsync: false });
    ledger.recordCreate({ kind: 'file', owner: 'sanctum', path: 'C:\\Temp\\a.txt' });

    fs.appendFileSync(ledger.ledgerPath, '{"v":1,"id":"evt_torn","at":"2026-', 'utf8');
    const tornRead = ledger.readAll();
    expect(tornRead.events).toHaveLength(1);
    expect(tornRead.warnings.join(' ')).toMatch(/torn final ledger line/i);

    fs.appendFileSync(ledger.ledgerPath, '\nnot-json\n', 'utf8');
    const corruptRead = ledger.readAll();
    expect(corruptRead.events).toHaveLength(1);
    expect(corruptRead.conflicts.some((conflict) => /Corrupt ledger line/i.test(conflict.message))).toBe(
      true,
    );
  });

  it('flags forged or schema-invalid entries as conflicts instead of trusting them', () => {
    const dataDir = makeTempDir('sanctum-ledger-forged-');
    const ledger = new InstallLedger({ dataDir, fsync: false });
    const forged = {
      v: 1,
      id: 'evt_forged',
      at: '2026-12-09T10:00:00.000Z',
      installId: 'another-install',
      action: 'create',
      kind: 'directory',
      owner: 'sanctum',
      path: 'C:\\Users\\me\\Documents',
      verified: true,
    };
    const invalid = { ...forged, id: 'evt_invalid', installId: ledger.installId, extra: 'field' };
    fs.writeFileSync(
      ledger.ledgerPath,
      `${JSON.stringify(forged)}\n${JSON.stringify(invalid)}\n`,
      'utf8',
    );

    const read = ledger.readAll();
    expect(read.conflicts.some((conflict) => /different install id/i.test(conflict.message))).toBe(
      true,
    );
    expect(read.conflicts.some((conflict) => /failed validation/i.test(conflict.message))).toBe(
      true,
    );
    expect(ledger.readOwnedEvents()).toHaveLength(0);
  });

  it('compacts to one live entry per artifact while keeping owner and first adoption', () => {
    const dataDir = makeTempDir('sanctum-ledger-compact-');
    const ledger = new InstallLedger({ dataDir, fsync: false });
    const target = 'C:\\Users\\me\\AppData\\Local\\Temp\\sanctum-one';

    ledger.recordAdopt({ kind: 'temp', owner: 'sanctum', path: target });
    ledger.recordCreate({ kind: 'temp', owner: 'sanctum', path: target });
    ledger.recordCreate({ kind: 'temp', owner: 'sanctum', path: target });
    ledger.recordCreate({ kind: 'file', owner: 'sanctum', path: 'C:\\Temp\\b.txt' });
    ledger.recordDelete({ kind: 'file', owner: 'sanctum', path: 'C:\\Temp\\b.txt' });

    expect(ledger.readAll().events).toHaveLength(5);
    ledger.compact();
    const compacted = ledger.readAll();
    expect(compacted.events).toHaveLength(2);

    const tempEntry = compacted.events.find((event) => event.path === target);
    expect(tempEntry?.owner).toBe('sanctum');
    expect(tempEntry?.details?.firstAdoptedAt).toBeTruthy();
    const fileEntry = compacted.events.find((event) => event.path === 'C:\\Temp\\b.txt');
    expect(fileEntry?.action).toBe('delete');

    // Compaction is append-safe: new events still land after it.
    ledger.recordCreate({ kind: 'file', owner: 'sanctum', path: 'C:\\Temp\\c.txt' });
    expect(ledger.readAll().events).toHaveLength(3);
  });

  it('auto-compacts when the line cap is exceeded', () => {
    const dataDir = makeTempDir('sanctum-ledger-cap-');
    const ledger = new InstallLedger({ dataDir, fsync: false, maxLines: 3 });
    for (let index = 0; index < 6; index += 1) {
      ledger.recordCreate({
        kind: 'file',
        owner: 'sanctum',
        path: `C:\\Temp\\cap-${index % 2}.txt`,
      });
    }
    const lines = fs
      .readFileSync(ledger.ledgerPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim());
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(ledger.readAll().events.some((event) => event.path === 'C:\\Temp\\cap-0.txt')).toBe(true);
    expect(ledger.readAll().events.some((event) => event.path === 'C:\\Temp\\cap-1.txt')).toBe(true);
  });

  it('refuses secret-like fields and never writes secret values', () => {
    const dataDir = makeTempDir('sanctum-ledger-secret-');
    const ledger = new InstallLedger({ dataDir, fsync: false });
    const canary = 'sk-live-CANARY-1234567890';

    expect(isSecretLikeKey('bearerToken')).toBe(true);
    expect(isSecretLikeKey('filePath')).toBe(false);

    expect(() =>
      ledger.recordCreate({
        kind: 'file',
        owner: 'sanctum',
        path: 'C:\\Temp\\secret.txt',
        details: { token: canary },
      }),
    ).toThrow(/secret-like/i);

    ledger.recordCreate({ kind: 'file', owner: 'sanctum', path: 'C:\\Temp\\ok.txt' });
    expect(fs.readFileSync(ledger.ledgerPath, 'utf8')).not.toContain(canary);
  });

  it('writes and reads ownership markers and the installer manifest', () => {
    const dataDir = makeTempDir('sanctum-marker-');
    const marker = ensureOwnershipMarker(dataDir, { installId: 'install-1', kind: 'data_dir' });
    expect(marker.installId).toBe('install-1');

    const read = readOwnershipMarker(dataDir);
    expect(read?.installId).toBe('install-1');
    expect(read?.kind).toBe('data_dir');
    expect(readOwnershipMarker(path.join(dataDir, 'missing'))).toBeNull();

    const installDir = makeTempDir('sanctum-manifest-');
    fs.writeFileSync(
      path.join(installDir, 'install-manifest.json'),
      JSON.stringify({
        v: 1,
        installId: 'install-1',
        appId: 'local.sanctum.desktop',
        version: '0.1.0',
        installedAt: '2026-12-09T10:00:00.000Z',
        installDir,
        exePath: path.join(installDir, 'Sanctum Desktop.exe'),
      }),
      'utf8',
    );
    const manifest = readInstallManifest(installDir);
    expect(manifest?.installId).toBe('install-1');
    expect(manifest?.version).toBe('0.1.0');
    expect(readInstallManifest(undefined)).toBeNull();
  });

  it('uses a stable identity per artifact kind and target', () => {
    const a = ownershipIdentity({
      id: 'evt_a',
      kind: 'container',
      container: { engine: 'docker', name: 'sanctum-bot-a' },
    });
    const b = ownershipIdentity({
      id: 'evt_b',
      kind: 'container',
      container: { engine: 'docker', name: 'SANCTUM-BOT-A' },
    });
    expect(a).toBe(b);

    const fileA = ownershipIdentity({ id: 'x', kind: 'file', path: 'C:\\Temp\\A.txt' });
    const fileB = ownershipIdentity({ id: 'y', kind: 'file', path: 'c:/temp/a.txt' });
    expect(fileA).toBe(fileB);
  });
});
