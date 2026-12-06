import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BuiltinLocalReader,
  createSandboxAndBrowserTools,
  HostFolderSandbox,
  HybridWebReader,
  resolveModelPathAgainstGrants,
} from '@sanctum/core/capabilities';
import { CompanionManager } from '@sanctum/core/computer';
import { AgentHarness, ToolInfrastructureError } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { DaemonServer } from '../../apps/daemon/server.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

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
        method,
        path: reqPath,
        headers: payload
          ? {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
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
    if (payload) req.write(payload);
    req.end();
  });
}

describe('T-20 Live Tool Reliability', () => {
  it('de-doubles grant basename and expands home prefixes while preserving escape blocks', () => {
    const fakeHome = makeTempDir('sanctum-t20-home-');
    const desktopDir = path.join(fakeHome, 'Desktop');
    fs.mkdirSync(desktopDir, { recursive: true });
    const realDesktop = fs.realpathSync(desktopDir);

    // 1. Grant basename de-doubling (case-insensitive)
    expect(resolveModelPathAgainstGrants([realDesktop], 'desktop/dogs/dogs.py', fakeHome)).toBe(
      path.join(realDesktop, 'dogs', 'dogs.py'),
    );
    expect(resolveModelPathAgainstGrants([realDesktop], 'Desktop\\dogs\\dogs.py', fakeHome)).toBe(
      path.join(realDesktop, 'dogs', 'dogs.py'),
    );

    // 2. Normal relative path stays under grant
    expect(resolveModelPathAgainstGrants([realDesktop], 'dogs/dogs.py', fakeHome)).toBe(
      path.join(realDesktop, 'dogs', 'dogs.py'),
    );

    // 3. Home prefix expansion
    expect(resolveModelPathAgainstGrants([realDesktop], '~/Desktop/dogs/dogs.py', fakeHome)).toBe(
      path.join(realDesktop, 'dogs', 'dogs.py'),
    );
    expect(
      resolveModelPathAgainstGrants([realDesktop], '%USERPROFILE%\\Desktop\\dogs\\dogs.py', fakeHome),
    ).toBe(path.join(realDesktop, 'dogs', 'dogs.py'));

    // 4. Full HostFolderSandbox still blocks .., UNC, ADS, and outside-grant paths
    const db = openDatabase({ filename: ':memory:' });
    try {
      const repos = new StorageRepositories(db);
      const bot = repos.bots.create({
        name: 'PathBot',
        job: 'Files',
        instructions: 'Test',
        providerId: 'mock',
        modelId: 'mock-local',
      });
      repos.folders.add(bot.id, realDesktop);
      const sandbox = new HostFolderSandbox(repos);

      const resolved = sandbox.resolveWritableFilePath(bot.id, 'desktop/dogs/dogs.py');
      expect(resolved).toBe(path.join(realDesktop, 'dogs', 'dogs.py'));

      expect(() => sandbox.resolveWritableFilePath(bot.id, '../outside.txt')).toThrow(/traversal/i);
      expect(() => sandbox.resolveWritableFilePath(bot.id, '\\\\server\\share\\x.txt')).toThrow(
        /UNC/i,
      );
      expect(() =>
        sandbox.resolveWritableFilePath(bot.id, path.join(fakeHome, 'not-granted.txt')),
      ).toThrow(/outside/i);
    } finally {
      db.close();
    }
  });

  it('fails fast on infrastructure errors without untrusted wrapping or 120s timeout', async () => {
    const dataDir = makeTempDir('sanctum-t20-harness-');
    const db = openDatabase({ filename: ':memory:' });
    try {
      const auditLog = new AuditLog({
        auditPath: path.join(dataDir, 'audit.jsonl'),
        headPath: path.join(dataDir, 'audit_head.json'),
        hmacKey: Buffer.alloc(32, 7),
      });
      const mockProvider = new MockModelProvider({
        scriptedTurns: [
          {
            content: '',
            toolCalls: [
              {
                id: 'tc-docker-down',
                name: 'sandbox_run',
                arguments: { command: 'python3 -c "print(1)"' },
              },
            ],
            finishReason: 'tool_calls',
          },
          {
            // Should NEVER be reached because infra error short-circuits immediately
            content: 'Should not loop back to model',
            toolCalls: [],
            finishReason: 'stop',
          },
        ],
      });

      const sandboxTools = createSandboxAndBrowserTools({
        getContainerRuntime: () => undefined,
        isOfflineMode: () => false,
      });

      const harness = new AgentHarness({
        db,
        providers: new Map([['mock', mockProvider]]),
        auditLog,
        tools: sandboxTools,
        runTimeoutMs: 120_000,
        toolTimeoutMs: 30_000,
      });

      const bot = harness.createBot({
        name: 'Runner',
        job: 'Code',
        instructions: 'Run code',
        providerId: 'mock',
        modelId: 'mock-local',
        autonomyLevel: 'full_access',
      });
      harness.setBotSuperpower(bot.id, 'run_commands', 'allow');
      const thread = harness.createThread({ kind: 'direct', title: 'Test', primaryBotId: bot.id });

      const startedAt = Date.now();
      const handle = await harness.startRun(bot.id, thread.id, 'run hello', 'chat');
      const finished = await handle.done;
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(5_000);
      expect(finished.status).toBe('completed');
      expect(finished.tainted).toBe(false);

      const invocations = harness.listToolInvocations(thread.id);
      expect(invocations).toHaveLength(1);
      expect(invocations[0]!.status).toBe('failed');
      expect(invocations[0]!.detailJson ?? '').not.toContain('<untrusted_');
      expect(invocations[0]!.detailJson ?? '').toContain('system, not retryable');

      const messages = harness.listMessages(thread.id);
      const lastBotMsg = messages.filter((m) => m.senderType === 'bot').at(-1);
      expect(lastBotMsg?.contentMd).toMatch(/unavailable/i);
      expect(lastBotMsg?.contentMd).not.toContain('<untrusted_');
    } finally {
      db.close();
    }
  });

  it('injects granted host folders and sandbox isolation guidance into system prompt', async () => {
    const dataDir = makeTempDir('sanctum-t20-prompt-');
    const desktopDir = path.join(dataDir, 'Desktop');
    fs.mkdirSync(desktopDir, { recursive: true });
    const db = openDatabase({ filename: ':memory:' });
    try {
      const repos = new StorageRepositories(db);
      const folderSandbox = new HostFolderSandbox(repos);
      const auditLog = new AuditLog({
        auditPath: path.join(dataDir, 'audit.jsonl'),
        headPath: path.join(dataDir, 'audit_head.json'),
        hmacKey: Buffer.alloc(32, 8),
      });
      const mockProvider = new MockModelProvider({
        scriptedTurns: [{ content: 'ok', toolCalls: [], finishReason: 'stop' }],
      });
      const sandboxTools = createSandboxAndBrowserTools({
        getContainerRuntime: () => undefined,
        isOfflineMode: () => false,
      });

      const harness = new AgentHarness({
        db,
        providers: new Map([['mock', mockProvider]]),
        auditLog,
        folderSandbox,
        tools: sandboxTools,
      });

      const bot = harness.createBot({
        name: 'PromptBot',
        job: 'Helper',
        instructions: 'Base instructions.',
        providerId: 'mock',
        modelId: 'mock-local',
      });
      repos.folders.add(bot.id, desktopDir);
      harness.setBotSuperpower(bot.id, 'run_commands', 'ask');
      const thread = harness.createThread({ kind: 'direct', title: 'Prompt', primaryBotId: bot.id });

      const handle = await harness.startRun(bot.id, thread.id, 'hi', 'chat');
      await handle.done;

      const req = mockProvider.recordedRequests[0]!;
      const systemMsg = req.messages.find((m) => m.role === 'system')?.content ?? '';
      expect(systemMsg).toContain(fs.realpathSync(desktopDir));
      expect(systemMsg).toContain('do not repeat the granted folder');
      expect(systemMsg).toContain('NO host filesystem mounts');
    } finally {
      db.close();
    }
  });

  it('enforces SSRF, redirect SSRF, Offline Mode, robots.txt, and HTML->Markdown in BuiltinLocalReader', async () => {
    let offline = false;
    const mockFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr === 'https://example.com/robots.txt') {
        return new Response('User-agent: *\nDisallow: /private/\n', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      if (urlStr === 'https://example.com/' || urlStr === 'https://example.com') {
        return new Response(
          '<!doctype html><html><head><title>Example Domain</title></head><body><h1>Example Domain</h1><p>Hello world.</p><a href="/docs">Docs</a><a href="/private/secret">Secret</a></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (urlStr === 'https://example.com/docs') {
        return new Response('<html><head><title>Docs</title></head><body><p>Public docs.</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (urlStr === 'https://example.com/private/secret') {
        return new Response('<html><body>TOP SECRET</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (urlStr === 'https://example.com/redirect-ssrf') {
        return new Response('', {
          status: 302,
          headers: { location: 'http://127.0.0.1:11434/api/tags' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const reader = new BuiltinLocalReader({
      isOfflineMode: () => offline,
      fetchImpl: mockFetch,
      browserPolicy: {
        customResolver: async () => ['93.184.216.34'],
      },
    });

    // 1. Clean HTML -> Markdown scrape
    const scraped = await reader.scrape('https://example.com/');
    expect(scraped.title).toBe('Example Domain');
    expect(scraped.markdown).toContain('# Example Domain');
    expect(scraped.markdown).toContain('Hello world.');

    // 2. Crawl respects robots.txt and skips /private/
    const crawled = await reader.crawl('https://example.com/', { limit: 10, maxDepth: 2 });
    const crawledUrls = crawled.pages.map((p) => p.url);
    expect(crawledUrls).toContain('https://example.com/');
    expect(crawledUrls).toContain('https://example.com/docs');
    expect(crawledUrls).not.toContain('https://example.com/private/secret');

    // 3. ignoreRobotsTxt=true rejected
    await expect(
      reader.crawl('https://example.com/', { ignoreRobotsTxt: true }),
    ).rejects.toThrow(/robots\.txt/i);

    // 4. Pre-flight SSRF blocked
    await expect(reader.scrape('http://127.0.0.1:8080/')).rejects.toThrow(/Blocked target URL/i);
    await expect(reader.scrape('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(
      /Blocked target URL/i,
    );

    // 5. Post-redirect SSRF blocked
    await expect(reader.scrape('https://example.com/redirect-ssrf')).rejects.toThrow(
      /Blocked redirected response URL/i,
    );

    // 6. Offline Mode blocked
    offline = true;
    await expect(reader.scrape('https://example.com/')).rejects.toThrow(/Offline Mode/i);

    // 7. HybridWebReader falls back to builtin when firecrawl is absent
    offline = false;
    const hybrid = new HybridWebReader({ builtin: reader });
    const res = await hybrid.scrape('https://example.com/');
    expect(res.backend).toBe('builtin_local_reader');
    expect(res.title).toBe('Example Domain');
  });

  it('manages mocked CompanionManager lifecycle and enforces Named Pipe on POST /v1/companions/:name/start', async () => {
    const dataDir = makeTempDir('sanctum-t20-companions-');
    let dockerUp = false;
    let searxUp = false;
    let spawnedDesktop = false;

    const manager = new CompanionManager({
      dataDir,
      platform: 'win32',
      dockerStartTimeoutMs: 5_000,
      fileExists: (p) => p.includes('Docker Desktop.exe') || fs.existsSync(p),
      spawnDetached: () => {
        spawnedDesktop = true;
        dockerUp = true;
      },
      sleep: async () => undefined,
      exec: async (cmd, args) => {
        if (cmd === 'docker' && args[0] === 'info') {
          return dockerUp
            ? { stdout: '27.5.1\n', stderr: '', exitCode: 0 }
            : { stdout: '', stderr: 'Cannot connect to the Docker daemon', exitCode: 1 };
        }
        if (cmd === 'docker' && args[0] === 'rm') {
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (cmd === 'docker' && args[0] === 'run' && args.includes('sanctum-searxng')) {
          searxUp = true;
          return { stdout: 'ctr-searx-123\n', stderr: '', exitCode: 0 };
        }
        if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
          return { stdout: '[]', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: 'unknown', exitCode: 1 };
      },
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('127.0.0.1:8080/search') && searxUp) {
          return new Response(JSON.stringify({ results: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error('ECONNREFUSED');
      },
    });

    const db = openDatabase({ filename: ':memory:' });
    const auditLog = new AuditLog({
      auditPath: path.join(dataDir, 'audit.jsonl'),
      headPath: path.join(dataDir, 'audit_head.json'),
      hmacKey: Buffer.alloc(32, 9),
    });
    const harness = new AgentHarness({
      db,
      providers: new Map([['mock', new MockModelProvider()]]),
      auditLog,
    });
    const server = new DaemonServer({
      harness,
      companionManager: manager,
      dataDir,
    });
    const addr = await server.start();

    try {
      // 1. GET /v1/companions over HTTP succeeds
      const listRes = await fetch(`${addr.httpUrl}/v1/companions`, {
        headers: { authorization: `Bearer ${addr.bearerToken}` },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        companions: Array<{ name: string; status: string }>;
      };
      expect(listJson.companions.map((c) => c.name)).toEqual([
        'docker',
        'searxng',
        'firecrawl',
        'bot_image',
      ]);
      expect(listJson.companions.find((c) => c.name === 'docker')?.status).toBe('stopped');

      // 2. POST /v1/companions/searxng/start over HTTP returns 403 trusted_channel_required
      const httpStart = await fetch(`${addr.httpUrl}/v1/companions/searxng/start`, {
        method: 'POST',
        headers: { authorization: `Bearer ${addr.bearerToken}` },
      });
      expect(httpStart.status).toBe(403);
      const httpStartJson = (await httpStart.json()) as { code: string };
      expect(httpStartJson.code).toBe('trusted_channel_required');

      // 3. POST /v1/companions/searxng/start over Named Pipe starts Docker + SearXNG -> 200
      const pipeStart = await pipeRequest(addr.pipePath, 'POST', '/v1/companions/searxng/start');
      expect(pipeStart.status).toBe(200);
      expect(spawnedDesktop).toBe(true);
      const companion = pipeStart.json.companion as { name: string; status: string; url?: string };
      expect(companion.name).toBe('searxng');
      expect(companion.status).toBe('running');
      expect(companion.url).toBe('http://127.0.0.1:8080');
      expect(fs.existsSync(path.join(dataDir, 'searxng', 'settings.yml'))).toBe(true);

      // 4. Invalid companion name over Named Pipe returns 400
      const invalidRes = await pipeRequest(addr.pipePath, 'POST', '/v1/companions/invalid/start');
      expect(invalidRes.status).toBe(400);
    } finally {
      await server.stop();
      db.close();
    }
  });

  it('exports ToolInfrastructureError with retryable=false', () => {
    const err = new ToolInfrastructureError('docker', 'Docker down');
    expect(err.retryable).toBe(false);
    expect(err.component).toBe('docker');
  });
});
