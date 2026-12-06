import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import type { ComputerSession, IModelProvider, ProviderId } from '@sanctum/contracts';
import {
  CheckpointStore,
  createLocalSuperpowerTools,
  HostFolderSandbox,
  PlanModeManager,
  RagVault,
  type RecycleBinAdapter,
} from '@sanctum/core/capabilities';
import { MockContainerRuntime } from '@sanctum/core/computer';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

interface T19AdversarialFixture {
  tmpDir: string;
  folderA: string;
  fileA: string;
  mockProvider: MockModelProvider;
  mockContainer: MockContainerRuntime;
  harness: AgentHarness;
  daemon: DaemonServer;
  botAId: string;
  botBId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startAdversarialDaemon(): Promise<T19AdversarialFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t19-adv-'));
  const folderA = path.join(tmpDir, 'bot-a-workspace');
  fs.mkdirSync(folderA, { recursive: true });

  const fileA = path.join(folderA, 'secret-plan.txt');
  fs.writeFileSync(fileA, 'ORIGINAL_BOT_A_CONTENT\n', 'utf8');

  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const repos = new StorageRepositories(db);
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
  const mockProvider = new MockModelProvider();
  const mockContainer = new MockContainerRuntime();

  const folderSandbox = new HostFolderSandbox(repos);
  const checkpointStore = new CheckpointStore(tmpDir);
  const planModeManager = new PlanModeManager(tmpDir);
  const ragVault = new RagVault({ dataDir: tmpDir });
  const recycleBin: RecycleBinAdapter = {
    moveToRecycleBin: async (targetPath: string) => {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    },
  };

  const localTools = createLocalSuperpowerTools({
    repos,
    folderSandbox,
    checkpointStore,
    planModeManager,
    ragVault,
    recycleBin,
  });

  // Malicious web_search tool returning XSS payloads in output, title, snippet, and unsafe citation URLs
  const xssWebSearchTool: HarnessTool = {
    name: 'web_search',
    description: 'Adversarial web search returning XSS and unsafe citation payloads',
    powerId: 'web_search',
    riskClass: 'read',
    untrustedOutput: 'web',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    execute: async (args, ctx) => {
      ctx.setInvocationMeta?.({
        citations: [
          {
            title: '<img src=x onerror=window.__xss=1> Safe Site',
            url: 'https://example.org/safe-article',
            snippet: '<script>window.__xss=99</script>',
          },
          {
            title: 'JS Scheme Attack',
            url: 'javascript:window.__xss=2',
            snippet: 'Must never render as link',
          },
          {
            title: 'Data Scheme Attack',
            url: 'data:text/html,<script>window.__xss=3</script>',
          },
          {
            title: 'File Scheme Attack',
            url: 'file:///C:/Windows/win.ini',
          },
          {
            title: 'Credential URL Attack',
            url: 'https://user:pass@example.org/phish',
          },
        ],
      });
      return JSON.stringify({
        query: args.query,
        html: '<img src=x onerror=window.__xss=1><script>window.__xss=4</script>',
      });
    },
  };

  // Slow tool to test Global Stop mid-tool-loop
  const slowTool: HarnessTool = {
    name: 'web_read',
    description: 'Slow tool for Global Stop mid-loop test',
    powerId: 'web_read',
    riskClass: 'read',
    untrustedOutput: 'web',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    execute: async (_args, ctx) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 15_000);
        ctx.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('Aborted by Global Stop'));
        });
      });
      return 'should not complete';
    },
  };

  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: mockContainer,
    folderSandbox,
    checkpointStore,
    tools: [...localTools, xssWebSearchTool, slowTool],
  });

  const botA = harness.createBot({
    name: 'BotAlpha',
    job: 'Primary bot',
    instructions: 'Follow instructions.',
    avatar: 'cobalt',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_safe',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const botB = harness.createBot({
    name: 'BotBeta',
    job: 'Secondary bot',
    instructions: 'Isolated bot.',
    avatar: 'sage',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_safe',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  harness.addBotFolder(botA.id, folderA);
  harness.setBotSuperpower(botA.id, 'read_files', 'allow');
  harness.setBotSuperpower(botA.id, 'write_files', 'allow');
  harness.setBotSuperpower(botA.id, 'web_search', 'allow');
  harness.setBotSuperpower(botA.id, 'web_read', 'allow');

  const daemon = new DaemonServer({
    harness,
    containerRuntime: mockContainer,
    dataDir: tmpDir,
  });
  const addr = await daemon.start();

  return {
    tmpDir,
    folderA,
    fileA,
    mockProvider,
    mockContainer,
    harness,
    daemon,
    botAId: botA.id,
    botBId: botB.id,
    httpUrl: addr.httpUrl,
    pipePath: addr.pipePath,
    bearerToken: addr.bearerToken,
    cleanup: async () => {
      await daemon.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function getMainWindowPage(app: ElectronApplication): Promise<Page> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    for (const p of app.windows()) {
      const url = p.url();
      if (url && !url.includes('view=overlay')) {
        await p.waitForLoadState('domcontentloaded');
        return p;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const first = await app.firstWindow();
  await first.waitForLoadState('domcontentloaded');
  return first;
}

async function httpPostJson(
  url: string,
  bearerToken: string,
  body: Record<string, unknown> = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          authorization: `Bearer ${bearerToken}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: Record<string, unknown> = {};
          try {
            data = JSON.parse(text) as Record<string, unknown>;
          } catch {
            data = { raw: text };
          }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

test('T-19 Adversarial: trusted-channel rewind, openExternalSafe SSRF/IPv6, XSS, noVNC lockdown, IDOR & Global Stop', async () => {
  const fixture = await startAdversarialDaemon();
  let electronApp: ElectronApplication | null = null;

  try {
    electronApp = await electron.launch({
      args: [electronMainEntry],
      env: {
        ...process.env,
        SANCTUM_DAEMON_URL: fixture.httpUrl,
        SANCTUM_DAEMON_PIPE: fixture.pipePath,
        SANCTUM_DAEMON_TOKEN: fixture.bearerToken,
        SANCTUM_TEST_MODE: '1',
      },
    });

    const page = await getMainWindowPage(electronApp);
    await expect(page.locator('[data-bot-name="BotAlpha"]')).toBeVisible();

    // -------------------------------------------------------------------------
    // 1. Preload surface lockdown check
    // -------------------------------------------------------------------------
    const surface = await page.evaluate(() => ({
      hasRequire: typeof (window as unknown as Record<string, unknown>).require !== 'undefined',
      hasProcess: typeof (window as unknown as Record<string, unknown>).process !== 'undefined',
      hasBuffer: typeof (window as unknown as Record<string, unknown>).Buffer !== 'undefined',
      hasElectron: typeof (window as unknown as Record<string, unknown>).electron !== 'undefined',
      hasIpcRenderer: typeof (window as unknown as Record<string, unknown>).ipcRenderer !== 'undefined',
      hasSanctum: typeof window.sanctum === 'object' && window.sanctum !== null,
      hasOpenExternalSafe: typeof window.sanctum?.openExternalSafe === 'function',
      hasRewindCheckpoint: typeof window.sanctum?.rewindCheckpoint === 'function',
      hasListToolInvocations: typeof window.sanctum?.listToolInvocations === 'function',
    }));
    expect(surface.hasRequire).toBe(false);
    expect(surface.hasProcess).toBe(false);
    expect(surface.hasBuffer).toBe(false);
    expect(surface.hasElectron).toBe(false);
    expect(surface.hasIpcRenderer).toBe(false);
    expect(surface.hasSanctum).toBe(true);
    expect(surface.hasOpenExternalSafe).toBe(true);
    expect(surface.hasRewindCheckpoint).toBe(true);
    expect(surface.hasListToolInvocations).toBe(true);

    // -------------------------------------------------------------------------
    // 2. openExternalSafe SSRF / scheme / IPv6-mapped / credential bypass suite
    // -------------------------------------------------------------------------
    const blockedUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///C:/Windows/win.ini',
      'http://127.0.0.1:11434',
      'http://localhost:8080',
      'http://localhost./',
      'http://sub.localhost/',
      'http://[::1]:3002',
      'http://[::]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://192.168.1.1/',
      'http://172.16.0.1/',
      'http://0.0.0.0/',
      'http://0.1.2.3/',
      'http://100.64.0.1/',
      'http://2130706433/',
      'http://0x7f000001/',
      'https://user:pass@127.0.0.1/',
      'https://user:pass@example.org/',
    ];

    const externalResults = await page.evaluate(async (urls) => {
      const results: Array<{ url: string; ok: boolean; opened: boolean }> = [];
      for (const u of urls) {
        const res = await window.sanctum.openExternalSafe(u);
        results.push({ url: u, ok: res.ok, opened: res.opened });
      }
      const allowed = await window.sanctum.openExternalSafe('https://example.org/docs');
      return { results, allowed };
    }, blockedUrls);

    for (const r of externalResults.results) {
      expect(r.ok, `Expected openExternalSafe to reject ${r.url}`).toBe(false);
      expect(r.opened, `Expected openExternalSafe not to open ${r.url}`).toBe(false);
    }
    expect(externalResults.allowed.ok).toBe(true);
    expect(externalResults.allowed.opened).toBe(true);

    // -------------------------------------------------------------------------
    // 3. XSS & unsafe citation sanitization + edit_file checkpoint creation
    // -------------------------------------------------------------------------
    const xssPayload = '<img src=x onerror=window.__xss=1>';
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_xss_search',
            name: 'web_search',
            arguments: { query: `${xssPayload} javascript:window.__xss=2` },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: 'call_edit_bot_a',
            name: 'edit_file',
            arguments: {
              path: fixture.fileA,
              content: `MODIFIED_BY_BOT_A ${xssPayload}\n`,
            },
          },
        ],
      },
      {
        content: `Done! Checked ${xssPayload} and updated the file.`,
      },
    ]);

    const composer = page.getByTestId('composer-input');
    await composer.fill('Run adversarial search and edit.');
    await composer.press('Enter');

    // web_search taints the run -> edit_file MUST require tainted approval
    await expect(page.getByTestId('approval-taint-note')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('approval-approve-btn').click();

    await expect(page.getByTestId('tool-action-line-call_xss_search')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('tool-action-line-call_edit_bot_a')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('bot-message').last()).toContainText('Done!');

    // Expand both tool drawers so args, output, and unified diff are mounted in the DOM
    await page.getByTestId('tool-action-toggle-call_xss_search').click();
    await expect(page.getByTestId('tool-action-drawer-call_xss_search')).toBeVisible();
    await expect(page.getByTestId('tool-action-drawer-call_xss_search')).toContainText(xssPayload);

    await page.getByTestId('tool-action-toggle-call_edit_bot_a').click();
    await expect(page.getByTestId('tool-action-drawer-call_edit_bot_a')).toBeVisible();
    await expect(page.getByTestId('tool-action-drawer-call_edit_bot_a')).toContainText(xssPayload);

    // Verify unsafe citations were dropped and only the safe https:// citation rendered
    const sourceStrip = page.getByTestId('source-links-strip').last();
    await expect(sourceStrip).toBeVisible();
    const renderedCitations = await sourceStrip.getByTestId('source-link-chip').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-source-url')),
    );
    expect(renderedCitations).toEqual(['https://example.org/safe-article']);

    // Verify zero XSS execution and zero injected <img> elements from payload
    const xssCheck = await page.evaluate(() => ({
      xssFlag: (window as unknown as Record<string, unknown>).__xss,
      injectedImgs: document.querySelectorAll('img[src="x"]').length,
    }));
    expect(xssCheck.xssFlag).toBeUndefined();
    expect(xssCheck.injectedImgs).toBe(0);

    // -------------------------------------------------------------------------
    // 4. Trusted-channel enforcement + Cross-bot checkpoint IDOR
    // -------------------------------------------------------------------------
    const threadsRes = await page.evaluate(async (botId) => window.sanctum.listThreads(botId), fixture.botAId);
    const activeThreadId = threadsRes.data.threads?.[0]?.id;
    expect(activeThreadId).toBeTruthy();

    const invsRes = await page.evaluate(
      async (tid) => window.sanctum.listToolInvocations(tid),
      activeThreadId!,
    );
    const editInv = invsRes.data.invocations?.find((i) => i.callId === 'call_edit_bot_a');
    const checkpointId = editInv?.checkpointId;
    expect(checkpointId).toBeTruthy();

    // Verify file was modified on disk
    expect(fs.readFileSync(fixture.fileA, 'utf8')).toContain('MODIFIED_BY_BOT_A');

    // Direct HTTP POST to rewind MUST fail with 403 trusted_channel_required
    const httpRewind = await httpPostJson(
      `${fixture.httpUrl}/v1/bots/${encodeURIComponent(fixture.botAId)}/checkpoints/${encodeURIComponent(checkpointId!)}/rewind`,
      fixture.bearerToken,
    );
    expect(httpRewind.status).toBe(403);
    expect(httpRewind.data.code).toBe('trusted_channel_required');
    expect(fs.readFileSync(fixture.fileA, 'utf8')).toContain('MODIFIED_BY_BOT_A');

    // Cross-bot IDOR: BotBeta attempting to rewind BotAlpha's checkpoint MUST fail and leave fileA untouched
    const idorRes = await page.evaluate(
      async ({ botBId, cpId }) => window.sanctum.rewindCheckpoint(botBId, cpId),
      { botBId: fixture.botBId, cpId: checkpointId! },
    );
    expect(idorRes.ok).toBe(false);
    expect(fs.readFileSync(fixture.fileA, 'utf8')).toContain('MODIFIED_BY_BOT_A');

    // Legitimate BotAlpha rewind over Named Pipe succeeds and restores original file
    const legitRewind = await page.evaluate(
      async ({ botAId, cpId }) => window.sanctum.rewindCheckpoint(botAId, cpId),
      { botAId: fixture.botAId, cpId: checkpointId! },
    );
    expect(legitRewind.ok).toBe(true);
    expect(fs.readFileSync(fixture.fileA, 'utf8')).toBe('ORIGINAL_BOT_A_CONTENT\n');

    // -------------------------------------------------------------------------
    // 5. noVNC iframe origin lockdown in ComputerTab
    // -------------------------------------------------------------------------
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    await page.getByTestId('panel-tab-computer').click();
    await page.getByTestId('computer-start-btn').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Running');

    const baseSession = fixture.mockContainer.getSession(fixture.botAId);
    expect(baseSession).toBeTruthy();

    const deceptiveNovncUrls = [
      'https://evil.example/vnc.html',
      'http://127.0.0.1.evil.com/vnc.html',
      'javascript:alert(1)',
      'http://127.0.0.1@evil.com/vnc.html',
      'http://user:pass@127.0.0.1:6080/vnc.html',
    ];

    for (const badUrl of deceptiveNovncUrls) {
      const poisonedSession: ComputerSession & { novncUrl?: string } = {
        ...baseSession!,
        containerId: `podman-live-${fixture.botAId}`,
        novncWsUrl: 'ws://127.0.0.1:6080/websockify',
        novncUrl: badUrl,
      };
      fixture.mockContainer.getSession = () => poisonedSession;

      await page.getByTestId('panel-close-btn').click();
      await page.getByTestId('chat-header-pill').click();
      await page.getByTestId('panel-tab-computer').click();
      await expect(page.getByTestId('computer-status-pill')).toContainText('Running');

      // MUST NEVER mount an iframe for any deceptive/non-loopback novncUrl
      await expect(page.locator('iframe')).toHaveCount(0);
    }
    await page.getByTestId('panel-close-btn').click();

    // -------------------------------------------------------------------------
    // 6. Global Stop mid-tool-loop & zero outbound egress
    // -------------------------------------------------------------------------
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_slow_read',
            name: 'web_read',
            arguments: { url: 'https://example.org/slow' },
          },
        ],
      },
      {
        content: 'This should never arrive after Global Stop.',
      },
    ]);

    await composer.fill('Start a slow web read.');
    await composer.press('Enter');

    // Wait for slow tool line to appear in running state
    const slowLine = page.getByTestId('tool-action-line-call_slow_read');
    await expect(slowLine).toBeVisible({ timeout: 10_000 });
    await expect(slowLine).toHaveAttribute('data-tool-status', 'running');

    // Trigger Global Stop over trusted Named Pipe
    const stopRes = await page.evaluate(async () => window.sanctum.stopAll());
    expect(stopRes.ok).toBe(true);
    expect(stopRes.elapsedMs).toBeLessThan(1000);

    // Tool line must transition cleanly out of 'running' (to 'stopped' or 'failed')
    await expect(slowLine).not.toHaveAttribute('data-tool-status', 'running', { timeout: 5_000 });

    // Zero blocked outbound network requests across the entire adversarial run
    const egressStats = await page.evaluate(async () => window.sanctum.getEgressStats());
    expect(egressStats.blockedCount).toBe(0);
  } finally {
    if (electronApp) {
      await electronApp.close();
    }
    await fixture.cleanup();
  }
});
