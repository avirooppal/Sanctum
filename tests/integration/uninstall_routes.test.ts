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

async function createTestEnv(scanner?: InventoryScanner): Promise<TestEnv> {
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
  const activeScanner =
    scanner ??
    ({ scan: async () => FAKE_INVENTORY } as unknown as InventoryScanner);
  const daemon = new DaemonServer({ harness, inventoryScanner: activeScanner });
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
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload =
    body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: pipePath,
        path: urlPath,
        method,
        ...(payload
          ? {
              headers: {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(payload)),
              },
            }
          : {}),
      },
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
    if (payload !== undefined) req.write(payload);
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

describe('T-31 uninstall apply route', () => {
  let env: TestEnv | null = null;

  afterEach(async () => {
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('rejects loopback HTTP with trusted_channel_required', async () => {
    env = await createTestEnv();
    const res = await fetch(`${env.addr.httpUrl}/v1/uninstall/apply`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.addr.bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ mode: 'data_only' }),
    });
    expect(res.status).toBe(403);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe('trusted_channel_required');
  });

  it('validates mode and groups over the trusted pipe', async () => {
    env = await createTestEnv();
    const resultPath = path.join(env.tmpDir, 'result.json');

    const badMode = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/uninstall/apply', {
      mode: 'delete_everything',
      resultPath,
    });
    expect(badMode.status).toBe(400);
    expect((badMode.json.code as string) ?? '').toBe('validation_error');

    const badGroups = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/uninstall/apply', {
      mode: 'data_only',
      groups: ['not-a-group'],
      resultPath,
    });
    expect(badGroups.status).toBe(400);
    expect(badGroups.json.message).toMatch(/Unknown uninstall group/i);
  });

  it('keeps inventory items outside the approved roots (nothing real is deleted)', async () => {
    env = await createTestEnv();
    // FAKE_INVENTORY points at C:\Users\me\... which is outside every real
    // Sanctum root on this machine, so buildPlan must refuse it into `kept`
    // and the apply must be a no-op even with mode delete_all.
    const resultPath = path.join(env.tmpDir, 'result.json');
    const res = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/uninstall/apply', {
      mode: 'delete_all',
      resultPath,
    });
    expect(res.status).toBe(200);
    const result = res.json.result as {
      status: string;
      kept: Array<{ artifactId: string; reason: string }>;
      removed: Array<{ artifactId: string }>;
      couldNotRemove: unknown[];
    };
    expect(result.status).toBe('success');
    expect(result.removed).toEqual([]);
    expect(result.couldNotRemove).toEqual([]);
    expect(result.kept.find((entry) => entry.artifactId === 'A1')?.reason).toMatch(
      /outside the approved Sanctum roots/i,
    );
    // The result JSON was written where asked (never the real %APPDATA%).
    const written = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as { status: string };
    expect(written.status).toBe('success');
  });

  it('removes real data under an overridden dataDir and writes the result there', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-apply-data-'));
    try {
      const botsDir = path.join(dataDir, 'bots');
      const vaultDir = path.join(dataDir, 'vault');
      fs.mkdirSync(botsDir, { recursive: true });
      fs.mkdirSync(vaultDir, { recursive: true });
      fs.writeFileSync(path.join(botsDir, 'bot-1.txt'), 'bot data');
      fs.writeFileSync(path.join(vaultDir, 'cred.bin'), 'cred');

      const inventory: UninstallInventory = {
        ...FAKE_INVENTORY,
        items: [
          {
            ...FAKE_INVENTORY.items[0]!,
            artifactId: 'B1',
            kind: 'directory',
            label: 'Bots',
            path: botsDir,
          },
          {
            ...FAKE_INVENTORY.items[0]!,
            artifactId: 'B4',
            kind: 'credential',
            label: 'Vault',
            path: vaultDir,
            keepWithKeepData: false,
          },
        ],
      };
      const scanner = { scan: async () => inventory } as unknown as InventoryScanner;
      env = await createTestEnv(scanner);

      const resultPath = path.join(env.tmpDir, 'apply-result.json');
      const res = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/uninstall/apply', {
        mode: 'data_only',
        dataDir,
        resultPath,
      });
      expect(res.status).toBe(200);
      const result = res.json.result as {
        status: string;
        removed: Array<{ artifactId: string; path: string | null }>;
        couldNotRemove: unknown[];
      };
      expect(result.status).toBe('success');
      expect(result.couldNotRemove).toEqual([]);
      const removedIds = new Set(result.removed.map((entry) => entry.artifactId));
      expect(removedIds.has('B1')).toBe(true);
      expect(removedIds.has('B4')).toBe(true);

      // Real deletion under the temp dataDir.
      expect(fs.existsSync(botsDir)).toBe(false);
      expect(fs.existsSync(vaultDir)).toBe(false);

      // Result JSON written to the requested path.
      const written = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as { status: string };
      expect(written.status).toBe('success');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('exports an encrypted backup before removal when requested', async () => {
    env = await createTestEnv();
    const resultPath = path.join(env.tmpDir, 'backup-result.json');
    const outputPath = path.join(env.tmpDir, 'pre-uninstall-backup.zip');

    // Weak password is rejected with the backup error code.
    const weak = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/uninstall/apply', {
      mode: 'data_only',
      dataDir: env.tmpDir,
      resultPath,
      backup: { outputPath, password: 'short', includeSecrets: false },
    });
    expect(weak.status).toBe(400);
    expect(
      (weak.json as { details?: { backupCode?: string } }).details?.backupCode,
    ).toBe('weak_password');

    // Strong password: backup exported first, then the (empty) apply runs.
    const res = await requestOverPipe(env.addr.pipePath, 'POST', '/v1/uninstall/apply', {
      mode: 'data_only',
      dataDir: env.tmpDir,
      resultPath,
      backup: { outputPath, password: 'correct-horse-battery', includeSecrets: false },
    });
    expect(res.status).toBe(200);
    const backup = res.json.backup as { outputPath: string; bytesWritten: number };
    expect(backup.outputPath).toBe(outputPath);
    expect(backup.bytesWritten).toBeGreaterThan(0);
    expect(fs.existsSync(outputPath)).toBe(true);
    expect((res.json.result as { status: string }).status).toBe('success');
  }, 60_000);
});
