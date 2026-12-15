import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonServer } from '../../apps/daemon/server.js';
import { AgentHarness } from '../../packages/core/harness/agent-harness.js';
import { MockModelProvider } from '../../packages/core/providers/mock-model-provider.js';
import { AuditLog } from '../../packages/core/security/index.js';
import { createRepositories, openDatabase, runMigrations } from '../../packages/core/storage/index.js';

function pipeJson(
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
        method,
        path: urlPath,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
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

describe('Erase All Data (POST /v1/system/erase)', () => {
  let tmpDir: string | null = null;
  let server: DaemonServer | null = null;
  let dbHandle: ReturnType<typeof openDatabase> | null = null;

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    if (dbHandle) {
      try {
        dbHandle.close();
      } catch {
        // already closed
      }
      dbHandle = null;
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('blocks HTTP with 403, rejects wrong confirmation, and wipes DB + local data dirs over Named Pipe', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-erase-test-'));
    const dbPath = path.join(tmpDir, 'sanctum.db');
    const db = openDatabase({ filename: dbPath });
    dbHandle = db;
    runMigrations(db);
    const repos = createRepositories(db);

    const bot = repos.bots.create({
      name: 'Nova',
      job: 'Helper',
      instructions: 'Be helpful.',
      providerId: 'ollama',
      modelId: 'qwen3:4b',
    });
    const thread = repos.threads.create({ primaryBotId: bot.id, title: 'Secret chat' });
    repos.messages.append({ threadId: thread.id, senderType: 'user', contentMd: 'sensitive note' });
    repos.memories.create({ botId: bot.id, category: 'fact', content: 'lives in Seattle', provenance: 'user' });
    repos.settings.set('offline_mode', true);

    // Seed local user data directories & audit log
    fs.mkdirSync(path.join(tmpDir, 'backgrounds'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'backgrounds', 'bg.png'), 'png');
    fs.mkdirSync(path.join(tmpDir, 'workspaces', bot.id), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'workspaces', bot.id, 'notes.txt'), 'hello');
    fs.mkdirSync(path.join(tmpDir, 'blobs'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'blobs', 'out.txt'), 'blob');
    fs.writeFileSync(path.join(tmpDir, 'audit.jsonl'), '{"event":"test"}\n');

    const harness = new AgentHarness({
      db,
      auditLog: new AuditLog({
        auditPath: path.join(tmpDir, 'audit.jsonl'),
        hmacKey: Buffer.alloc(32, 1),
      }),
      providers: new Map([['ollama', new MockModelProvider()]]),
    });
    const pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\sanctum-erase-${Date.now()}-${Math.random().toString(16).slice(2)}`
        : path.join(tmpDir, 'daemon.sock');

    server = new DaemonServer({
      harness,
      httpPort: 0,
      pipePath,
      dataDir: tmpDir,
    });
    const started = await server.start();

    // 1. Direct HTTP must fail 403 trusted_channel_required
    const httpRes = await fetch(`http://127.0.0.1:${started.httpPort}/v1/system/erase`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${started.bearerToken}`,
      },
      body: JSON.stringify({ confirm: 'ERASE' }),
    });
    expect(httpRes.status).toBe(403);
    expect(repos.bots.list().length).toBe(1);

    // 2. Named Pipe with wrong confirmation must fail 400
    const badConfirm = await pipeJson(pipePath, 'POST', '/v1/system/erase', { confirm: 'delete' });
    expect(badConfirm.status).toBe(400);
    expect(repos.bots.list().length).toBe(1);

    // 3. Named Pipe with confirm: 'ERASE' wipes everything
    const okRes = await pipeJson(pipePath, 'POST', '/v1/system/erase', { confirm: 'ERASE' });
    expect(okRes.status).toBe(200);
    expect(okRes.data.ok).toBe(true);

    expect(repos.bots.list()).toHaveLength(0);
    expect(repos.settings.get('offline_mode')).toBeNull();
    expect(fs.existsSync(path.join(tmpDir, 'backgrounds'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'workspaces'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'blobs'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'audit.jsonl'))).toBe(false);

    db.close();
  });
});
