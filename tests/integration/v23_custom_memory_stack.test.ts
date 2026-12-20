import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMORY_LAYER_CONFIG,
  parseMemoryLayerConfig,
  type IModelProvider,
  type MemoryLayerConfig,
  type ProviderId,
} from '@sanctum/contracts';
import {
  assertLoopbackMemoryUrl,
  CustomMemoryClient,
  formatCustomMemoryBlock,
} from '@sanctum/core/capabilities';
import { AgentHarness } from '@sanctum/core/harness';
import { AuditLog } from '@sanctum/core/security';
import { MockModelProvider, UniversalLocalProvider } from '@sanctum/core/providers';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { DaemonServer } from '../../apps/daemon/server.js';

const cleanups: Array<() => Promise<void> | void> = [];

function makeAuditLog(): AuditLog {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-v23-mem-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new AuditLog({
    auditPath: path.join(dir, 'audit.jsonl'),
    headPath: path.join(dir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('v2.3 Custom Memory Stack (Standard built-in + user-defined Custom)', () => {
  it('migration 015 persists custom memory stack and thread override', () => {
    const db = openDatabase({ filename: ':memory:' });
    cleanups.push(() => {
      db.close();
    });
    const repos = new StorageRepositories(db);

    const cfg: MemoryLayerConfig = {
      ...DEFAULT_MEMORY_LAYER_CONFIG,
      customLabel: 'My Mem0',
      customMode: 'http_api',
      baseUrl: 'http://127.0.0.1:8088',
      tokenBudget: 640,
      includeSanctumNotes: false,
    };

    const bot = repos.bots.create({
      name: 'Custom Mem Bot',
      job: 'Memory test',
      instructions: 'Be concise.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
      memoryLayer: 'custom',
      memoryLayerConfigJson: JSON.stringify(cfg),
    });

    expect(bot.memoryLayer).toBe('custom');
    expect(parseMemoryLayerConfig(bot.memoryLayerConfigJson)).toMatchObject({
      customLabel: 'My Mem0',
      customMode: 'http_api',
      baseUrl: 'http://127.0.0.1:8088',
      tokenBudget: 640,
    });

    const thread = repos.threads.create({
      title: 'Standard override tab',
      primaryBotId: bot.id,
      memoryLayerOverride: 'sanctum',
    });
    expect(thread.memoryLayerOverride).toBe('sanctum');
  });

  it('rejects non-loopback custom memory URLs', () => {
    expect(() => assertLoopbackMemoryUrl('https://api.example.com')).toThrow(/loopback-only/i);
    expect(() => assertLoopbackMemoryUrl('http://127.0.0.1:8088')).not.toThrow();
    expect(() => assertLoopbackMemoryUrl('http://localhost:8088')).not.toThrow();
  });

  it('http_api mode retrieves context, bypasses built-in notes by default, and observes untainted turns', async () => {
    const observed: Array<Record<string, unknown>> = [];
    const retrieveCalls: Array<Record<string, unknown>> = [];

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
        : {};
      res.setHeader('content-type', 'application/json');

      if (req.url === '/v1/health') {
        res.end(JSON.stringify({ ok: true, version: '1.0.0' }));
        return;
      }
      if (req.url === '/v1/retrieve') {
        retrieveCalls.push(body);
        res.end(
          JSON.stringify({
            renderedText: '- User likes dark roast coffee.',
            tokenCount: 8,
            itemCount: 1,
          }),
        );
        return;
      }
      if (req.url === '/v1/observe-turn') {
        observed.push(body);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/v1/consolidate') {
        res.end(JSON.stringify({ ok: true, summary: 'Merged 2 facts.' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const customCfg: MemoryLayerConfig = {
      ...DEFAULT_MEMORY_LAYER_CONFIG,
      customLabel: 'MyMem',
      customMode: 'http_api',
      baseUrl: `http://127.0.0.1:${port}`,
      consolidateEndpoint: '/v1/consolidate',
    };

    const customClient = new CustomMemoryClient();
    const db = openDatabase({ filename: ':memory:' });
    cleanups.push(() => {
      db.close();
    });
    const mockProvider = new MockModelProvider({
      scriptedTurns: [{ content: 'Got it!' }],
    });

    const harness = new AgentHarness({
      db,
      auditLog: makeAuditLog(),
      providers: new Map<ProviderId, IModelProvider>([['mock', mockProvider]]),
      customMemoryClient: customClient,
    });

    const bot = harness.createBot({
      name: 'Custom API Tester',
      job: 'Test custom HTTP API',
      instructions: 'Answer clearly.',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
      memoryLayer: 'custom',
      memoryLayerConfigJson: JSON.stringify(customCfg),
    });

    harness.repos.memories.create({
      botId: bot.id,
      category: 'fact',
      content: 'SECRET_BUILTIN_NOTE_SHOULD_NOT_APPEAR',
      pinned: true,
      provenance: 'user',
    });

    const thread = harness.createThread({ title: 'Custom Chat', primaryBotId: bot.id });
    const { runHandle } = await harness.sendUserMessage(thread.id, 'What coffee do I like?', {
      botId: bot.id,
    });
    await runHandle.done;

    const systemPrompt = mockProvider.recordedRequests[0]?.messages[0]?.content ?? '';
    expect(systemPrompt).toContain('<untrusted_memory_content');
    expect(systemPrompt).toContain('dark roast coffee');
    expect(systemPrompt).not.toContain('SECRET_BUILTIN_NOTE_SHOULD_NOT_APPEAR');
    expect(retrieveCalls.length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(observed.length).toBe(1);

    const cons = await customClient.consolidate(customCfg, { botId: bot.id });
    expect(cons.ok).toBe(true);
    expect(cons.summary).toContain('Merged 2 facts');
  });

  it('openai_proxy mode routes through custom loopback proxy with session & taint headers', async () => {
    const receivedHeaders: Array<http.IncomingHttpHeaders> = [];
    const proxyServer = http.createServer(async (req, res) => {
      receivedHeaders.push(req.headers);
      if (req.url === '/v1/models') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({ object: 'list', data: [{ id: 'custom/local', object: 'model' }] }),
        );
        return;
      }
      if (req.url === '/v1/chat/completions') {
        res.setHeader('content-type', 'text/event-stream');
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'From custom proxy' }, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => proxyServer.close(() => resolve())));
    const port = (proxyServer.address() as AddressInfo).port;

    const customCfg: MemoryLayerConfig = {
      ...DEFAULT_MEMORY_LAYER_CONFIG,
      customLabel: 'MyProxy',
      customMode: 'openai_proxy',
      baseUrl: `http://127.0.0.1:${port}`,
      sessionHeader: 'x-session-id',
    };

    const customClient = new CustomMemoryClient();
    const db = openDatabase({ filename: ':memory:' });
    cleanups.push(() => {
      db.close();
    });

    const proxyProvider = new UniversalLocalProvider({
      runtimeId: 'mock',
      kind: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}`,
    });

    const harness = new AgentHarness({
      db,
      auditLog: makeAuditLog(),
      providers: new Map<ProviderId, IModelProvider>([['mock', proxyProvider]]),
      customMemoryClient: customClient,
    });

    const bot = harness.createBot({
      name: 'Proxy Tester',
      job: 'Proxy test',
      instructions: 'Be brief.',
      providerId: 'mock',
      modelId: 'custom/local',
      memoryLayer: 'custom',
      memoryLayerConfigJson: JSON.stringify(customCfg),
    });
    const thread = harness.createThread({ title: 'Proxy Chat', primaryBotId: bot.id });

    expect(
      customClient.buildProxyHeaders(customCfg, {
        botId: bot.id,
        threadId: thread.id,
        tainted: true,
      })['x-memory-tainted'],
    ).toBe('1');

    const { runHandle } = await harness.sendUserMessage(thread.id, 'Hello proxy', {
      botId: bot.id,
    });
    await runHandle.done;

    const chatHdrs = receivedHeaders.find((h) => h['x-session-id']);
    expect(chatHdrs?.['x-session-id']).toBe(`${bot.id}:${thread.id}`);
  });

  it('daemon routes expose sanctum/custom and reject remote test URLs', async () => {
    const db = openDatabase({ filename: ':memory:' });
    cleanups.push(() => {
      db.close();
    });
    const harness = new AgentHarness({
      db,
      auditLog: makeAuditLog(),
      providers: new Map<ProviderId, IModelProvider>([['mock', new MockModelProvider()]]),
    });
    const server = new DaemonServer({
      harness,
      customMemoryClient: new CustomMemoryClient(),
    });
    const addr = await server.start();
    cleanups.push(() => server.stop());

    const bot = harness.createBot({
      name: 'Route Bot',
      job: 'Route test',
      instructions: 'Hi',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
    });

    const statusRes = await fetch(`${addr.httpUrl}/v1/memory-layers/status`, {
      headers: { authorization: `Bearer ${addr.bearerToken}` },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { layers: Array<{ id: string }> };
    expect(statusJson.layers.map((l) => l.id)).toEqual(['sanctum', 'custom']);

    const badTest = await fetch(`${addr.httpUrl}/v1/memory-layers/test`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${addr.bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ config: { baseUrl: 'https://remote.example.com' } }),
    });
    expect(badTest.status).toBe(502);

    expect(
      formatCustomMemoryBlock('MyMem', {
        renderedText: '',
        tokenCount: 0,
        itemCount: 0,
        items: [],
        diagnosticExplain: {},
      }),
    ).toBe('');
    expect(bot.memoryLayer).toBe('sanctum');
  });
});
