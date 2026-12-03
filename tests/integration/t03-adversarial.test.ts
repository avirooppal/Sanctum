import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DockerWslRuntime,
  PodmanWslRuntime,
  sanitizeBotContainerId,
  type ExecFn,
} from '@sanctum/core/computer';
import {
  EgressLedger,
  EgressProxy,
  isPrivateOrReservedIp,
  validateConnectTarget,
  validateEgressUrl,
} from '@sanctum/core/security';

const PUBLIC_IP = '93.184.216.34';
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function proxyHttpRequest(
  proxyPort: number,
  targetUrl: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function proxyConnectStatus(
  proxyPort: number,
  authority: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; socket?: net.Socket }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
    });

    req.on('connect', (res, socket) => {
      resolve({ statusCode: res.statusCode ?? 0, socket });
    });

    req.on('response', (res) => {
      res.resume();
      resolve({ statusCode: res.statusCode ?? 0 });
    });

    req.on('error', reject);
    req.end();
  });
}

describe('T-03 Adversarial QA: SSRF & URL Bypass Attempts', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('blocks decimal, octal, hex, and shorthand IPv4 loopback/private representations', async () => {
    const bypassUrls = [
      'http://2130706433/', // 127.0.0.1 decimal
      'http://0177.0.0.1/', // 127.0.0.1 octal
      'http://0x7f000001/', // 127.0.0.1 hex
      'http://127.1/', // 127.0.0.1 shorthand
      'http://0x7f.0.0.1/', // mixed hex
      'http://2852039166/latest/meta-data/', // 169.254.169.254 decimal
      'http://167772161/', // 10.0.0.1 decimal
    ];

    for (const url of bypassUrls) {
      const res = await validateEgressUrl(url, {
        customResolver: async () => [PUBLIC_IP],
      });
      expect(res.allowed, `SSRF bypass must be blocked: ${url}`).toBe(false);
    }
  });

  it('blocks all IPv6 loopback, mapped IPv4, link-local, ULA, and unspecified edge cases', async () => {
    const ipv6Urls = [
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[0:0:0:0:0:ffff:7f00:1]/',
      'http://[fe80::1]/',
      'http://[fc00::1]/',
      'http://[fd12::1]/',
      'http://[::]/',
    ];

    for (const url of ipv6Urls) {
      const res = await validateEgressUrl(url, {
        customResolver: async () => [PUBLIC_IP],
      });
      expect(res.allowed, `IPv6 SSRF must be blocked: ${url}`).toBe(false);
    }

    const directIps = [
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '0:0:0:0:0:ffff:7f00:1',
      'fe80::1',
      'fc00::1',
      'fd12::1',
      '::',
    ];
    for (const ip of directIps) {
      expect(isPrivateOrReservedIp(ip).isPrivate, `IPv6 must be classified private: ${ip}`).toBe(
        true,
      );
    }
  });

  it('blocks trailing dot, uppercase, and userinfo/fragment host confusion tricks', async () => {
    const trickUrls = [
      'http://localhost./',
      'http://LOCALHOST/',
      'http://LOCALHOST.:8080/',
      'http://allowed.com@127.0.0.1/',
      'http://127.0.0.1#@allowed.com/',
      'http://allowed.com@localhost/',
      'http://allowed.com@[::1]/',
    ];

    for (const url of trickUrls) {
      const res = await validateEgressUrl(url, {
        domainAllowlist: ['allowed.com'],
        customResolver: async () => [PUBLIC_IP],
      });
      expect(res.allowed, `Host confusion trick must be blocked: ${url}`).toBe(false);
    }
  });

  it('blocks dangerous non-http(s) schemes', async () => {
    const blockedSchemes = [
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      'data:text/html,hi',
      'chrome://settings',
      'ftp://example.com',
    ];

    for (const url of blockedSchemes) {
      const res = await validateEgressUrl(url, {
        customResolver: async () => [PUBLIC_IP],
      });
      expect(res.allowed, `Blocked scheme must be rejected: ${url}`).toBe(false);
      expect(res.code).toBe('HARD_BLOCKED_SCHEME');
    }
  });

  it('blocks local inference ports (11434, 1234) even on a public-looking hostname', async () => {
    const policy = {
      customResolver: async () => [PUBLIC_IP],
    };

    const ollamaPublic = await validateEgressUrl('http://example.com:11434/api/tags', policy);
    expect(ollamaPublic.allowed, 'Port 11434 must be blocked even on public hostname').toBe(false);

    const lmStudioPublic = await validateEgressUrl('http://example.com:1234/v1/models', policy);
    expect(lmStudioPublic.allowed, 'Port 1234 must be blocked even on public hostname').toBe(false);

    const connectOllama = await validateConnectTarget('example.com', 11434, policy);
    expect(connectOllama.allowed, 'CONNECT to port 11434 must be blocked even on public hostname').toBe(
      false,
    );

    const connectLmStudio = await validateConnectTarget('example.com', 1234, policy);
    expect(
      connectLmStudio.allowed,
      'CONNECT to port 1234 must be blocked even on public hostname',
    ).toBe(false);
  });

  it('blocks HTTPS CONNECT tunneling to loopback, metadata, RFC1918, and DNS-rebinding hosts', async () => {
    const proxy = new EgressProxy({
      policy: {
        customResolver: async (hostname) => {
          if (hostname === 'rebind.evil.test') return ['127.0.0.1'];
          if (hostname === 'rebind-meta.evil.test') return ['169.254.169.254'];
          return [PUBLIC_IP];
        },
      },
    });
    const addr = await proxy.start();
    cleanups.push(() => proxy.stop());

    const blockedAuthorities = [
      '127.0.0.1:11434',
      '169.254.169.254:80',
      'localhost:443',
      '10.0.0.1:443',
      '172.16.0.1:443',
      '192.168.1.1:443',
      '[::1]:443',
      'rebind.evil.test:443',
      'rebind-meta.evil.test:443',
    ];

    for (const authority of blockedAuthorities) {
      const res = await proxyConnectStatus(addr.port, authority, {
        'X-Sanctum-Bot-Id': 'bot-adv',
      });
      res.socket?.destroy();
      expect(res.statusCode, `CONNECT to ${authority} must return 403`).toBe(403);
    }
  });

  it('blocks HTTP redirect chain bypasses to metadata, loopback port, file://, and protocol-relative //127.0.0.1/', async () => {
    const origin = http.createServer((req, res) => {
      if (req.url === '/r-meta') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/r-ollama') {
        res.writeHead(302, { Location: 'http://127.0.0.1:11434/' });
        res.end();
        return;
      }
      if (req.url === '/r-file') {
        res.writeHead(302, { Location: 'file:///etc/passwd' });
        res.end();
        return;
      }
      if (req.url === '/r-proto-rel') {
        res.writeHead(302, { Location: '//127.0.0.1/' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('OK');
    });

    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => origin.close(() => resolve())),
    );
    const originPort = (origin.address() as net.AddressInfo).port;

    const proxy = new EgressProxy({
      policy: { customResolver: async () => [PUBLIC_IP] },
      upstreamDialer: (_ip, _port) => net.connect({ host: '127.0.0.1', port: originPort }),
    });
    const addr = await proxy.start();
    cleanups.push(() => proxy.stop());

    for (const redirectPath of ['/r-meta', '/r-ollama', '/r-file', '/r-proto-rel']) {
      const res = await proxyHttpRequest(addr.port, `http://public.example.com${redirectPath}`, {
        'X-Sanctum-Bot-Id': 'bot-adv',
      });
      expect(res.statusCode, `Redirect ${redirectPath} must be blocked with 403`).toBe(403);
      expect(res.headers['x-sanctum-egress-blocked']).toBeTruthy();
    }
  });

  it('Offline Mode kill-switch blocks new HTTP + CONNECT requests AND terminates active connections', async () => {
    // Slow/streaming HTTP server + persistent TCP server for CONNECT
    const tcpServer = net.createServer((socket) => {
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => tcpServer.close(() => resolve())),
    );
    const tcpPort = (tcpServer.address() as net.AddressInfo).port;

    let releaseSlowHttp: (() => void) | null = null;
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('CHUNK1');
      releaseSlowHttp = () => {
        if (!res.writableEnded) res.end('CHUNK2');
      };
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      releaseSlowHttp?.();
      return new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });
    const httpPort = (httpServer.address() as net.AddressInfo).port;

    const proxy = new EgressProxy({
      policy: { customResolver: async () => [PUBLIC_IP] },
      upstreamDialer: (_ip, port) =>
        net.connect({ host: '127.0.0.1', port: port === 443 ? tcpPort : httpPort }),
    });
    const addr = await proxy.start();
    cleanups.push(() => proxy.stop());

    // 1. Open active CONNECT tunnel
    const conn = await proxyConnectStatus(addr.port, 'tunnel.example.com:443');
    expect(conn.statusCode).toBe(200);
    expect(conn.socket).toBeDefined();
    const tunnelSocket = conn.socket!;
    const tunnelClosed = new Promise<boolean>((resolve) => {
      tunnelSocket.once('close', () => resolve(true));
      tunnelSocket.once('end', () => resolve(true));
    });

    // 2. Open active streaming HTTP request
    let activeHttpReq: http.ClientRequest | null = null;
    const { terminated: httpStreamTerminated } = await new Promise<{
      terminated: Promise<boolean>;
    }>((resolveStarted, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          method: 'GET',
          path: 'http://stream.example.com/slow',
        },
        (res) => {
          res.once('data', () => {
            const terminated = new Promise<boolean>((resolveTerm) => {
              const timer = setTimeout(() => resolveTerm(false), 400);
              const done = () => {
                clearTimeout(timer);
                resolveTerm(true);
              };
              res.once('close', done);
              res.once('aborted', done);
              res.once('error', done);
              req.once('error', done);
            });
            resolveStarted({ terminated });
          });
        },
      );
      activeHttpReq = req;
      req.on('error', reject);
      req.end();
    });
    cleanups.push(() => {
      activeHttpReq?.destroy();
    });

    // Toggle Offline Mode mid-session
    proxy.setOfflineMode(true);

    // Active CONNECT tunnel must be severed
    await expect(tunnelClosed).resolves.toBe(true);

    // Active HTTP streaming connection must also be severed
    await expect(httpStreamTerminated).resolves.toBe(true);

    // New HTTP and CONNECT requests must be blocked
    const newHttp = await proxyHttpRequest(addr.port, 'http://example.com/after-offline');
    expect(newHttp.statusCode).toBe(403);
    expect(newHttp.headers['x-sanctum-egress-blocked']).toBe('OFFLINE_MODE');

    const newConn = await proxyConnectStatus(addr.port, 'example.com:443');
    newConn.socket?.destroy();
    expect(newConn.statusCode).toBe(403);
  });
});

describe('T-03 Adversarial QA: Egress Ledger Redaction', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('never leaks query strings, auth headers, proxy auth passwords, userinfo, or secret paths to egress_ledger.jsonl', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t03-adv-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const ledgerPath = path.join(tmpDir, 'egress_ledger.jsonl');
    const ledger = new EgressLedger(ledgerPath);

    const origin = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
    });
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => origin.close(() => resolve())),
    );
    const originPort = (origin.address() as net.AddressInfo).port;

    const proxy = new EgressProxy({
      ledger,
      policy: { customResolver: async () => [PUBLIC_IP] },
      upstreamDialer: () => net.connect({ host: '127.0.0.1', port: originPort }),
    });
    const addr = await proxy.start();
    cleanups.push(() => proxy.stop());

    const proxyAuthHeader = `Basic ${Buffer.from('bot-secret-test:PROXY_SECRET_777').toString('base64')}`;

    // 1. Allowed request with sensitive query string, Authorization, Proxy-Authorization, and userinfo
    const res1 = await proxyHttpRequest(
      addr.port,
      'http://user:PASS@example.com/secret/path?api_key=SECRET123&token=XYZ&foo=bar',
      {
        Authorization: 'Bearer SECRET_BEARER',
        'Proxy-Authorization': proxyAuthHeader,
      },
    );
    expect(res1.statusCode).toBe(200);

    // 2. Blocked request with sensitive query string, userinfo, and secret path
    const res2 = await proxyHttpRequest(
      addr.port,
      'http://user:PASS@127.0.0.1/secret/path?api_key=SECRET123&token=XYZ',
      {
        Authorization: 'Bearer SECRET_BEARER',
        'Proxy-Authorization': proxyAuthHeader,
      },
    );
    expect(res2.statusCode).toBe(403);

    // 3. Direct ledger record with https userinfo URL + auth/query in reason
    ledger.record({
      botId: 'bot-secret-test',
      domain: 'https://user:PASS@example.com/secret/path?foo=bar',
      action: 'http',
      allowed: true,
      reason: 'Auth Bearer SECRET_BEARER query ?api_key=SECRET123&token=XYZ',
    });

    const rawLedger = fs.readFileSync(ledgerPath, 'utf8');
    const forbiddenSubstrings = [
      'SECRET123',
      'XYZ',
      'SECRET_BEARER',
      'PROXY_SECRET_777',
      'PASS',
      'secret/path',
      'api_key',
      'foo=bar',
    ];
    for (const secret of forbiddenSubstrings) {
      expect(rawLedger, `egress_ledger.jsonl must not contain "${secret}"`).not.toContain(secret);
    }

    const entries = ledger.readAll();
    expect(entries.length).toBeGreaterThanOrEqual(3);
    expect(entries[0]?.domain).toBe('example.com');
  });
});

describe('T-03 Adversarial QA: Container Runtime Hardening & Lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects or safely sanitizes malicious botIds against injection', () => {
    // Purely invalid / traversal-only botId must throw
    expect(() => sanitizeBotContainerId('../../../')).toThrow();
    expect(() => sanitizeBotContainerId('   ')).toThrow();

    const maliciousIds = ['../evil', 'bot; rm -rf /', 'bot$(id)', 'bot`whoami`'];
    const runtime = new PodmanWslRuntime({
      proxyUrl: 'http://127.0.0.1:18080',
      useWslWrapper: false,
    });

    for (const badId of maliciousIds) {
      const safe = sanitizeBotContainerId(badId);
      expect(safe).toMatch(/^[a-z0-9_-]+$/);
      expect(safe).not.toContain('..');
      expect(safe).not.toContain('/');
      expect(safe).not.toContain(';');
      expect(safe).not.toContain('$');
      expect(safe).not.toContain('`');

      const args = runtime.buildRunArgs(badId, 30001, 30002);
      const nameIdx = args.indexOf('--name');
      const containerName = args[nameIdx + 1] ?? '';
      expect(containerName).toMatch(/^sanctum-bot-[a-z0-9_-]+$/);

      const volIdx = args.indexOf('-v');
      const volArg = args[volIdx + 1] ?? '';
      expect(volArg).toMatch(/^sanctum-bot-[a-z0-9_-]+:\/home\/bot$/);
    }
  });

  it('enforces zero host bind mounts, mandatory hardening flags, resource caps, and 127.0.0.1-only ports on both Podman and Docker', () => {
    const runtimes = [
      new PodmanWslRuntime({ proxyUrl: 'http://127.0.0.1:18080', useWslWrapper: false }),
      new DockerWslRuntime({ proxyUrl: 'http://127.0.0.1:18080', useWslWrapper: false }),
    ];

    for (const runtime of runtimes) {
      const args = runtime.buildRunArgs('bot-hardened', 31001, 31002);

      // Mandatory security flags & resource limits
      expect(args).toContain('--cap-drop=ALL');
      expect(args).toContain('--security-opt=no-new-privileges');
      expect(args).toContain('--read-only');
      expect(args).toContain('--pids-limit=128');
      expect(args).toContain('--memory=2g');
      expect(args).toContain('--cpus=2');
      expect(args).toContain('--user');
      expect(args[args.indexOf('--user') + 1]).toBe('1000:1000');

      // Forbidden dangerous flags
      expect(args).not.toContain('--privileged');
      expect(args.some((a) => a.includes('network=host') || a.includes('net=host'))).toBe(false);

      // Zero host bind mounts
      expect(args.some((a) => a.includes('type=bind'))).toBe(false);
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '-v' || args[i] === '--volume') {
          const mountSpec = args[i + 1] ?? '';
          const source = mountSpec.split(':')[0] ?? '';
          expect(source.startsWith('/'), `Host path bind mount forbidden: ${mountSpec}`).toBe(false);
          expect(source.startsWith('.'), `Relative bind mount forbidden: ${mountSpec}`).toBe(false);
          expect(/^[a-zA-Z]:/.test(source), `Windows bind mount forbidden: ${mountSpec}`).toBe(
            false,
          );
          expect(mountSpec).toBe('sanctum-bot-bot-hardened:/home/bot');
        }
        if (args[i] === '-p' || args[i] === '--publish') {
          const portSpec = args[i + 1] ?? '';
          expect(
            portSpec.startsWith('127.0.0.1:'),
            `Port binding must be 127.0.0.1-only: ${portSpec}`,
          ).toBe(true);
        }
      }
    }
  });

  it('enforces pauseForHuman, resumeFromHuman, and freezeAll without takeover bypass', async () => {
    const bridgeCalls: Array<{ endpoint: string; type: string }> = [];
    const execCalls: Array<{ cmd: string; args: string[] }> = [];
    const mockExec: ExecFn = async (cmd, args) => {
      execCalls.push({ cmd, args });
      return { stdout: 'cid-123\n', stderr: '', exitCode: 0 };
    };

    let nextPort = 32000;
    const runtime = new PodmanWslRuntime({
      useWslWrapper: false,
      idleTimeoutMs: 60_000,
      exec: mockExec,
      allocatePort: async () => ++nextPort,
      bridgeRequest: async (endpoint, action) => {
        bridgeCalls.push({ endpoint, type: action.type });
        return { ok: true, url: 'https://example.com' };
      },
    });

    await runtime.ensureRunning('bot-a');
    await runtime.ensureRunning('bot-b');

    // Pause bot-a for human takeover
    await runtime.pauseForHuman('bot-a');
    expect(runtime.getSession('bot-a')?.status).toBe('paused_for_human');

    // Attempt action while paused -> MUST fail and MUST NOT invoke bridge
    const pausedRes = await runtime.execBrowserAction('bot-a', {
      type: 'click',
      selector: '#submit',
    });
    expect(pausedRes.ok).toBe(false);
    expect(pausedRes.error).toMatch(/paused/i);
    expect(bridgeCalls).toHaveLength(0);

    // Resume bot-a -> automation restored
    await runtime.resumeFromHuman('bot-a');
    expect(runtime.getSession('bot-a')?.status).toBe('running');
    const resumedRes = await runtime.execBrowserAction('bot-a', {
      type: 'snapshot_dom',
    });
    expect(resumedRes.ok).toBe(true);
    expect(bridgeCalls).toHaveLength(1);

    // freezeAll stops ALL active bots immediately
    await runtime.freezeAll();
    expect(runtime.getSession('bot-a')?.status).toBe('stopped');
    expect(runtime.getSession('bot-b')?.status).toBe('stopped');

    // Further actions rejected until restarted
    const afterFreezeA = await runtime.execBrowserAction('bot-a', { type: 'snapshot_dom' });
    const afterFreezeB = await runtime.execBrowserAction('bot-b', { type: 'snapshot_dom' });
    expect(afterFreezeA.ok).toBe(false);
    expect(afterFreezeB.ok).toBe(false);
    expect(bridgeCalls).toHaveLength(1);

    runtime.dispose();
  });

  it('auto-stops container after idle timeout and restarts cleanly on next ensureRunning', async () => {
    vi.useFakeTimers();
    const stopCalls: string[][] = [];
    const runCalls: string[][] = [];

    let nextPort = 33000;
    const runtime = new DockerWslRuntime({
      useWslWrapper: false,
      idleTimeoutMs: 5_000,
      exec: async (_cmd, args) => {
        if (args[0] === 'stop') stopCalls.push(args);
        if (args[0] === 'run') runCalls.push(args);
        return { stdout: `cid-${runCalls.length}\n`, stderr: '', exitCode: 0 };
      },
      allocatePort: async () => ++nextPort,
      bridgeRequest: async () => ({ ok: true, url: 'https://example.com' }),
    });

    const s1 = await runtime.ensureRunning('bot-idle');
    expect(s1.status).toBe('running');
    expect(runCalls).toHaveLength(1);

    // Advance past idle timeout
    await vi.advanceTimersByTimeAsync(5_001);
    expect(runtime.getSession('bot-idle')?.status).toBe('stopped');
    expect(stopCalls.length).toBeGreaterThanOrEqual(1);

    // Action while stopped must fail
    const stoppedAct = await runtime.execBrowserAction('bot-idle', { type: 'snapshot_dom' });
    expect(stoppedAct.ok).toBe(false);

    // Next ensureRunning restarts cleanly
    const s2 = await runtime.ensureRunning('bot-idle');
    expect(s2.status).toBe('running');
    expect(runCalls).toHaveLength(2);
    const restartedAct = await runtime.execBrowserAction('bot-idle', { type: 'snapshot_dom' });
    expect(restartedAct.ok).toBe(true);

    runtime.dispose();
  });
});

describe('T-03 Adversarial QA: Dockerfile & Bridge Static Security Audit', () => {
  it('Dockerfile runs as non-root USER bot, has no sudo, and strips setuid/setgid bits', () => {
    const dockerfilePath = path.join(REPO_ROOT, 'container', 'bot-image', 'Dockerfile');
    const content = fs.readFileSync(dockerfilePath, 'utf8');

    // Non-root USER bot must be the final USER directive
    const userDirectives = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^USER\s+/i.test(l));
    expect(userDirectives.length).toBeGreaterThanOrEqual(1);
    expect(userDirectives[userDirectives.length - 1]).toMatch(/^USER\s+bot$/i);

    // Must not install or configure sudo
    const nonCommentLines = content
      .split(/\r?\n/)
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(nonCommentLines).not.toMatch(/\bsudo\b/i);

    // Must strip setuid/setgid bits
    expect(nonCommentLines).toMatch(/chmod\s+a-s/);
  });

  it('bridge.mjs masks password inputs during screenshots and binds only to container-internal/loopback port', () => {
    const bridgePath = path.join(REPO_ROOT, 'container', 'bot-image', 'bridge.mjs');
    const bridgeContent = fs.readFileSync(bridgePath, 'utf8');

    // Password input masking must be present before screenshot capture
    expect(bridgeContent).toContain('input[type="password"]');
    expect(bridgeContent).toMatch(/screenshot/);

    // Must bind to 127.0.0.1 or container-internal 0.0.0.0 (never an external IP)
    const listenMatch = bridgeContent.match(/server\.listen\(\s*BRIDGE_PORT\s*,\s*['"]([^'"]+)['"]/);
    expect(listenMatch).not.toBeNull();
    expect(['127.0.0.1', '0.0.0.0']).toContain(listenMatch?.[1]);

    // Entrypoint x11vnc must bind strictly to -localhost
    const entrypointPath = path.join(REPO_ROOT, 'container', 'bot-image', 'entrypoint.sh');
    const entrypointContent = fs.readFileSync(entrypointPath, 'utf8');
    expect(entrypointContent).toMatch(/x11vnc[^\n]*-localhost/);
  });
});
