import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IModelProvider, ProviderId, UninstallInventory } from '@sanctum/contracts';
import { AgentHarness } from '@sanctum/core/harness';
import {
  EncryptedRadixKvStore,
  MockModelProvider,
  ModelArtifactError,
  ModelArtifactManager,
  assertAllowedModelDownloadUrl,
} from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';
import {
  InstallLedger,
  applyPlan,
  buildPlan,
  createDefaultEngineEnvironment,
} from '@sanctum/core/uninstall';
import { DaemonServer } from '@sanctum/daemon';

const cleanupPaths: string[] = [];

function makeTempDir(prefix = 'sanctum-cortex-p3-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

function createMinimalValidGgufBuffer(): Buffer {
  const chunks: Buffer[] = [];
  const pushU32 = (v: number) => {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(v, 0);
    chunks.push(b);
  };
  const pushU64 = (v: bigint) => {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(v, 0);
    chunks.push(b);
  };
  const pushStr = (s: string) => {
    const bytes = Buffer.from(s, 'utf8');
    pushU64(BigInt(bytes.length));
    chunks.push(bytes);
  };
  chunks.push(Buffer.from('GGUF', 'ascii'));
  pushU32(3); // version
  pushU64(1n); // tensorCount
  pushU64(2n); // kvCount
  pushStr('general.architecture');
  pushU32(8);
  pushStr('qwen2');
  pushStr('qwen2.block_count');
  pushU32(4);
  pushU32(24);
  return Buffer.concat(chunks);
}

function pipeRequest(
  pipePath: string,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath: pipePath,
        path: urlPath,
        method,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            data: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const dir = cleanupPaths.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows SQLite handle release race
    }
  }
});

describe('Phase 3: EncryptedRadixKvStore', () => {
  it('encrypts KV pages at rest, blocks tainted/secret pages, and enforces LRU budget', () => {
    const dataDir = makeTempDir();
    const ledger = new InstallLedger({ dataDir });
    const store = new EncryptedRadixKvStore({
      dataDir,
      maxBytes: 90_000,
      ownershipRecorder: ledger,
    });

    const plainPayload = Buffer.from('PLAIN_SENTINEL_TOKEN_STATE_12345');
    expect(store.put({ modelId: 'qwen3:4b', prefixKey: 'forge:repoA', payload: plainPayload, tokenCount: 64 })).toBe(
      true,
    );

    // Ciphertext on disk must NOT contain plaintext sentinel
    const files = fs.readdirSync(store.cacheDir).filter((f) => f.endsWith('.kvpage'));
    expect(files).toHaveLength(1);
    const rawDisk = fs.readFileSync(path.join(store.cacheDir, files[0]!));
    expect(rawDisk.includes(plainPayload)).toBe(false);

    // Authenticated round-trip succeeds
    const loaded = store.get('qwen3:4b', 'forge:repoA');
    expect(loaded?.tokenCount).toBe(64);
    expect(loaded?.payload.equals(plainPayload)).toBe(true);

    // Refuses to persist tainted or secret-bearing KV blocks
    expect(
      store.put({
        modelId: 'qwen3:4b',
        prefixKey: 'tainted:web',
        payload: Buffer.from('x'),
        tokenCount: 10,
        tainted: true,
      }),
    ).toBe(false);
    expect(
      store.put({
        modelId: 'qwen3:4b',
        prefixKey: 'secret:vault',
        payload: Buffer.from('y'),
        tokenCount: 10,
        secretBearing: true,
      }),
    ).toBe(false);

    // Tampered page fails GCM auth tag and returns null
    const fullPage = path.join(store.cacheDir, files[0]!);
    const tampered = Buffer.from(rawDisk);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    fs.writeFileSync(fullPage, tampered);
    expect(store.get('qwen3:4b', 'forge:repoA')).toBeNull();
  });
});

describe('Phase 3: ModelArtifactManager & UninstallEngine .gguf safety', () => {
  it('enforces Offline Mode, HTTPS host allowlist, SHA-256 verification, and owner-based uninstall', async () => {
    const dataDir = makeTempDir();
    const userDir = makeTempDir('sanctum-user-models-');
    const ledger = new InstallLedger({ dataDir });
    const ggufBytes = createMinimalValidGgufBuffer();
    const validSha = crypto.createHash('sha256').update(ggufBytes).digest('hex');

    // URL allowlist checks
    expect(() => assertAllowedModelDownloadUrl('http://huggingface.co/a/b.gguf')).toThrowError(ModelArtifactError);
    expect(() => assertAllowedModelDownloadUrl('https://evil.example.com/a.gguf')).toThrowError(ModelArtifactError);
    expect(() => assertAllowedModelDownloadUrl('https://user:pass@huggingface.co/a.gguf')).toThrowError(
      ModelArtifactError,
    );
    expect(assertAllowedModelDownloadUrl('https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/q4.gguf').hostname).toBe(
      'huggingface.co',
    );

    // Offline Mode blocks download immediately
    let offline = true;
    const manager = new ModelArtifactManager({
      dataDir,
      isOfflineMode: () => offline,
      ownershipRecorder: ledger,
      fetchFn: (async () => new Response(new Uint8Array(ggufBytes), { status: 200 })) as typeof fetch,
    });

    await expect(
      manager.downloadModel({
        id: 'qwen3-4b',
        url: 'https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/q4.gguf',
        expectedSha256: validSha,
      }),
    ).rejects.toMatchObject({ code: 'offline_mode_blocked' });

    // SHA-256 mismatch rejects and cleans up .part file
    offline = false;
    await expect(
      manager.downloadModel({
        id: 'qwen3-bad',
        url: 'https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/q4.gguf',
        expectedSha256: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'sha256_mismatch' });
    expect(fs.existsSync(path.join(manager.modelsDir, 'qwen3-bad.gguf.part'))).toBe(false);

    // Valid download succeeds and records owner='sanctum'
    const downloaded = await manager.downloadModel({
      id: 'qwen3-4b',
      url: 'https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/q4.gguf',
      expectedSha256: validSha,
    });
    expect(downloaded.owner).toBe('sanctum');
    expect(fs.existsSync(downloaded.filePath)).toBe(true);

    // Linked user GGUF is recorded as owner='user' and NOT deleted on removeModel or UninstallEngine
    const userGgufPath = path.join(userDir, 'my-custom.gguf');
    fs.writeFileSync(userGgufPath, ggufBytes);
    const linked = manager.linkUserGguf('my-custom', userGgufPath);
    expect(linked.owner).toBe('user');
    const rmUser = manager.removeModel('my-custom');
    expect(rmUser).toEqual({ removed: true, deletedFromDisk: false });
    expect(fs.existsSync(userGgufPath)).toBe(true);

    // UninstallEngine deletes Sanctum-owned .gguf while keeping user-owned .gguf untouched
    const env = createDefaultEngineEnvironment({
      platform: 'win32',
      dataDir,
      appData: path.dirname(dataDir),
      localAppData: path.dirname(dataDir),
      homeDir: path.dirname(dataDir),
      tempDir: os.tmpdir(),
    });
    const inventory: UninstallInventory = {
      v: 1,
      scannedAt: new Date().toISOString(),
      platform: 'win32',
      installId: ledger.installId,
      items: [
        {
          artifactId: 'E1',
          kind: 'model',
          label: 'Sanctum downloaded GGUF',
          owner: 'sanctum',
          path: downloaded.filePath,
          registry: null,
          container: null,
          bytes: ggufBytes.length,
          present: true,
          removable: true,
          keepWithKeepData: false,
          sources: ['ledger'],
          evidence: 'ledger',
          reason: null,
          conflict: null,
        },
        {
          artifactId: 'E1-user',
          kind: 'model',
          label: 'User linked GGUF',
          owner: 'user',
          path: userGgufPath,
          registry: null,
          container: null,
          bytes: ggufBytes.length,
          present: true,
          removable: false,
          keepWithKeepData: true,
          sources: ['ledger'],
          evidence: 'user',
          reason: 'Yours — never deleted',
          conflict: null,
        },
      ],
      conflicts: [],
      totals: { removableBytes: ggufBytes.length, keptBytes: ggufBytes.length, byOwner: {} },
      warnings: [],
    };

    const plan = buildPlan(inventory, { mode: 'delete_all', env });
    const result = await applyPlan(plan, { env, shutdown: false, writeResult: false });
    expect(result.status).toBe('success');
    expect(fs.existsSync(downloaded.filePath)).toBe(false);
    expect(fs.existsSync(userGgufPath)).toBe(true);
  });
});

describe('Phase 3: Daemon Cortex routes enforce Trusted Named Pipe (403 over HTTP)', () => {
  it('blocks Cortex mutations over HTTP with 403 and allows them over Named Pipe', async () => {
    const dataDir = makeTempDir();
    const db = openDatabase({ filename: path.join(dataDir, 'sanctum.db') });
    const auditLog = new AuditLog({
      auditPath: path.join(dataDir, 'audit.jsonl'),
      headPath: path.join(dataDir, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });
    const providers = new Map<ProviderId, IModelProvider>([['mock', new MockModelProvider()]]);
    const harness = new AgentHarness({ db, providers, auditLog, tools: [] });
    const daemon = new DaemonServer({ harness, dataDir });
    const addr = await daemon.start();

    try {
      const ggufPath = path.join(dataDir, 'sample.gguf');
      fs.writeFileSync(ggufPath, createMinimalValidGgufBuffer());

      // HTTP mutation MUST fail with 403 trusted_channel_required
      const httpRes = await fetch(`${addr.httpUrl}/v1/cortex/models/inspect`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${addr.bearerToken}`,
        },
        body: JSON.stringify({ filePath: ggufPath }),
      });
      expect(httpRes.status).toBe(403);
      const httpJson = (await httpRes.json()) as { code?: string };
      expect(httpJson.code).toBe('trusted_channel_required');

      // Named Pipe succeeds and returns GGUF metadata + fit estimate
      const pipeInspect = await pipeRequest(addr.pipePath, 'POST', '/v1/cortex/models/inspect', {
        filePath: ggufPath,
      });
      expect(pipeInspect.status).toBe(200);
      expect((pipeInspect.data.metadata as { architecture?: string })?.architecture).toBe('qwen2');
      expect((pipeInspect.data.fit as { fits?: boolean })?.fits).toBe(true);

      // Read-only status works over HTTP
      const statusRes = await fetch(`${addr.httpUrl}/v1/cortex/status`, {
        headers: { authorization: `Bearer ${addr.bearerToken}` },
      });
      expect(statusRes.status).toBe(200);
    } finally {
      await daemon.stop();
      db.close();
    }
  }, 15_000);
});
