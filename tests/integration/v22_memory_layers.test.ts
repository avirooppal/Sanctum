import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../packages/core/storage/database.js';
import { AuditLog } from '../../packages/core/security/audit-log.js';
import { AgentHarness } from '../../packages/core/harness/agent-harness.js';
import { MockModelProvider } from '../../packages/core/providers/mock-model-provider.js';
import {
  formatNsnEvidenceBlock,
  NsnMemoryClient,
  SongeMemoryClient,
} from '../../packages/core/capabilities/memory-layers.js';
import { DaemonServer } from '../../apps/daemon/server.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { ProviderId, IModelProvider } from '@sanctum/contracts';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-v22-mem-'));
}

function makeAuditLog(dir: string): AuditLog {
  return new AuditLog({
    auditPath: path.join(dir, 'audit.jsonl'),
    headPath: path.join(dir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });
}

describe('v2.2 Pluggable Memory Layers (Sanctum / Songe / NeuroSleepNet)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('migration 014 persists bot memory_layer, config, and thread override', () => {
    const dir = makeTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase({ filename: path.join(dir, 'test.db') });
    cleanups.push(() => {
      db.close();
    });

    const mock = new MockModelProvider({ scriptedTurns: [] });
    const harness = new AgentHarness({
      db,
      providers: new Map<ProviderId, IModelProvider>([['mock', mock]]),
      auditLog: makeAuditLog(dir),
    });

    const bot = harness.createBot({
      name: 'NSN Bot',
      job: 'Memory test',
      instructions: 'Be concise.',
      providerId: 'mock',
      modelId: 'mock-1',
      memoryLayer: 'neurosleepnet',
      memoryLayerConfigJson: JSON.stringify({ nsnTokenBudget: 640, includeSanctumNotes: false }),
    });
    expect(bot.memoryLayer).toBe('neurosleepnet');
    expect(JSON.parse(bot.memoryLayerConfigJson ?? '{}')).toEqual({
      nsnTokenBudget: 640,
      includeSanctumNotes: false,
    });

    const thread = harness.createThread({
      title: 'Songe override tab',
      primaryBotId: bot.id,
      memoryLayerOverride: 'songe',
    });
    expect(thread.memoryLayerOverride).toBe('songe');

    const duplicated = harness.repos.bots.duplicate(bot.id);
    expect(duplicated.memoryLayer).toBe('neurosleepnet');
  });

  it('NSN retrieves evidence before turn, bypasses Sanctum notes by default, and observes untainted turns', async () => {
    const dir = makeTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase({ filename: path.join(dir, 'test.db') });
    cleanups.push(() => {
      db.close();
    });

    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const nsnServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
      calls.push({ method: req.method ?? '', url: req.url ?? '', body });

      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/health') {
        res.end(JSON.stringify({ ok: true, version: '0.3.0', profile: 'minimal' }));
        return;
      }
      if (req.url === '/v1/retrieve') {
        res.end(
          JSON.stringify({
            renderedText: '[fact] User codename is ORCHID-42.',
            tokenCount: 12,
            itemCount: 1,
            items: [{ id: 'ev_1', content: 'User codename is ORCHID-42.' }],
            diagnosticExplain: {},
          }),
        );
        return;
      }
      if (req.url === '/v1/observe-turn') {
        res.end(JSON.stringify({ ok: true, eventIds: ['e1', 'e2'], flushed: true }));
        return;
      }
      if (req.url === '/v1/sleep') {
        res.end(JSON.stringify({ ok: true, result: { merged: 1 } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>((resolve) => nsnServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => nsnServer.close(() => resolve())));
    const nsnPort = (nsnServer.address() as AddressInfo).port;

    const nsnClient = new NsnMemoryClient({
      baseUrl: `http://127.0.0.1:${nsnPort}`,
      getToken: () => 'test-token-1234567890',
    });

    const mock = new MockModelProvider({
      scriptedTurns: [{ content: 'Your codename is ORCHID-42.' }],
    });
    const harness = new AgentHarness({
      db,
      providers: new Map<ProviderId, IModelProvider>([['mock', mock]]),
      auditLog: makeAuditLog(dir),
      nsnMemoryClient: nsnClient,
    });

    const bot = harness.createBot({
      name: 'NSN Tester',
      job: 'Test',
      instructions: 'Be brief.',
      providerId: 'mock',
      modelId: 'mock-1',
      memoryLayer: 'neurosleepnet',
    });
    harness.repos.memories.create({
      botId: bot.id,
      category: 'fact',
      content: 'SANCTUM_NATIVE_ONLY_MARKER',
      pinned: true,
      provenance: 'user',
    });
    const thread = harness.createThread({ title: 'NSN Chat', primaryBotId: bot.id });

    const { runHandle } = await harness.sendUserMessage(thread.id, 'What is my codename?', {
      botId: bot.id,
    });
    await runHandle.done;
    // Allow fire-and-forget observe-turn to flush
    await new Promise((r) => setTimeout(r, 80));

    const systemPrompt = mock.recordedRequests[0]?.messages[0]?.content ?? '';
    expect(systemPrompt).toContain('<nsn_memory_evidence');
    expect(systemPrompt).toContain('ORCHID-42');
    expect(systemPrompt).not.toContain('SANCTUM_NATIVE_ONLY_MARKER');
    expect(calls.some((c) => c.url === '/v1/retrieve')).toBe(true);
    expect(calls.some((c) => c.url === '/v1/observe-turn')).toBe(true);

    const sleepRes = await nsnClient.consolidate(bot.id);
    expect(sleepRes.ok).toBe(true);
  });

  it('Songe routes requests through loopback proxy with x-session-id and x-songe-learn: off when tainted', async () => {
    const receivedHeaders: Array<http.IncomingHttpHeaders> = [];
    const songeServer = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain
      }
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'songe/local', object: 'model' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        receivedHeaders.push(req.headers);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'From Songe' }, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => songeServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => songeServer.close(() => resolve())));
    const songePort = (songeServer.address() as AddressInfo).port;

    const dir = makeTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase({ filename: path.join(dir, 'test.db') });
    cleanups.push(() => {
      db.close();
    });

    const songeClient = new SongeMemoryClient({
      baseUrl: `http://127.0.0.1:${songePort}`,
    });
    const mock = new MockModelProvider({ scriptedTurns: [] });
    const harness = new AgentHarness({
      db,
      providers: new Map<ProviderId, IModelProvider>([['mock', mock]]),
      auditLog: makeAuditLog(dir),
      songeMemoryClient: songeClient,
    });

    const bot = harness.createBot({
      name: 'Songe Tester',
      job: 'Test',
      instructions: 'Be brief.',
      providerId: 'mock',
      modelId: 'qwen3:4b',
      memoryLayer: 'songe',
    });
    const thread = harness.createThread({ title: 'Songe Chat', primaryBotId: bot.id });

    // Tainted check via client helper
    expect(
      songeClient.buildProxyHeaders({
        botId: bot.id,
        threadId: thread.id,
        tainted: true,
        autoLearn: true,
      })['x-songe-learn'],
    ).toBe('off');

    const { runHandle } = await harness.sendUserMessage(thread.id, 'Hello Songe', {
      botId: bot.id,
    });
    const completed = await runHandle.done;
    expect(completed.status).toBe('completed');
    expect(receivedHeaders.length).toBe(1);
    expect(receivedHeaders[0]?.['x-session-id']).toBe(`${bot.id}:${thread.id}`);
    expect(receivedHeaders[0]?.['x-songe-learn']).toBeUndefined();
  });

  it('DaemonServer rejects memory-layer mutations over HTTP with 403 trusted_channel_required', async () => {
    const dir = makeTempDir();
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase({ filename: path.join(dir, 'test.db') });
    cleanups.push(() => {
      db.close();
    });

    const mock = new MockModelProvider({ scriptedTurns: [] });
    const harness = new AgentHarness({
      db,
      providers: new Map<ProviderId, IModelProvider>([['mock', mock]]),
      auditLog: makeAuditLog(dir),
    });
    const bot = harness.createBot({
      name: 'Gate Bot',
      job: 'Test',
      instructions: 'Test.',
      providerId: 'mock',
      modelId: 'mock-1',
    });

    const server = new DaemonServer({ harness, bearerToken: 'tok_test_1234567890' });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    const httpRes = await fetch(`${addr.httpUrl}/v1/bots/${bot.id}/memory-layer`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${addr.bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ memoryLayer: 'songe' }),
    });
    expect(httpRes.status).toBe(403);
    const body = (await httpRes.json()) as { code?: string };
    expect(body.code).toBe('trusted_channel_required');

    expect(formatNsnEvidenceBlock({ renderedText: '', tokenCount: 0, itemCount: 0, items: [], diagnosticExplain: {} })).toBe('');
  });
});

