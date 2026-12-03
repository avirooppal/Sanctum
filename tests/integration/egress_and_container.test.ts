import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DockerWslRuntime,
  MockContainerRuntime,
  PodmanWslRuntime,
  detectContainerRuntime,
  type ExecFn,
} from '@sanctum/core/computer';
import { EgressLedger, EgressProxy, validateEgressUrl } from '@sanctum/core/security';

const PUBLIC_TEST_IP = '93.184.216.34';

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

function proxyConnectRequest(
  proxyPort: number,
  authority: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; payload?: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
    });

    req.on('connect', (res, socket) => {
      if ((res.statusCode ?? 0) !== 200) {
        socket.destroy();
        resolve({ statusCode: res.statusCode ?? 0 });
        return;
      }
      const chunks: Buffer[] = [];
      socket.on('data', (c: Buffer) => chunks.push(c));
      socket.on('end', () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          payload: Buffer.concat(chunks).toString('utf8'),
        });
      });
      socket.on('error', () => {
        resolve({ statusCode: res.statusCode ?? 0 });
      });
      socket.write('PING');
    });

    req.on('response', (res) => {
      res.resume();
      resolve({ statusCode: res.statusCode ?? 0 });
    });

    req.on('error', reject);
    req.end();
  });
}

describe('T-03 integration: Host EgressProxy, SSRF/DNS-rebinding, Offline kill-switch & redacted ledger', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function startMockOrigin(): Promise<{ port: number; server: http.Server }> {
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/ok')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('PUBLIC_ORIGIN_OK');
        return;
      }
      if (req.url?.startsWith('/redirect-metadata')) {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/redirect-rebind')) {
        res.writeHead(302, { Location: 'http://rebind.evil.test/internal' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/redirect-safe')) {
        res.writeHead(302, { Location: 'http://allowed.example.test/ok' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock origin');
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    return { port: addr.port, server };
  }

  async function startMockTlsEchoServer(): Promise<{ port: number; server: net.Server }> {
    const server = net.createServer((socket) => {
      socket.once('data', (chunk) => {
        socket.end(`ECHO:${chunk.toString('utf8')}`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock echo server');
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    return { port: addr.port, server };
  }

  it('blocks SSRF targets, private IPs, dangerous schemes, DNS rebinding, and malicious redirects', async () => {
    const origin = await startMockOrigin();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-egress-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const ledgerPath = path.join(tmpDir, 'egress_ledger.jsonl');
    const ledger = new EgressLedger(ledgerPath);

    const dnsTable: Record<string, string[]> = {
      'allowed.example.test': [PUBLIC_TEST_IP],
      'rebind.evil.test': ['127.0.0.1'],
      'meta.evil.test': ['169.254.169.254'],
      'mixed.evil.test': [PUBLIC_TEST_IP, '10.0.0.42'],
    };

    const proxy = new EgressProxy({
      port: 0,
      ledger,
      defaultBotId: 'bot-nova',
      policy: {
        customResolver: async (host) => dnsTable[host] ?? [],
      },
      upstreamDialer: (ip, port) => {
        if (ip === PUBLIC_TEST_IP) {
          return net.connect({ host: '127.0.0.1', port: origin.port });
        }
        return net.connect({ host: ip, port });
      },
    });

    const addr = await proxy.start();
    cleanups.push(() => proxy.stop());
    expect(addr.host).toBe('127.0.0.1');

    // 1. Allowed public host succeeds
    const okRes = await proxyHttpRequest(addr.port, 'http://allowed.example.test/ok');
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toBe('PUBLIC_ORIGIN_OK');

    // 2. Direct SSRF / private IP / local service port blocks via proxy
    const ssrfTargets = [
      'http://127.0.0.1:11434/api/tags',
      'http://localhost:1234/v1/models',
      'http://[::1]:11434/',
      'http://[::ffff:127.0.0.1]/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://0.0.0.0/',
      'file:///etc/passwd',
    ];

    for (const target of ssrfTargets) {
      const res = await proxyHttpRequest(addr.port, target);
      expect(res.statusCode, `expected 403 for ${target}`).toBe(403);
    }

    // Non-authority dangerous schemes (rejected at policy layer as HARD_BLOCKED_SCHEME and by HTTP parser as 400/403)
    for (const nonAuthorityTarget of ['javascript:alert(1)', 'data:text/html,hi']) {
      const policyCheck = await validateEgressUrl(nonAuthorityTarget);
      expect(policyCheck.allowed).toBe(false);
      expect(policyCheck.code).toBe('HARD_BLOCKED_SCHEME');

      const res = await proxyHttpRequest(addr.port, nonAuthorityTarget);
      expect([400, 403]).toContain(res.statusCode);
    }

    // 3. Direct DNS rebinding blocked (single private IP, metadata IP, and mixed public+private)
    for (const host of ['rebind.evil.test', 'meta.evil.test', 'mixed.evil.test']) {
      const res = await proxyHttpRequest(addr.port, `http://${host}/`);
      expect(res.statusCode, `expected DNS rebind block for ${host}`).toBe(403);
      expect(res.headers['x-sanctum-egress-blocked']).toBe('DNS_REBIND_BLOCKED');
    }

    // 4. Redirect to cloud metadata IP is intercepted and blocked
    const redirMeta = await proxyHttpRequest(
      addr.port,
      'http://allowed.example.test/redirect-metadata',
    );
    expect(redirMeta.statusCode).toBe(403);
    expect(redirMeta.headers['x-sanctum-egress-blocked']).toBe('HARD_BLOCKED_IP');
    expect(redirMeta.headers.location).toBeUndefined();

    // 5. Redirect to DNS-rebinding host is intercepted and blocked
    const redirRebind = await proxyHttpRequest(
      addr.port,
      'http://allowed.example.test/redirect-rebind',
    );
    expect(redirRebind.statusCode).toBe(403);
    expect(redirRebind.headers['x-sanctum-egress-blocked']).toBe('DNS_REBIND_BLOCKED');

    // 6. Redirect to safe public host is allowed
    const redirSafe = await proxyHttpRequest(
      addr.port,
      'http://allowed.example.test/redirect-safe',
    );
    expect(redirSafe.statusCode).toBe(302);
    expect(redirSafe.headers.location).toBe('http://allowed.example.test/ok');
  });

  it('enforces Offline Mode kill-switch immediately for both HTTP and HTTPS CONNECT', async () => {
    const origin = await startMockOrigin();
    const echo = await startMockTlsEchoServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-offline-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const ledger = new EgressLedger(path.join(tmpDir, 'egress_ledger.jsonl'));
    const proxy = new EgressProxy({
      port: 0,
      ledger,
      defaultBotId: 'bot-offline-test',
      policy: {
        customResolver: async (host) => (host === 'allowed.example.test' ? [PUBLIC_TEST_IP] : []),
      },
      upstreamDialer: (ip, port) => {
        if (ip === PUBLIC_TEST_IP && port === 443) {
          return net.connect({ host: '127.0.0.1', port: echo.port });
        }
        if (ip === PUBLIC_TEST_IP) {
          return net.connect({ host: '127.0.0.1', port: origin.port });
        }
        return net.connect({ host: ip, port });
      },
    });

    const addr = await proxy.start();
    cleanups.push(() => proxy.stop());

    // Online: HTTP and HTTPS CONNECT succeed
    expect((await proxyHttpRequest(addr.port, 'http://allowed.example.test/ok')).statusCode).toBe(200);
    const connectOk = await proxyConnectRequest(addr.port, 'allowed.example.test:443');
    expect(connectOk.statusCode).toBe(200);
    expect(connectOk.payload).toBe('ECHO:PING');

    // Enable Offline Mode kill-switch
    proxy.setOfflineMode(true);
    expect(proxy.isOfflineMode()).toBe(true);

    const httpBlocked = await proxyHttpRequest(addr.port, 'http://allowed.example.test/ok');
    expect(httpBlocked.statusCode).toBe(403);
    expect(httpBlocked.headers['x-sanctum-egress-blocked']).toBe('OFFLINE_MODE');

    const connectBlocked = await proxyConnectRequest(addr.port, 'allowed.example.test:443');
    expect(connectBlocked.statusCode).toBe(403);

    // Direct policy check also confirms Offline Mode
    const policyRes = await validateEgressUrl('https://allowed.example.test/', {
      offlineMode: true,
    });
    expect(policyRes.allowed).toBe(false);
    expect(policyRes.code).toBe('OFFLINE_MODE');

    // Re-enable online mode
    proxy.setOfflineMode(false);
    expect((await proxyHttpRequest(addr.port, 'http://allowed.example.test/ok')).statusCode).toBe(200);
  });

  it('writes redacted egress_ledger.jsonl with zero query strings, paths, credentials, or auth headers', async () => {
    const origin = await startMockOrigin();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-ledger-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const ledgerPath = path.join(tmpDir, 'egress_ledger.jsonl');
    const ledger = new EgressLedger(ledgerPath);

    const proxy = new EgressProxy({
      port: 0,
      ledger,
      policy: {
        customResolver: async (host) => (host === 'allowed.example.test' ? [PUBLIC_TEST_IP] : []),
      },
      upstreamDialer: (ip, port) => {
        if (ip === PUBLIC_TEST_IP) {
          return net.connect({ host: '127.0.0.1', port: origin.port });
        }
        return net.connect({ host: ip, port });
      },
    });

    const addr = await proxy.start();
    cleanups.push(() => proxy.stop());

    const secretQuery = 'TOP_SECRET_API_KEY_999';
    const secretBearer = 'SUPER_SECRET_BEARER_JWT_888';
    const secretUrlPass = 'URL_EMBEDDED_PASS_777';
    const proxyAuthBasic = Buffer.from('bot-quill:PROXY_PASS_666').toString('base64');

    // Allowed request with sensitive query, path, Authorization, and Proxy-Authorization
    await proxyHttpRequest(
      addr.port,
      `http://alice:${secretUrlPass}@allowed.example.test/ok?api_key=${secretQuery}`,
      {
        Authorization: `Bearer ${secretBearer}`,
        'Proxy-Authorization': `Basic ${proxyAuthBasic}`,
      },
    );

    // Blocked request with sensitive query
    await proxyHttpRequest(
      addr.port,
      `http://127.0.0.1:11434/api/chat?token=${secretQuery}`,
      {
        'X-Sanctum-Bot-Id': 'bot-echo',
        Authorization: `Bearer ${secretBearer}`,
      },
    );

    const rawLedgerText = fs.readFileSync(ledgerPath, 'utf8');
    expect(rawLedgerText).not.toContain(secretQuery);
    expect(rawLedgerText).not.toContain(secretBearer);
    expect(rawLedgerText).not.toContain(secretUrlPass);
    expect(rawLedgerText).not.toContain('PROXY_PASS_666');
    expect(rawLedgerText).not.toContain('/api/chat');
    expect(rawLedgerText).not.toContain('api_key');

    const entries = ledger.readAll();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      botId: 'bot-quill',
      domain: 'allowed.example.test',
      action: 'http',
      allowed: true,
    });
    expect(entries[1]).toMatchObject({
      botId: 'bot-echo',
      domain: '127.0.0.1',
      action: 'http',
      allowed: false,
    });
    expect(typeof entries[0]?.ts).toBe('string');
  });
});

describe('T-03 integration: Container runtimes (Mock, PodmanWslRuntime, DockerWslRuntime & detect)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('verifies PodmanWslRuntime hardening flags, zero host mounts, 127.0.0.1 binds, proxy injection, takeover & freezeAll', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const mockExec: ExecFn = async (command, args) => {
      calls.push({ command, args });
      return { stdout: 'podman-ctr-abc123\n', stderr: '', exitCode: 0 };
    };

    let nextPort = 16080;
    const runtime = new PodmanWslRuntime({
      proxyUrl: 'http://127.0.0.1:18080',
      useWslWrapper: true,
      exec: mockExec,
      allocatePort: async () => nextPort++,
      bridgeRequest: async (_endpoint, action) => ({
        ok: true,
        url: action.type === 'navigate' ? action.url : 'https://example.com',
        title: 'Example',
        domSnapshot: '<html><body>ok</body></html>',
      }),
    });

    const session = await runtime.ensureRunning('Nova Bot');
    expect(session.status).toBe('running');
    expect(session.novncWsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/websockify$/);
    expect(session.playwrightEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const runCall = calls.find((c) => c.args.includes('run'));
    expect(runCall).toBeDefined();
    expect(runCall!.command).toBe('wsl.exe');
    expect(runCall!.args).toContain('podman');
    expect(runCall!.args).toContain('--cap-drop=ALL');
    expect(runCall!.args).toContain('--security-opt=no-new-privileges');
    expect(runCall!.args).toContain('--read-only');
    expect(runCall!.args).toContain('--pids-limit=128');
    expect(runCall!.args).toContain('--memory=2g');
    expect(runCall!.args).toContain('--cpus=2');
    expect(runCall!.args).toContain('--userns=keep-id');
    expect(runCall!.args).toContain('sanctum-bot-nova-bot:/home/bot');

    // Verify ZERO host filesystem mounts (every -v target must be a named volume, not an absolute host path)
    for (let i = 0; i < runCall!.args.length; i++) {
      if (runCall!.args[i] === '-v') {
        const mountSpec = runCall!.args[i + 1] ?? '';
        expect(mountSpec).toMatch(/^sanctum-bot-[a-z0-9_-]+:\/home\/bot$/);
        expect(mountSpec).not.toMatch(/^[A-Za-z]:\\/);
        expect(mountSpec).not.toMatch(/^\//);
      }
      if (runCall!.args[i] === '-p') {
        const portSpec = runCall!.args[i + 1] ?? '';
        expect(portSpec).toMatch(/^127\.0\.0\.1:\d+:(6080|9223)$/);
      }
    }

    // Verify proxy env injection rewritten for Podman host gateway
    expect(runCall!.args).toContain('HTTP_PROXY=http://Nova%20Bot@host.containers.internal:18080');
    expect(runCall!.args).toContain('HTTPS_PROXY=http://Nova%20Bot@host.containers.internal:18080');

    // Action works while running
    const navRes = await runtime.execBrowserAction('Nova Bot', {
      type: 'navigate',
      url: 'https://example.com',
    });
    expect(navRes.ok).toBe(true);

    // Pause for human takeover -> blocks automation immediately
    await runtime.pauseForHuman('Nova Bot');
    expect(runtime.getSession('Nova Bot')?.status).toBe('paused_for_human');
    const pausedRes = await runtime.execBrowserAction('Nova Bot', { type: 'snapshot_dom' });
    expect(pausedRes.ok).toBe(false);
    expect(pausedRes.error).toContain('paused for human takeover');

    // Hand back -> resumes automation
    await runtime.resumeFromHuman('Nova Bot');
    expect(runtime.getSession('Nova Bot')?.status).toBe('running');
    const resumedRes = await runtime.execBrowserAction('Nova Bot', { type: 'snapshot_dom' });
    expect(resumedRes.ok).toBe(true);

    // Global Stop -> freezeAll halts all active containers immediately
    await runtime.ensureRunning('Echo');
    await runtime.freezeAll();
    expect(runtime.getSession('Nova Bot')?.status).toBe('stopped');
    expect(runtime.getSession('Echo')?.status).toBe('stopped');
    const stopCalls = calls.filter((c) => c.args.includes('stop'));
    expect(stopCalls.length).toBeGreaterThanOrEqual(2);

    runtime.dispose();
  });

  it('enforces 10-minute idle auto-stop timer on DockerWslRuntime', async () => {
    vi.useFakeTimers();

    const calls: Array<{ command: string; args: string[] }> = [];
    const mockExec: ExecFn = async (command, args) => {
      calls.push({ command, args });
      return { stdout: 'docker-ctr-999\n', stderr: '', exitCode: 0 };
    };

    let nextPort = 17080;
    const runtime = new DockerWslRuntime({
      proxyUrl: 'http://127.0.0.1:18080',
      exec: mockExec,
      allocatePort: async () => nextPort++,
      bridgeRequest: async () => ({ ok: true, url: 'https://example.com' }),
    });

    await runtime.ensureRunning('quill');
    const runCall = calls.find((c) => c.args.includes('run'));
    expect(runCall?.command).toBe('docker');
    expect(runCall?.args).toContain('--add-host=host.docker.internal:host-gateway');
    expect(runCall?.args).toContain('HTTP_PROXY=http://quill@host.docker.internal:18080');

    // After 9 minutes, still running
    await vi.advanceTimersByTimeAsync(9 * 60 * 1000);
    expect(runtime.getSession('quill')?.status).toBe('running');

    // Activity resets the 10-minute idle timer
    await runtime.execBrowserAction('quill', { type: 'snapshot_dom' });
    await vi.advanceTimersByTimeAsync(9 * 60 * 1000);
    expect(runtime.getSession('quill')?.status).toBe('running');

    // After 10 full minutes of inactivity, container auto-stops
    await vi.advanceTimersByTimeAsync(60 * 1000 + 50);
    expect(runtime.getSession('quill')?.status).toBe('stopped');
    expect(calls.some((c) => c.args.includes('stop') && c.args.includes('sanctum-bot-quill'))).toBe(
      true,
    );

    runtime.dispose();
  });

  it('verifies MockContainerRuntime pause-on-takeover & freezeAll parity', async () => {
    const mock = new MockContainerRuntime({
      pages: [
        {
          url: 'https://bank.example.test/login',
          title: 'Sign In',
          dom: '<form><input type="password"/></form>',
          loginGate: true,
          loginGateReason: 'Sign-in password field detected',
        },
      ],
    });

    await mock.ensureRunning('bot-1');
    const nav = await mock.execBrowserAction('bot-1', {
      type: 'navigate',
      url: 'https://bank.example.test/login',
    });
    expect(nav.ok).toBe(true);
    expect(nav.loginGateDetected).toBe(true);

    await mock.pauseForHuman('bot-1');
    const blocked = await mock.execBrowserAction('bot-1', { type: 'click', selector: '#submit' });
    expect(blocked.ok).toBe(false);

    await mock.resumeFromHuman('bot-1');
    const resumed = await mock.execBrowserAction('bot-1', { type: 'snapshot_dom' });
    expect(resumed.ok).toBe(true);

    await mock.freezeAll();
    expect(mock.freezeCount).toBe(1);
    expect(mock.getSession('bot-1')?.status).toBe('paused_for_human');
  });

  it('detectContainerRuntime prefers Podman over Docker and falls back cleanly', async () => {
    // Both available -> prefers Podman
    const both = await detectContainerRuntime({
      platform: 'win32',
      exec: async (cmd, args) => {
        if (cmd === 'wsl.exe' && args.includes('--status')) {
          return { stdout: 'Default Version: 2\n', stderr: '', exitCode: 0 };
        }
        if (cmd === 'wsl.exe' && args.includes('podman')) {
          return { stdout: 'podman version 4.9.3\n', stderr: '', exitCode: 0 };
        }
        if (cmd === 'docker') {
          return { stdout: 'Docker version 27.0.0\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: 'not found', exitCode: 1 };
      },
    });
    expect(both.preferred).toBe('podman');
    expect(both.wslAvailable).toBe(true);
    expect(both.podmanViaWsl).toBe(true);
    expect(both.dockerAvailable).toBe(true);

    // Only Docker available -> falls back to Docker
    const dockerOnly = await detectContainerRuntime({
      platform: 'win32',
      exec: async (cmd, args) => {
        if (cmd === 'wsl.exe' && args.includes('--status')) {
          return { stdout: 'Default Version: 2\n', stderr: '', exitCode: 0 };
        }
        if (cmd === 'docker') {
          return { stdout: 'Docker version 27.0.0\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: 'not found', exitCode: 1 };
      },
    });
    expect(dockerOnly.preferred).toBe('docker');
    expect(dockerOnly.podmanAvailable).toBe(false);
    expect(dockerOnly.dockerAvailable).toBe(true);

    // Neither available -> returns none cleanly
    const none = await detectContainerRuntime({
      platform: 'win32',
      exec: async () => ({ stdout: '', stderr: 'missing', exitCode: 1 }),
    });
    expect(none.preferred).toBe('none');
    expect(none.wslAvailable).toBe(false);
  });
});
