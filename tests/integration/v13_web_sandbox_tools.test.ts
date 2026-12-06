import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SUPERPOWER_IDS,
  type IContainerRuntime,
  type IModelProvider,
  type ProtocolEvent,
  type ProviderId,
} from '@sanctum/contracts';
import {
  createSandboxAndBrowserTools,
  createWebReadTools,
  createWebSearchTool,
  FirecrawlLocalClient,
  SearxngClient,
} from '@sanctum/core/capabilities';
import { MockContainerRuntime, PodmanWslRuntime } from '@sanctum/core/computer';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { LoopbackValidationError, MockModelProvider } from '@sanctum/core/providers';
import {
  AuditLog,
  BlindSecretInjector,
  SecretScrubber,
  SecretsVault,
  TestDpapiCipher,
} from '@sanctum/core/security';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { DaemonServer, type DaemonServerAddress } from '@sanctum/daemon';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sanctum-t17-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function requestOverPipe(
  pipePath: string,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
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

async function requestOverHttp(
  addr: DaemonServerAddress,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${addr.httpUrl}${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${addr.bearerToken}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

async function startStubServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyText: string,
  ) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      void Promise.resolve(handler(req, res, bodyText)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  cleanups.push(close);
  return { url: `http://127.0.0.1:${addr.port}`, close };
}

interface T17Env {
  tmpDir: string;
  db: ReturnType<typeof openDatabase>;
  repos: StorageRepositories;
  mockProvider: MockModelProvider;
  mockContainer?: MockContainerRuntime;
  secretsVault: SecretsVault;
  secretScrubber: SecretScrubber;
  harness: AgentHarness;
  daemon: DaemonServer;
  addr: DaemonServerAddress;
  searxngClient: SearxngClient;
  firecrawlClient: FirecrawlLocalClient;
}

async function createT17Env(options?: {
  containerRuntime?: IContainerRuntime;
  searxngUrl?: string;
  firecrawlUrl?: string;
  customDnsResolver?: (hostname: string) => Promise<string[]>;
  secretValues?: string[];
  extraTools?: HarnessTool[];
  runTimeoutMs?: number;
  toolTimeoutMs?: number;
}): Promise<T17Env> {
  const tmpDir = makeTempDir('env');
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const repos = new StorageRepositories(db);
  const auditLog = new AuditLog({
    auditPath: path.join(tmpDir, 'audit.jsonl'),
    headPath: path.join(tmpDir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });

  const secretsVault = new SecretsVault({ db, cipher: new TestDpapiCipher() });
  const secretScrubber = new SecretScrubber({
    getSecrets: () => [
      ...secretsVault.getActiveSecretValues(),
      ...(options?.secretValues ?? []),
    ],
  });

  const blindSecretInjector = new BlindSecretInjector({
    vault: secretsVault,
    scrubber: secretScrubber,
    auditLog,
  });

  let harnessRef: AgentHarness | null = null;

  const customResolver =
    options?.customDnsResolver ??
    (async (hostname: string) => {
      if (hostname === 'rebind.example.com') return ['127.0.0.1'];
      if (hostname === 'rebind-rfc1918.example.com') return ['10.0.0.42'];
      if (hostname === 'rebind-meta.example.com') return ['169.254.169.254'];
      return ['93.184.216.34'];
    });

  const browserPolicy = { customResolver };

  if (options?.searxngUrl) {
    repos.settings.set('searxng_url', options.searxngUrl);
  }
  if (options?.firecrawlUrl) {
    repos.settings.set('firecrawl_local_url', options.firecrawlUrl);
  }

  const searxngClient = new SearxngClient({
    baseUrl: () => repos.settings.getString('searxng_url', 'http://127.0.0.1:59881'),
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
    healthTimeoutMs: 250,
  });

  const firecrawlClient = new FirecrawlLocalClient({
    baseUrl: () => repos.settings.getString('firecrawl_local_url', 'http://127.0.0.1:59882'),
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
    browserPolicy,
    healthTimeoutMs: 250,
  });

  const sandboxAndBrowserTools = createSandboxAndBrowserTools({
    getContainerRuntime: () => options?.containerRuntime,
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
    browserPolicy,
    blindSecretInjector,
  });
  const webSearchTool = createWebSearchTool(searxngClient);
  const webReadTools = createWebReadTools(firecrawlClient);

  const mockProvider = new MockModelProvider();
  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);

  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: options?.containerRuntime,
    secretScrubber,
    tools: [
      ...sandboxAndBrowserTools,
      webSearchTool,
      ...webReadTools,
      ...(options?.extraTools ?? []),
    ],
    runTimeoutMs: options?.runTimeoutMs,
    toolTimeoutMs: options?.toolTimeoutMs,
    superpowerAvailabilityProvider: async () => {
      const [searxHealth, firecrawlHealth] = await Promise.all([
        searxngClient.probeHealth(),
        firecrawlClient.probeHealth(),
      ]);
      const hasContainer = Boolean(options?.containerRuntime);
      return {
        run_commands: {
          available: hasContainer,
          ...(hasContainer
            ? {}
            : { unavailableReason: 'Install Podman or start Docker Desktop in WSL2 to unlock.' }),
        },
        browser_control: {
          available: hasContainer,
          ...(hasContainer
            ? {}
            : { unavailableReason: 'Install Podman or start Docker Desktop in WSL2 to unlock.' }),
        },
        web_search: {
          available: searxHealth.available,
          ...(searxHealth.available ? {} : { unavailableReason: searxHealth.reason }),
        },
        web_read: {
          available: firecrawlHealth.available,
          ...(firecrawlHealth.available ? {} : { unavailableReason: firecrawlHealth.reason }),
        },
      };
    },
  });
  harnessRef = harness;

  const daemon = new DaemonServer({
    harness,
    containerRuntime: options?.containerRuntime,
    secretsVault,
    dataDir: tmpDir,
  });
  const addr = await daemon.start();

  cleanups.push(async () => {
    await daemon.stop();
    secretsVault.destroy();
    db.close();
  });

  return {
    tmpDir,
    db,
    repos,
    mockProvider,
    mockContainer:
      options?.containerRuntime instanceof MockContainerRuntime
        ? options.containerRuntime
        : undefined,
    secretsVault,
    secretScrubber,
    harness,
    daemon,
    addr,
    searxngClient,
    firecrawlClient,
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('T-17: Sandbox Exec, Browser Control, Local SearXNG & Firecrawl Local', () => {
  it('1. sandbox_run executes strictly inside ContainerRuntime (zero host fs), handles timeouts/abort, taints runs, and scrubs secrets', async () => {
    const canary = 'SANCTUM_CANARY_EXEC_9988';
    const mockContainer = new MockContainerRuntime({
      execHandlers: [
        {
          pattern: 'echo hi',
          handler: {
            exitCode: 0,
            stdout: `hello from /home/bot leak=${canary}\n`,
            stderr: '',
            timedOut: false,
          },
        },
        {
          pattern: 'sleep 99',
          handler: {
            ok: false,
            exitCode: null,
            stdout: 'partial',
            stderr: 'killed on timeout',
            timedOut: true,
          },
        },
      ],
    });

    const env = await createT17Env({
      containerRuntime: mockContainer,
      secretValues: [canary],
    });

    const bot = env.harness.createBot({
      name: 'ExecBot',
      job: 'Sandbox runner',
      instructions: 'Run commands safely.',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'full_access',
    });
    const thread = env.harness.createThread({ title: 'Exec', primaryBotId: bot.id });

    // Enable run_commands as 'allow' over Named Pipe
    const enableRes = await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/superpowers/run_commands`,
      { mode: 'allow' },
    );
    expect(enableRes.status).toBe(200);

    // Step 1: untainted run_commands executes in MockContainerRuntime
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [{ id: 'exec_1', name: 'sandbox_run', arguments: { command: 'echo hi' } }],
        content: '',
      },
      { content: 'Command finished.' },
    ]);

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Run echo hi');
    const run1 = await runHandle.done;

    expect(run1.status).toBe('completed');
    expect(run1.tainted).toBe(true);
    expect(mockContainer.recordedExecs).toHaveLength(1);
    expect(mockContainer.recordedExecs[0]?.command).toBe('echo hi');

    // Secret canary must be scrubbed from tool invocation preview and messages
    const invs = env.harness.listToolInvocations(thread.id);
    expect(invs).toHaveLength(1);
    expect(invs[0]?.status).toBe('completed');
    expect(invs[0]?.detailJson ?? '').not.toContain(canary);
    expect(invs[0]?.detailJson ?? '').toContain('[REDACTED_SECRET]');

    // Verify prompt sent to LLM had <untrusted_file_content> wrapping & scrubbed canary
    const secondReq = env.mockProvider.recordedRequests[1];
    const toolMsg = secondReq?.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('<untrusted_file_content');
    expect(toolMsg?.content).not.toContain(canary);
    expect(toolMsg?.content).toContain('[REDACTED_SECRET]');

    // Step 2: timeout result propagates timedOut=true cleanly
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'exec_2',
            name: 'sandbox_run',
            arguments: { command: 'sleep 99', timeoutMs: 250 },
          },
        ],
        content: '',
      },
      { content: 'Timed out.' },
    ]);

    const { runHandle: h2 } = await env.harness.sendUserMessage(thread.id, 'Run slow command');
    const run2 = await h2.done;
    expect(run2.status).toBe('completed');
    const reqAfterTimeout = env.mockProvider.recordedRequests[3];
    const timeoutToolMsg = reqAfterTimeout?.messages.find(
      (m) => m.role === 'tool' && m.toolCallId === 'exec_2',
    );
    expect(timeoutToolMsg?.content).toContain('"timedOut":true');

    // Step 3: when container is paused for human takeover, execCommand refuses
    await mockContainer.pauseForHuman(bot.id);
    const pausedExec = await mockContainer.execCommand(bot.id, 'whoami');
    expect(pausedExec.ok).toBe(false);
    expect(pausedExec.error).toContain('paused for human takeover');
    await mockContainer.resumeFromHuman(bot.id);
  });

  it('2. WslContainerRuntimeBase execCommand posts to /exec bridge, enforces zero host mounts, and validates bounds', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const bridgeStub = await startStubServer((req, res, bodyText) => {
      if (req.url === '/exec' && req.method === 'POST') {
        const parsed = JSON.parse(bodyText) as Record<string, unknown>;
        receivedBodies.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            exitCode: 0,
            stdout: 'bot\n',
            stderr: '',
            timedOut: false,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const bridgePort = Number(new URL(bridgeStub.url).port);
    let allocated = 0;
    const runtime = new PodmanWslRuntime({
      proxyUrl: 'http://127.0.0.1:18080',
      readinessTimeoutMs: 0,
      allocatePort: async () => (allocated++ === 0 ? 16080 : bridgePort),
      exec: async () => ({ stdout: 'ctr-wsl-1\n', stderr: '', exitCode: 0 }),
    });

    const runArgs = runtime.buildRunArgs('bot_wsl', 16080, bridgePort);
    // Must contain only the /home/bot named volume and zero host filesystem bind mounts
    const volumeArgs = runArgs.filter((_, idx) => idx > 0 && runArgs[idx - 1] === '-v');
    expect(volumeArgs).toEqual(['sanctum-bot-bot_wsl:/home/bot']);
    expect(runArgs).toContain('--cap-drop=ALL');
    expect(runArgs).toContain('--read-only');

    // Before start -> refused
    const beforeStart = await runtime.execCommand('bot_wsl', 'id');
    expect(beforeStart.ok).toBe(false);
    expect(beforeStart.error).toContain('not running');

    await runtime.ensureRunning('bot_wsl');

    // Oversized command (> 8192) -> refused without calling bridge
    const tooLong = await runtime.execCommand('bot_wsl', 'a'.repeat(8193));
    expect(tooLong.ok).toBe(false);
    expect(tooLong.error).toContain('8192');
    expect(receivedBodies).toHaveLength(0);

    // Valid command -> hits bridge /exec with clamped timeout
    const okRes = await runtime.execCommand('bot_wsl', 'whoami', 120_000);
    expect(okRes.ok).toBe(true);
    expect(okRes.stdout).toBe('bot\n');
    expect(receivedBodies).toHaveLength(1);
    expect(receivedBodies[0]).toEqual({ command: 'whoami', timeoutMs: 60_000 });

    // Paused for human -> refused
    await runtime.pauseForHuman('bot_wsl');
    const pausedRes = await runtime.execCommand('bot_wsl', 'whoami');
    expect(pausedRes.ok).toBe(false);
    expect(pausedRes.error).toContain('paused for human takeover');

    runtime.dispose();
  });

  it('3. browser_* tools enforce SSRF + Offline Mode, pause on loginGateDetected & resume on handback, enforce fill_secret origin pinning, and emit citations', async () => {
    const canaryPass = 'SuperSecretBrowserPass!42';
    const mockContainer = new MockContainerRuntime({
      pages: [
        {
          url: 'https://shop.example.com/login',
          title: 'Shop Sign In',
          dom: '<html><head><script>alert(1)</script></head><body><h1>Please Sign In</h1><form><input type="password" id="pw" /></form></body></html>',
          loginGate: true,
          loginGateReason: 'Sign-in password field detected on page.',
        },
        {
          url: 'https://news.example.com/article',
          title: 'Daily Tech Brief',
          dom: '<html><head><style>.x{}</style><script>const secret="noise";</script></head><body><main><h2>Headline One</h2><p>Clean article content.</p></main></body></html>',
        },
      ],
    });

    const env = await createT17Env({
      containerRuntime: mockContainer,
      secretValues: [canaryPass],
    });

    const bot = env.harness.createBot({
      name: 'BrowserBot',
      job: 'Web navigator',
      instructions: 'Browse safely.',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'full_access',
    });
    const thread = env.harness.createThread({ title: 'Browse', primaryBotId: bot.id });

    await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/superpowers/browser_control`,
      { mode: 'allow' },
    );

    // 3a. SSRF block on browser_open (127.0.0.1 & 169.254.169.254) without touching container
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'b_ssrf_1',
            name: 'browser_open',
            arguments: { url: 'http://169.254.169.254/latest/meta-data/' },
          },
        ],
        content: '',
      },
      { content: 'Blocked metadata URL.' },
    ]);
    const { runHandle: ssrfHandle } = await env.harness.sendUserMessage(
      thread.id,
      'Open metadata IP',
    );
    await ssrfHandle.done;
    expect(mockContainer.recordedActions).toHaveLength(0);

    // 3b. Offline Mode blocks browser_open
    await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/offline', { enabled: true });
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'b_off_1',
            name: 'browser_open',
            arguments: { url: 'https://news.example.com/article' },
          },
        ],
        content: '',
      },
      { content: 'Offline mode active.' },
    ]);
    const { runHandle: offHandle } = await env.harness.sendUserMessage(
      thread.id,
      'Open article while offline',
    );
    await offHandle.done;
    expect(mockContainer.recordedActions).toHaveLength(0);
    await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/offline', { enabled: false });

    // 3c. browser_open -> loginGateDetected triggers pauseForHuman & takeover_requested -> handback resumes with fresh DOM + citations
    const events: ProtocolEvent[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => {
      events.push(ev);
    });

    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'b_login_1',
            name: 'browser_open',
            arguments: { url: 'https://shop.example.com/login' },
          },
        ],
        content: '',
      },
      {
        toolCalls: [{ id: 'b_snap_1', name: 'browser_snapshot', arguments: {} }],
        content: '',
      },
      { content: 'Logged in after takeover.' },
    ]);

    const takeoverSeen = new Promise<void>((resolve) => {
      const check = env.harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'takeover_requested') {
          check();
          resolve();
        }
      });
    });

    const { runHandle: loginHandle } = await env.harness.sendUserMessage(
      thread.id,
      'Open shop login',
    );
    await takeoverSeen;

    expect(mockContainer.getSession(bot.id)?.status).toBe('paused_for_human');
    expect(env.harness.getBot(bot.id)?.status).toBe('needs_you');

    // Update mock DOM as if human signed in, then hand back over Named Pipe
    mockContainer.setPage({
      url: 'https://shop.example.com/dashboard',
      title: 'Shop Dashboard',
      dom: '<html><head><script>console.log("hidden")</script></head><body><h1>Welcome back</h1></body></html>',
      loginGate: false,
    });
    // Simulate human navigating to dashboard during takeover
    await mockContainer.resumeFromHuman(bot.id);
    await mockContainer.execBrowserAction(bot.id, {
      type: 'navigate',
      url: 'https://shop.example.com/dashboard',
    });
    await mockContainer.pauseForHuman(bot.id);

    const handbackRes = await requestOverPipe(
      env.addr.pipePath,
      'POST',
      `/v1/bots/${bot.id}/computer/handback`,
    );
    expect(handbackRes.status).toBe(200);

    const loginRun = await loginHandle.done;
    unsub();

    expect(loginRun.status).toBe('completed');
    expect(loginRun.tainted).toBe(true);
    expect(events.some((e) => e.type === 'takeover_requested')).toBe(true);
    expect(events.some((e) => e.type === 'takeover_resumed')).toBe(true);

    // Check trimmed DOM (no <script>) & citations on tool_call_finished
    const snapFinished = events.find(
      (e): e is Extract<ProtocolEvent, { type: 'tool_call_finished' }> =>
        e.type === 'tool_call_finished' && e.callId === 'b_snap_1',
    );
    expect(snapFinished?.ok).toBe(true);
    expect(snapFinished?.citationsJson).toBeTruthy();
    const snapCitations = JSON.parse(snapFinished!.citationsJson!) as Array<{
      url: string;
      title?: string;
    }>;
    expect(snapCitations[0]).toEqual({
      url: 'https://shop.example.com/dashboard',
      title: 'Shop Dashboard',
    });

    const snapToolMsg = env.mockProvider.recordedRequests
      .flatMap((r) => r.messages)
      .find((m) => m.role === 'tool' && m.toolCallId === 'b_snap_1');
    expect(snapToolMsg?.content).toContain('<untrusted_web_content');
    expect(snapToolMsg?.content).toContain('Welcome back');
    expect(snapToolMsg?.content).not.toContain('console.log');

    // 3d. fill_secret enforces exact origin pinning & never leaks secret
    const shopSecret = env.secretsVault.createSecret({
      label: 'Shop Login',
      kind: 'login',
      originDomain: 'https://shop.example.com',
      username: 'alice',
      value: canaryPass,
    });
    const otherSecret = env.secretsVault.createSecret({
      label: 'Bank Login',
      kind: 'login',
      originDomain: 'https://bank.example.com',
      username: 'alice',
      value: 'BankSecret999',
    });
    env.secretsVault.grantToBot(bot.id, shopSecret.id);
    env.secretsVault.grantToBot(bot.id, otherSecret.id);

    // Wrong origin -> fill_secret fails (requires approval first since riskClass = 'signin')
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'fill_wrong_1',
            name: 'fill_secret',
            arguments: { secretId: otherSecret.id, selector: '#pw' },
          },
        ],
        content: '',
      },
      { content: 'Origin mismatch.' },
    ]);

    const approvalWaiter1 = new Promise<string>((resolve) => {
      const off = env.harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          off();
          resolve(ev.approval.id);
        }
      });
    });
    const { runHandle: wrongFillHandle } = await env.harness.sendUserMessage(
      thread.id,
      'Fill bank secret on shop',
    );
    const appId1 = await approvalWaiter1;
    await requestOverPipe(env.addr.pipePath, 'POST', `/v1/approvals/${appId1}/resolve`, {
      decision: 'approved',
    });
    await wrongFillHandle.done;
    const wrongFillMsg = env.mockProvider.recordedRequests
      .flatMap((r) => r.messages)
      .find((m) => m.role === 'tool' && m.toolCallId === 'fill_wrong_1');
    expect(wrongFillMsg?.content).toContain('Tool error:');

    // Exact origin -> fill_secret succeeds blindly
    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'fill_ok_1',
            name: 'fill_secret',
            arguments: { secretId: shopSecret.id, selector: '#pw' },
          },
        ],
        content: '',
      },
      { content: 'Filled shop credential.' },
    ]);
    const approvalWaiter2 = new Promise<string>((resolve) => {
      const off = env.harness.addThreadEventListener(thread.id, (ev) => {
        if (ev.type === 'approval_requested') {
          off();
          resolve(ev.approval.id);
        }
      });
    });
    const { runHandle: okFillHandle } = await env.harness.sendUserMessage(
      thread.id,
      'Fill shop secret',
    );
    const appId2 = await approvalWaiter2;
    await requestOverPipe(env.addr.pipePath, 'POST', `/v1/approvals/${appId2}/resolve`, {
      decision: 'approved',
    });
    await okFillHandle.done;
    expect(mockContainer.getInputValue(bot.id, '#pw')).toBe('[MASKED_SECRET]');
    const allPromptsText = JSON.stringify(env.mockProvider.recordedRequests);
    expect(allPromptsText).not.toContain(canaryPass);
    expect(allPromptsText).not.toContain('BankSecret999');
  });

  it('4. SearxngClient & web_search reject non-loopback URLs, fail closed on Offline Mode, taint runs, and persist citations', async () => {
    for (const badUrl of [
      'https://searx.example.com',
      'http://192.168.1.50:8080',
      'http://127.1:8080',
      'http://user:pass@127.0.0.1:8080',
    ]) {
      expect(() => new SearxngClient({ baseUrl: badUrl, isOfflineMode: () => false })).toThrow(
        LoopbackValidationError,
      );
    }

    const stubQueries: string[] = [];
    const searxStub = await startStubServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('OK');
        return;
      }
      if (reqUrl.pathname === '/search') {
        stubQueries.push(reqUrl.searchParams.get('q') ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [
              {
                title: 'Unsafe Script Result',
                url: 'javascript:alert(1)',
                content: 'Should be filtered out',
              },
              ...Array.from({ length: 10 }, (_, idx) => ({
                title: `Result ${idx + 1}`,
                url: `https://docs.example.com/page-${idx + 1}`,
                content: `Snippet ${idx + 1} with details`,
                engine: 'duckduckgo',
              })),
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const env = await createT17Env({ searxngUrl: searxStub.url });
    const bot = env.harness.createBot({
      name: 'SearchBot',
      job: 'Researcher',
      instructions: 'Search web.',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'auto_read_only',
    });
    const thread = env.harness.createThread({ title: 'Search', primaryBotId: bot.id });

    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/web_search`, {
      mode: 'allow',
    });

    // Offline Mode blocks SearxngClient directly
    await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/offline', { enabled: true });
    await expect(env.searxngClient.search('test query')).rejects.toThrow(/Offline Mode/i);
    expect(stubQueries).toHaveLength(0);
    await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/offline', { enabled: false });

    const events: ProtocolEvent[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => events.push(ev));

    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'ws_1',
            name: 'web_search',
            arguments: { query: 'local llm quantization' },
          },
        ],
        content: '',
      },
      { content: 'Here are the search findings.' },
    ]);

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Search quantization');
    const run = await runHandle.done;
    unsub();

    expect(run.status).toBe('completed');
    expect(run.tainted).toBe(true);
    expect(stubQueries).toEqual(['local llm quantization']);

    const finished = events.find(
      (e): e is Extract<ProtocolEvent, { type: 'tool_call_finished' }> =>
        e.type === 'tool_call_finished' && e.callId === 'ws_1',
    );
    expect(finished?.ok).toBe(true);
    expect(finished?.citationsJson).toBeTruthy();

    // Top <= 8 safe http(s) results; javascript: result excluded
    const citations = JSON.parse(finished!.citationsJson!) as Array<{
      title?: string;
      url: string;
      snippet?: string;
    }>;
    expect(citations).toHaveLength(8);
    expect(citations.every((c) => c.url.startsWith('https://docs.example.com/'))).toBe(true);

    // Persisted in SQLite tool_invocations
    const invRes = await requestOverHttp(
      env.addr,
      'GET',
      `/v1/threads/${thread.id}/tool-invocations`,
    );
    const invs = invRes.json.invocations as Array<{ callId: string; citationsJson: string | null }>;
    const inv = invs.find((i) => i.callId === 'ws_1');
    expect(inv?.citationsJson).toBe(finished?.citationsJson);

    // Prompt wrapped in <untrusted_web_content>
    const toolMsg = env.mockProvider.recordedRequests[1]?.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('<untrusted_web_content');
  });

  it('5. FirecrawlLocalClient & web_read/web_crawl enforce loopback, FIRECRAWL_CLOUD=off, Offline Mode, pre-flight SSRF/DNS-rebinding, robots.txt, crawl caps & citations', async () => {
    // Reject non-loopback Firecrawl URL and FIRECRAWL_CLOUD != off
    expect(
      () =>
        new FirecrawlLocalClient({
          baseUrl: 'https://api.firecrawl.dev',
          isOfflineMode: () => false,
        }),
    ).toThrow(LoopbackValidationError);

    expect(
      () =>
        new FirecrawlLocalClient({
          baseUrl: 'http://127.0.0.1:3002',
          isOfflineMode: () => false,
          cloudModeEnv: 'on',
        }),
    ).toThrow(/FIRECRAWL_CLOUD/i);

    const crawlPayloads: Array<Record<string, unknown>> = [];
    const scrapePayloads: Array<Record<string, unknown>> = [];
    let redirectPoison = false;

    const firecrawlStub = await startStubServer((req, res, bodyText) => {
      if (req.url === '/v2/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/v2/scrape' && req.method === 'POST') {
        expect(req.headers['x-firecrawl-cloud']).toBe('off');
        const body = JSON.parse(bodyText) as Record<string, unknown>;
        scrapePayloads.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            data: {
              markdown: '# Example Article\n\nBody text from local Firecrawl.',
              metadata: {
                title: 'Example Article',
                sourceURL: redirectPoison
                  ? 'http://169.254.169.254/latest/meta-data/'
                  : String(body.url),
              },
            },
          }),
        );
        return;
      }
      if (req.url === '/v2/crawl' && req.method === 'POST') {
        expect(req.headers['x-firecrawl-cloud']).toBe('off');
        const body = JSON.parse(bodyText) as Record<string, unknown>;
        crawlPayloads.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            data: [
              {
                markdown: '# Page 1',
                metadata: { title: 'Page 1', sourceURL: 'https://docs.example.com/1' },
              },
              {
                markdown: '# Page 2',
                metadata: { title: 'Page 2', sourceURL: 'https://docs.example.com/2' },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const env = await createT17Env({ firecrawlUrl: firecrawlStub.url });
    const bot = env.harness.createBot({
      name: 'ReaderBot',
      job: 'Web reader',
      instructions: 'Read public pages.',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'auto_read_only',
    });
    const thread = env.harness.createThread({ title: 'Read', primaryBotId: bot.id });

    await requestOverPipe(env.addr.pipePath, 'PUT', `/v1/bots/${bot.id}/superpowers/web_read`, {
      mode: 'allow',
    });

    // 5a. Pre-flight SSRF & DNS rebinding checks NEVER reach Firecrawl stub
    const blockedTargets = [
      'http://127.0.0.1:8080/admin',
      'http://localhost:3002/v2/scrape',
      'http://10.0.0.1/internal',
      'http://172.16.0.5/internal',
      'http://192.168.1.1/router',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/',
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      'https://rebind.example.com/secret',
      'https://rebind-rfc1918.example.com/secret',
      'https://rebind-meta.example.com/secret',
      'https://example.com:11434/api/tags',
    ];
    for (const target of blockedTargets) {
      await expect(env.firecrawlClient.scrape(target)).rejects.toThrow(/Blocked/i);
    }
    expect(scrapePayloads).toHaveLength(0);

    // 5b. Offline Mode blocks FirecrawlLocalClient before any request
    await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/offline', { enabled: true });
    await expect(env.firecrawlClient.scrape('https://docs.example.com/1')).rejects.toThrow(
      /Offline Mode/i,
    );
    expect(scrapePayloads).toHaveLength(0);
    await requestOverPipe(env.addr.pipePath, 'PUT', '/v1/settings/offline', { enabled: false });

    // 5c. Post-response redirect SSRF protection blocks metadata sourceURL
    redirectPoison = true;
    await expect(env.firecrawlClient.scrape('https://docs.example.com/redirect')).rejects.toThrow(
      /SSRF/i,
    );
    redirectPoison = false;

    // 5d. ignoreRobotsTxt: true is explicitly rejected
    await expect(
      env.firecrawlClient.crawl('https://docs.example.com', { ignoreRobotsTxt: true }),
    ).rejects.toThrow(/ignoreRobotsTxt/i);

    // 5e. web_read & web_crawl through AgentHarness clamp limits, set robots.txt=false, taint run, and emit citations
    const events: ProtocolEvent[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => events.push(ev));

    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'wr_1',
            name: 'web_read',
            arguments: { url: 'https://docs.example.com/guide' },
          },
        ],
        content: '',
      },
      {
        toolCalls: [
          {
            id: 'wc_1',
            name: 'web_crawl',
            arguments: { url: 'https://docs.example.com', limit: 99, maxDepth: 15 },
          },
        ],
        content: '',
      },
      { content: 'Read and crawled docs.' },
    ]);

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Read and crawl docs');
    const run = await runHandle.done;
    unsub();

    expect(run.status).toBe('completed');
    expect(run.tainted).toBe(true);

    // Verify crawl request clamped limit=20, maxDiscoveryDepth=3, ignoreRobotsTxt=false, allowPrivate=false
    expect(crawlPayloads).toHaveLength(1);
    expect(crawlPayloads[0]?.limit).toBe(20);
    expect(crawlPayloads[0]?.maxDiscoveryDepth).toBe(3);
    expect(crawlPayloads[0]?.ignoreRobotsTxt).toBe(false);
    expect(crawlPayloads[0]?.allowPrivate).toBe(false);

    const crawlFinished = events.find(
      (e): e is Extract<ProtocolEvent, { type: 'tool_call_finished' }> =>
        e.type === 'tool_call_finished' && e.callId === 'wc_1',
    );
    expect(crawlFinished?.ok).toBe(true);
    const crawlCitations = JSON.parse(crawlFinished!.citationsJson!) as Array<{
      url: string;
      title?: string;
    }>;
    expect(crawlCitations).toEqual([
      { url: 'https://docs.example.com/1', title: 'Page 1' },
      { url: 'https://docs.example.com/2', title: 'Page 2' },
    ]);
  });

  it('6. Availability probes report available: false cleanly when runtimes are down, available: true when up, and /v1/settings/web-tools enforces Named Pipe + loopback', async () => {
    // 6a. Unavailable case: no containerRuntime + closed loopback ports
    const envDown = await createT17Env({
      containerRuntime: undefined,
      searxngUrl: 'http://127.0.0.1:59891',
      firecrawlUrl: 'http://127.0.0.1:59892',
    });

    const botDown = envDown.harness.createBot({
      name: 'AvailDownBot',
      job: 'Check',
      instructions: 'Check',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
    });

    const resDown = await requestOverHttp(
      envDown.addr,
      'GET',
      `/v1/bots/${botDown.id}/superpowers`,
    );
    expect(resDown.status).toBe(200);
    const powersDown = resDown.json.superpowers as Array<{
      powerId: string;
      available: boolean;
      unavailableReason?: string;
    }>;
    expect(powersDown.map((p) => p.powerId)).toEqual([...SUPERPOWER_IDS]);

    for (const id of ['run_commands', 'browser_control', 'web_search', 'web_read']) {
      const p = powersDown.find((item) => item.powerId === id);
      expect(p?.available).toBe(false);
      expect(p?.unavailableReason).toBeTruthy();
    }

    // 6b. /v1/settings/web-tools gates PUT on Named Pipe & rejects non-loopback URLs
    const httpPut = await requestOverHttp(envDown.addr, 'PUT', '/v1/settings/web-tools', {
      searxngUrl: 'http://127.0.0.1:8080',
    });
    expect(httpPut.status).toBe(403);
    expect(httpPut.json.code).toBe('trusted_channel_required');

    const badPipePut = await requestOverPipe(envDown.addr.pipePath, 'PUT', '/v1/settings/web-tools', {
      firecrawlLocalUrl: 'https://api.firecrawl.dev',
    });
    expect(badPipePut.status).toBe(400);
    expect(badPipePut.json.code).toBe('non_loopback_provider_rejected');

    // 6c. Available case: MockContainerRuntime + live SearXNG & Firecrawl Local stubs
    const searxUp = await startStubServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200);
        res.end('OK');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const firecrawlUp = await startStubServer((req, res) => {
      if (req.url === '/v2/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const envUp = await createT17Env({
      containerRuntime: new MockContainerRuntime(),
      searxngUrl: searxUp.url,
      firecrawlUrl: firecrawlUp.url,
    });
    const botUp = envUp.harness.createBot({
      name: 'AvailUpBot',
      job: 'Check',
      instructions: 'Check',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
    });

    const resUp = await requestOverHttp(envUp.addr, 'GET', `/v1/bots/${botUp.id}/superpowers`);
    expect(resUp.status).toBe(200);
    const powersUp = resUp.json.superpowers as Array<{
      powerId: string;
      available: boolean;
    }>;
    for (const id of ['run_commands', 'browser_control', 'web_search', 'web_read']) {
      expect(powersUp.find((item) => item.powerId === id)?.available).toBe(true);
    }

    // Updating web-tools URLs over Named Pipe persists and reads back cleanly
    const goodPipePut = await requestOverPipe(envUp.addr.pipePath, 'PUT', '/v1/settings/web-tools', {
      searxngUrl: searxUp.url,
      firecrawlLocalUrl: firecrawlUp.url,
    });
    expect(goodPipePut.status).toBe(200);
    expect(goodPipePut.json.searxngUrl).toBe(searxUp.url);
    expect(goodPipePut.json.firecrawlLocalUrl).toBe(firecrawlUp.url);

    const getWebTools = await requestOverHttp(envUp.addr, 'GET', '/v1/settings/web-tools');
    expect(getWebTools.status).toBe(200);
    expect(getWebTools.json.searxngUrl).toBe(searxUp.url);
    expect(getWebTools.json.firecrawlLocalUrl).toBe(firecrawlUp.url);
  });

  it('7. sandbox_run rejects when runtime is missing, tainted run forces approval on sandbox_run, and browser_click/type/scroll + Firecrawl async job polling work', async () => {
    // 7a. Missing containerRuntime rejects sandbox_run cleanly
    const envNoRuntime = await createT17Env({ containerRuntime: undefined });
    const botNoRt = envNoRuntime.harness.createBot({
      name: 'NoRtBot',
      job: 'Test',
      instructions: 'Test',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'full_access',
    });
    const threadNoRt = envNoRuntime.harness.createThread({ title: 'NoRt', primaryBotId: botNoRt.id });
    await requestOverPipe(
      envNoRuntime.addr.pipePath,
      'PUT',
      `/v1/bots/${botNoRt.id}/superpowers/run_commands`,
      { mode: 'allow' },
    );
    envNoRuntime.mockProvider.enqueueTurns([
      {
        toolCalls: [{ id: 'no_rt_1', name: 'sandbox_run', arguments: { command: 'ls' } }],
        content: '',
      },
      { content: 'Runtime unavailable.' },
    ]);
    const { runHandle: noRtHandle } = await envNoRuntime.harness.sendUserMessage(
      threadNoRt.id,
      'Run ls',
    );
    const noRtRun = await noRtHandle.done;
    expect(noRtRun.status).toBe('completed');
    const noRtInvs = envNoRuntime.harness.listToolInvocations(threadNoRt.id);
    expect(noRtInvs[0]?.status).toBe('failed');

    // 7b. Async Firecrawl /v2/crawl polling + 16 KiB cap + browser_click/type/scroll + tainted sandbox_run approval
    let pollCount = 0;
    const firecrawlAsync = await startStubServer((req, res) => {
      if (req.url === '/v2/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/v2/crawl' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, id: 'job_42' }));
        return;
      }
      if (req.url === '/v2/crawl/job_42' && req.method === 'GET') {
        pollCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (pollCount < 2) {
          res.end(JSON.stringify({ status: 'scraping' }));
        } else {
          res.end(
            JSON.stringify({
              status: 'completed',
              data: [
                {
                  markdown: 'A'.repeat(24 * 1024),
                  metadata: { title: 'Big Page', sourceURL: 'https://docs.example.com/big' },
                },
              ],
            }),
          );
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const mockContainer = new MockContainerRuntime({
      pages: [
        {
          url: 'https://docs.example.com/form',
          title: 'Docs Form',
          dom: '<html><body><input id="q" /><button id="go">Go</button></body></html>',
        },
      ],
    });
    const env = await createT17Env({
      containerRuntime: mockContainer,
      firecrawlUrl: firecrawlAsync.url,
    });

    const crawlRes = await env.firecrawlClient.crawl('https://docs.example.com/big');
    expect(pollCount).toBe(2);
    expect(crawlRes.pages).toHaveLength(1);
    expect(Buffer.byteLength(crawlRes.pages[0]!.markdown, 'utf8')).toBeLessThanOrEqual(16 * 1024);

    const bot = env.harness.createBot({
      name: 'FlowBot',
      job: 'Flow',
      instructions: 'Browse then run.',
      providerId: 'mock',
      modelId: 'mock-tool-4b',
      autonomyLevel: 'full_access',
    });
    const thread = env.harness.createThread({ title: 'Flow', primaryBotId: bot.id });
    await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/superpowers/browser_control`,
      { mode: 'allow' },
    );
    await requestOverPipe(
      env.addr.pipePath,
      'PUT',
      `/v1/bots/${bot.id}/superpowers/run_commands`,
      { mode: 'allow' },
    );

    const events: ProtocolEvent[] = [];
    const unsub = env.harness.addThreadEventListener(thread.id, (ev) => events.push(ev));

    env.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'bc_open',
            name: 'browser_open',
            arguments: { url: 'https://docs.example.com/form' },
          },
        ],
        content: '',
      },
      {
        toolCalls: [
          { id: 'bc_type', name: 'browser_type', arguments: { selector: '#q', text: 'hello' } },
          { id: 'bc_click', name: 'browser_click', arguments: { selector: '#go' } },
          { id: 'bc_scroll', name: 'browser_scroll', arguments: { deltaY: 400 } },
        ],
        content: '',
      },
      {
        toolCalls: [{ id: 'bc_exec', name: 'sandbox_run', arguments: { command: 'echo ok' } }],
        content: '',
      },
      { content: 'All steps finished.' },
    ]);

    const approvalTools: string[] = [];
    const unsubApprovals = env.harness.addThreadEventListener(thread.id, (ev) => {
      if (ev.type === 'approval_requested') {
        approvalTools.push(ev.approval.toolName);
        void requestOverPipe(env.addr.pipePath, 'POST', `/v1/approvals/${ev.approval.id}/resolve`, {
          decision: 'approved',
        });
      }
    });

    const { runHandle } = await env.harness.sendUserMessage(thread.id, 'Browse and exec');
    const run = await runHandle.done;
    unsubApprovals();
    unsub();

    expect(run.status).toBe('completed');
    expect(run.tainted).toBe(true);
    expect(approvalTools).toEqual(['browser_type', 'browser_click', 'sandbox_run']);
    expect(mockContainer.getInputValue(bot.id, '#q')).toBe('hello');

    for (const cid of ['bc_open', 'bc_type', 'bc_click', 'bc_scroll']) {
      const ev = events.find(
        (e): e is Extract<ProtocolEvent, { type: 'tool_call_finished' }> =>
          e.type === 'tool_call_finished' && e.callId === cid,
      );
      expect(ev?.ok).toBe(true);
      expect(ev?.citationsJson).toContain('https://docs.example.com/form');
    }
  });
});
