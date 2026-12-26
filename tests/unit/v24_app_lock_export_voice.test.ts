import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import {
  openDatabase,
  createRepositories,
  AuditLog,
  AgentHarness,
  MockModelProvider,
  SecretScrubber,
  SttSidecarAdapter,
  exportThreadContent,
} from '@sanctum/core';
import { DaemonServer } from '../../apps/daemon/server.js';

function pipeRequest(
  pipePath: string,
  method: string,
  reqPath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath: pipePath,
        path: reqPath,
        method,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('T-49 & T-50: Daemon App Lock (423), Scrubbed Thread Export & Loopback Voice Transcribe', () => {
  let db: Database.Database | null = null;
  let server: DaemonServer | null = null;

  afterEach(async () => {
    await server?.stop();
    server = null;
    db?.close();
    db = null;
  });

  it('enforces 423 app_locked over HTTP & Named Pipe, rejects HTTP unlock with 403, and unlocks over Named Pipe', async () => {
    db = openDatabase({ filename: ':memory:' });
    const scrubber = new SecretScrubber();
    scrubber.registerSecret('top-secret-token-xyz123');
    const harness = new AgentHarness({
      db,
      providers: new Map([['ollama', new MockModelProvider()]]),
      auditLog: new AuditLog({
        auditPath: path.join(os.tmpdir(), `sanctum-t49-audit-${Date.now()}.jsonl`),
        hmacKey: Buffer.from('0123456789abcdef0123456789abcdef'),
      }),
      secretScrubber: scrubber,
    });

    const pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\sanctum-t49-${Date.now()}-${Math.random().toString(16).slice(2)}`
        : path.join(os.tmpdir(), `sanctum-t49-${Date.now()}.sock`);

    const sttAdapter = new SttSidecarAdapter({
      baseUrl: 'http://127.0.0.1:9998',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ text: 'Hello from local whisper', language: 'en' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });

    server = new DaemonServer({
      harness,
      pipePath,
      httpPort: 0,
      sttAdapter,
    });
    const addr = await server.start();

    // 1. Configure & enable passphrase lock over Named Pipe
    const cfgRes = await pipeRequest(pipePath, 'PUT', '/v1/lock/config', {
      enabled: true,
      mode: 'both',
      passphrase: 'my-secret-pass',
      idleTimeoutMinutes: 15,
    });
    expect(cfgRes.status).toBe(200);

    // 2. Lock daemon manually
    const lockRes = await pipeRequest(pipePath, 'POST', '/v1/lock/lock');
    expect(lockRes.status).toBe(200);
    expect((lockRes.json.status as { locked: boolean }).locked).toBe(true);

    // 3. HTTP /v1/bots must return 423 app_locked
    const httpBots = await fetch(`${addr.httpUrl}/v1/bots`, {
      headers: { Authorization: `Bearer ${addr.bearerToken}` },
    });
    expect(httpBots.status).toBe(423);
    const httpBotsBody = (await httpBots.json()) as { error?: { code?: string }; code?: string };
    expect(httpBotsBody.error?.code ?? httpBotsBody.code).toBe('app_locked');

    // 4. HTTP unlock must be rejected with 403 trusted_channel_required
    const httpUnlock = await fetch(`${addr.httpUrl}/v1/lock/unlock`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${addr.bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ method: 'passphrase', passphrase: 'my-secret-pass' }),
    });
    expect(httpUnlock.status).toBe(403);

    // 5. Wrong passphrase fails with 401
    const wrongRes = await pipeRequest(pipePath, 'POST', '/v1/lock/unlock', {
      method: 'passphrase',
      passphrase: 'wrong-password',
    });
    expect(wrongRes.status).toBe(401);

    // 6. Correct passphrase unlocks over Named Pipe
    const okUnlock = await pipeRequest(pipePath, 'POST', '/v1/lock/unlock', {
      method: 'passphrase',
      passphrase: 'my-secret-pass',
    });
    expect(okUnlock.status).toBe(200);
    expect((okUnlock.json.status as { locked: boolean }).locked).toBe(false);

    // 7. Voice transcribe works when unlocked
    const sttRes = await pipeRequest(pipePath, 'POST', '/v1/voice/transcribe', {
      audioBase64: Buffer.from('fake-audio').toString('base64'),
      mimeType: 'audio/webm',
    });
    expect(sttRes.status).toBe(200);
    expect(sttRes.json.text).toBe('Hello from local whisper');
  });

  it('exports scrubbed Markdown and offline HTML with zero external scripts/CDNs and XSS escaping', () => {
    db = openDatabase({ filename: ':memory:' });
    const repos = createRepositories(db);
    const bot = repos.bots.create({
      name: 'Sage',
      job: 'Assistant',
      instructions: 'Help',
      modelId: 'qwen3:4b',
      providerId: 'ollama',
    });
    const thread = repos.threads.create({
      kind: 'direct',
      title: 'Export Test',
      primaryBotId: bot.id,
    });
    const m1 = repos.messages.append({
      threadId: thread.id,
      senderType: 'user',
      contentMd: 'My token is sk-secret-12345 and <script>alert(1)</script>',
    });
    const m2 = repos.messages.append({
      threadId: thread.id,
      senderType: 'bot',
      senderBotId: bot.id,
      contentMd: 'Redacted safely.',
    });

    const scrubber = new SecretScrubber();
    scrubber.registerSecret('sk-secret-12345');

    const md = exportThreadContent({
      thread,
      bot,
      messages: [m1, m2],
      options: { format: 'markdown', includeTools: false, includeCitations: true },
      scrubText: (s) => scrubber.scrubText(s),
    });
    expect(md.filename.endsWith('.md')).toBe(true);
    expect(md.content).not.toContain('sk-secret-12345');

    const html = exportThreadContent({
      thread,
      bot,
      messages: [m1, m2],
      options: { format: 'html', includeTools: false, includeCitations: true },
      scrubText: (s) => scrubber.scrubText(s),
    });
    expect(html.filename.endsWith('.html')).toBe(true);
    expect(html.content).not.toContain('sk-secret-12345');
    expect(html.content).not.toContain('<script>');
    expect(html.content).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html.content).not.toContain('https://fonts.googleapis.com');
  });
});
