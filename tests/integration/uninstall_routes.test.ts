import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SECURE_WIPE_NOTICE, type UninstallInventory } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness } from '@sanctum/core/harness';
import { DaemonServer, type DaemonServerAddress } from '@sanctum/daemon';
import type { InventoryScanner } from '@sanctum/core/uninstall';

interface TestEnv {
  tmpDir: string;
  daemon: DaemonServer;
  addr: DaemonServerAddress;
  cleanup: () => Promise<void>;
}

const FAKE_INVENTORY: UninstallInventory = {
  v: 1,
  scannedAt: '2026-12-09T10:00:00.000Z',
  platform: 'win32',
  installId: 'install-routes',
  items: [
    {
      artifactId: 'A1',
      kind: 'install_dir',
      label: 'Sanctum app files',
      owner: 'sanctum',
      path: 'C:\\Users\\me\\AppData\\Local\\Programs\\Sanctum Desktop',
      registry: null,
      container: null,
      bytes: 1024,
      present: true,
      removable: true,
      keepWithKeepData: false,
      sources: ['manifest'],
      evidence: 'install directory',
      reason: null,
      conflict: null,
    },
  ],
  conflicts: [],
  totals: {
    removableBytes: 1024,
    keptBytes: 0,
    byOwner: { sanctum: 1024, preexisting: 0, user: 0, windows: 0 },
  },
  warnings: [],
};

async function createTestEnv(): Promise<TestEnv> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-uninstall-routes-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditLog = new AuditLog({
    auditPath: path.join(tmpDir, 'audit.jsonl'),
    headPath: path.join(tmpDir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });
  const harness = new AgentHarness({
    db,
    providers: new Map([['mock', new MockModelProvider()]]),
    auditLog,
  });
  const scanner = {
    scan: async () => FAKE_INVENTORY,
  } as unknown as InventoryScanner;
  const daemon = new DaemonServer({ harness, inventoryScanner: scanner });
  const addr = await daemon.start();
  return {
    tmpDir,
    daemon,
    addr,
    cleanup: async () => {
      await daemon.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function requestOverPipe(
  pipePath: string,
  method: string,
  urlPath: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: pipePath, path: urlPath, method },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('T-30 uninstall inventory routes', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('rejects loopback HTTP with trusted_channel_required', async () => {
    env = await createTestEnv();
    for (const route of ['/v1/uninstall/inventory', '/v1/uninstall/preview']) {
      const res = await fetch(`${env.addr.httpUrl}${route}`, {
        headers: { authorization: `Bearer ${env.addr.bearerToken}` },
      });
      expect(res.status, route).toBe(403);
      const json = (await res.json()) as { code: string };
      expect(json.code).toBe('trusted_channel_required');
    }
  });

  it('serves inventory and preview over the Named Pipe', async () => {
    env = await createTestEnv();

    const inventoryRes = await requestOverPipe(
      env.addr.pipePath,
      'GET',
      '/v1/uninstall/inventory',
    );
    expect(inventoryRes.status).toBe(200);
    const inventory = inventoryRes.json.inventory as UninstallInventory;
    expect(inventory.items[0]?.artifactId).toBe('A1');

    const previewRes = await requestOverPipe(
      env.addr.pipePath,
      'GET',
      '/v1/uninstall/preview?mode=keep_data',
    );
    expect(previewRes.status).toBe(200);
    const preview = previewRes.json.preview as {
      mode: string;
      secureWipeNotice: string;
      groups: Array<{ id: string; checkedByDefault: boolean }>;
    };
    expect(preview.mode).toBe('keep_data');
    expect(preview.secureWipeNotice).toBe(SECURE_WIPE_NOTICE);
    expect(preview.groups.find((group) => group.id === 'data')?.checkedByDefault).toBe(false);

    const deleteAllRes = await requestOverPipe(
      env.addr.pipePath,
      'GET',
      '/v1/uninstall/preview?mode=delete_all',
    );
    const deleteAll = deleteAllRes.json.preview as {
      mode: string;
      groups: Array<{ id: string; checkedByDefault: boolean }>;
    };
    expect(deleteAll.mode).toBe('delete_all');
    expect(deleteAll.groups.every((group) => group.checkedByDefault)).toBe(true);
  });
});
