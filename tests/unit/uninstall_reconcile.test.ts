import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { UninstallInventory, UninstallItem } from '@sanctum/contracts';
import { InstallLedger, reconcileOwnership } from '@sanctum/core/uninstall';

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

function item(overrides: Partial<UninstallItem> & Pick<UninstallItem, 'kind' | 'owner'>): UninstallItem {
  return {
    artifactId: 'B1',
    label: 'Fixture',
    path: null,
    registry: null,
    container: null,
    bytes: null,
    present: true,
    removable: overrides.owner === 'sanctum',
    keepWithKeepData: false,
    sources: ['scan'],
    evidence: null,
    reason: null,
    conflict: null,
    ...overrides,
  };
}

function inventory(items: UninstallItem[]): UninstallInventory {
  return {
    v: 1,
    scannedAt: '2026-12-09T10:00:00.000Z',
    platform: 'win32',
    installId: 'reconcile-install',
    items,
    conflicts: [],
    totals: { removableBytes: 0, keptBytes: 0, byOwner: {} },
    warnings: [],
  };
}

describe('T-30 reconcileOwnership: first-run adoption without deletion', () => {
  it('adopts only proven Sanctum artifacts and pre-existing dependencies', () => {
    const dataDir = makeTempDir('sanctum-reconcile-');
    const ledger = new InstallLedger({
      dataDir,
      installId: 'reconcile-install',
      fsync: false,
    });

    const report = inventory([
      item({
        artifactId: 'A1',
        kind: 'install_dir',
        owner: 'sanctum',
        path: 'C:\\Users\\me\\AppData\\Local\\Programs\\Sanctum Desktop',
        sources: ['scan', 'manifest'],
      }),
      item({
        artifactId: 'D7',
        kind: 'container',
        owner: 'sanctum',
        container: {
          engine: 'docker',
          name: 'sanctum-bot-nova',
          labels: { 'io.sanctum.managed': 'true' },
        },
      }),
      item({
        artifactId: 'B6',
        kind: 'temp',
        owner: 'sanctum',
        path: 'C:\\Users\\me\\AppData\\Local\\Temp\\sanctum-unproven',
        sources: ['scan'],
      }),
      item({
        artifactId: 'E1',
        kind: 'model',
        owner: 'preexisting',
        path: 'qwen3:4b',
        reason: 'Sanctum did not download this model',
      }),
      item({
        artifactId: 'B10',
        kind: 'working_folder',
        owner: 'user',
        path: 'D:\\Projects',
      }),
      item({
        artifactId: 'B9',
        kind: 'directory',
        owner: 'user',
        path: 'C:\\Users\\me\\AppData\\Roaming\\Sanctum',
      }),
    ]);

    const result = reconcileOwnership({ ledger, inventory: report });
    expect(result.adopted).toBe(2);
    expect(result.preexisting).toBe(1);
    expect(result.skipped).toBe(1);

    const events = ledger.readOwnedEvents();
    expect(events.every((event) => event.action === 'adopt')).toBe(true);
    expect(events.some((event) => event.kind === 'install_dir' && event.owner === 'sanctum')).toBe(
      true,
    );
    expect(events.some((event) => event.kind === 'model' && event.owner === 'preexisting')).toBe(
      true,
    );
    expect(events.some((event) => event.path === 'D:\\Projects')).toBe(false);
    expect(events.some((event) => event.path === 'C:\\Users\\me\\AppData\\Roaming\\Sanctum')).toBe(
      false,
    );
    expect(events.some((event) => event.action === 'delete')).toBe(false);

    // Second pass is idempotent: nothing is adopted twice.
    const second = reconcileOwnership({ ledger, inventory: report });
    expect(second.adopted).toBe(0);
    expect(second.preexisting).toBe(0);
    expect(ledger.readOwnedEvents()).toHaveLength(3);
  });
});
