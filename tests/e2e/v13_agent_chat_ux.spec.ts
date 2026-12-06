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
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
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

interface AgentChatUxFixture {
  tmpDir: string;
  allowedFolderPath: string;
  notesFilePath: string;
  oldFilePath: string;
  recycledPaths: string[];
  mockProvider: MockModelProvider;
  mockContainer: MockContainerRuntime;
  harness: AgentHarness;
  daemon: DaemonServer;
  novncServer: http.Server;
  novncPort: number;
  botId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startOfflineAgentUxDaemon(): Promise<AgentChatUxFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t19-e2e-'));
  const allowedFolderPath = path.join(tmpDir, 'workspace');
  fs.mkdirSync(allowedFolderPath, { recursive: true });

  const notesFilePath = path.join(allowedFolderPath, 'notes.md');
  fs.writeFileSync(notesFilePath, 'Line 1: Original notes\nLine 2: Keep local\n', 'utf8');

  const oldFilePath = path.join(allowedFolderPath, 'obsolete.txt');
  fs.writeFileSync(oldFilePath, 'Temporary file to recycle\n', 'utf8');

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
  const recycledPaths: string[] = [];
  const recycleBin: RecycleBinAdapter = {
    moveToRecycleBin: async (targetPath: string) => {
      recycledPaths.push(targetPath);
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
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

  // Offline mock web_search tool that returns both safe https:// and unsafe javascript: citations
  const mockWebSearchTool: HarnessTool = {
    name: 'web_search',
    description: 'Search local SearXNG index',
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
            title: 'Local LLM Guide',
            url: 'https://example.org/local-llms',
            snippet: 'Running quantized local models privately.',
          },
          {
            title: 'Unsafe Script Link',
            url: 'javascript:alert(1)',
            snippet: 'Must be rejected by SourceLinksStrip.',
          },
          {
            title: 'Offline Privacy Docs',
            url: 'https://docs.example.org/privacy',
            snippet: 'Zero cloud telemetry architecture.',
          },
        ],
      });
      return JSON.stringify({
        query: args.query,
        results: [{ title: 'Local LLM Guide', url: 'https://example.org/local-llms' }],
      });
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
    tools: [...localTools, mockWebSearchTool],
  });

  const bot = harness.createBot({
    name: 'Atlas',
    job: 'Local files & research assistant',
    instructions: 'Verify every step with tools.',
    avatar: 'cobalt:cat-playing',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_safe',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  // Grant folder and enable superpowers for T-19 scenarios
  harness.addBotFolder(bot.id, allowedFolderPath);
  harness.setBotSuperpower(bot.id, 'read_files', 'allow');
  harness.setBotSuperpower(bot.id, 'write_files', 'allow');
  harness.setBotSuperpower(bot.id, 'delete_files', 'ask');
  harness.setBotSuperpower(bot.id, 'web_search', 'allow');

  // Local loopback HTTP server simulating a live noVNC endpoint for ComputerTab iframe verification
  const novncServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><div id="novnc-ok">Local noVNC Live</div></body></html>');
  });
  await new Promise<void>((resolve) => {
    novncServer.listen(0, '127.0.0.1', () => resolve());
  });
  const novncAddr = novncServer.address();
  const novncPort = typeof novncAddr === 'object' && novncAddr ? novncAddr.port : 6080;

  const daemon = new DaemonServer({
    harness,
    containerRuntime: mockContainer,
    dataDir: tmpDir,
  });
  const addr = await daemon.start();

  return {
    tmpDir,
    allowedFolderPath,
    notesFilePath,
    oldFilePath,
    recycledPaths,
    mockProvider,
    mockContainer,
    harness,
    daemon,
    novncServer,
    novncPort,
    botId: bot.id,
    httpUrl: addr.httpUrl,
    pipePath: addr.pipePath,
    bearerToken: addr.bearerToken,
    cleanup: async () => {
      await new Promise<void>((resolve) => novncServer.close(() => resolve()));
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

test('T-19: In-Chat Tool Call Lines, Unified Diff + Undo Rewind, Web Citations, Tainted Approvals & Live Takeover', async () => {
  const fixture = await startOfflineAgentUxDaemon();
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
    await expect(page.locator('[data-bot-name="Atlas"]')).toBeVisible();

    // 1. Multi-step file read + file edit -> compact ToolActionLine rows + unified diff + 1-click Undo edit
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_read_notes',
            name: 'read_file',
            arguments: { path: fixture.notesFilePath },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: 'call_edit_notes',
            name: 'edit_file',
            arguments: {
              path: fixture.notesFilePath,
              content: 'Line 1: Updated notes\nLine 2: Keep local\nLine 3: Added by Atlas\n',
            },
          },
        ],
      },
      {
        content: 'I read and updated `notes.md` with your new line.',
      },
    ]);

    const composer = page.getByTestId('composer-input');
    await composer.fill('Update notes.md with a third line');
    await composer.press('Enter');

    // Reading a host file taints the run -> edit_file surfaces a tainted inline ApprovalCard
    await expect(page.getByTestId('approval-taint-note')).toBeVisible();
    await expect(page.getByTestId('approval-preview')).toContainText('notes.md');
    await page.getByTestId('approval-approve-btn').click();

    await expect(page.getByTestId('chat-stream')).toContainText(
      'I read and updated notes.md with your new line.',
    );

    const readRow = page.getByTestId('tool-action-line-call_read_notes');
    const editRow = page.getByTestId('tool-action-line-call_edit_notes');
    await expect(readRow).toBeVisible();
    await expect(editRow).toBeVisible();
    await expect(readRow.getByTestId('tool-action-status')).toHaveText('Done');
    await expect(editRow.getByTestId('tool-action-status')).toHaveText('Done');

    // Verify file on disk was actually updated
    expect(fs.readFileSync(fixture.notesFilePath, 'utf8')).toContain('Line 3: Added by Atlas');

    // Expand read_file row and inspect scrubbed args + output
    await page.getByTestId('tool-action-toggle-call_read_notes').click();
    const readDrawer = page.getByTestId('tool-action-drawer-call_read_notes');
    await expect(readDrawer).toBeVisible();
    await expect(readDrawer.getByTestId('tool-action-output')).toContainText('Original notes');

    // Reload page and confirm persisted ToolActionLine rows hydrate from GET /v1/threads/:id/tool-invocations
    await page.reload();
    await expect(page.locator('[data-bot-name="Atlas"]')).toBeVisible();
    await expect(page.getByTestId('tool-action-line-call_read_notes')).toBeVisible();
    await expect(page.getByTestId('tool-action-line-call_edit_notes')).toBeVisible();

    // Expand edit_file row after reload -> verify unified diff + click Undo edit to restore file on disk
    await page.getByTestId('tool-action-toggle-call_edit_notes').click();
    const editDrawer = page.getByTestId('tool-action-drawer-call_edit_notes');
    await expect(editDrawer.getByTestId('tool-action-diff')).toBeVisible();
    await expect(editDrawer.locator('.diff-line-add').first()).toBeVisible();

    const undoBtn = editDrawer.getByTestId('tool-undo-btn');
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await expect(editDrawer.getByTestId('tool-undone-receipt')).toHaveText('Undone');

    // Verify CheckpointStore rewind actually restored the original file contents on disk
    expect(fs.readFileSync(fixture.notesFilePath, 'utf8')).toBe(
      'Line 1: Original notes\nLine 2: Keep local\n',
    );

    // 2. Web search -> SourceLinksStrip citations (renders https:// chips, rejects javascript: URL)
    //    followed in the SAME run by Ask-gated delete_file -> tainted ApprovalCard -> Recycle Bin receipt
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_web_search_1',
            name: 'web_search',
            arguments: { query: 'local LLMs privacy' },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: 'call_delete_old_1',
            name: 'delete_file',
            arguments: { path: fixture.oldFilePath },
          },
        ],
      },
      {
        content: 'I checked local LLM privacy docs and moved `obsolete.txt` to the Recycle Bin.',
      },
    ]);

    await composer.fill('Search local LLMs and remove obsolete.txt');
    await composer.press('Enter');

    // Wait for inline ApprovalCard for delete_file (Ask-gated + tainted by web_search!)
    const approveBtn = page.getByTestId('approval-approve-btn');
    await expect(approveBtn).toBeVisible();
    await expect(page.getByTestId('approval-taint-note')).toBeVisible();
    await expect(page.getByTestId('approval-preview')).toContainText('Recycle Bin');

    // Approve via Trusted Channel Named Pipe
    await approveBtn.click();

    await expect(page.getByTestId('chat-stream')).toContainText(
      'moved obsolete.txt to the Recycle Bin.',
    );
    expect(fixture.recycledPaths).toContain(fixture.oldFilePath);

    // Verify SourceLinksStrip rendered the 2 safe https:// citations and rejected javascript:alert(1)
    const strip = page.getByTestId('source-links-strip');
    await expect(strip).toBeVisible();
    const chips = strip.getByTestId('source-link-chip');
    await expect(chips).toHaveCount(2);
    await expect(strip).toContainText('Local LLM Guide');
    await expect(strip).toContainText('Offline Privacy Docs');
    await expect(strip).not.toContainText('Unsafe Script Link');

    // Verify zero javascript: hrefs exist anywhere in DOM and openExternalSafe rejects unsafe/private URLs
    const urlSafetyCheck = await page.evaluate(async () => {
      const jsLinks = Array.from(document.querySelectorAll('a[href]')).filter((a) =>
        (a.getAttribute('href') ?? '').trim().toLowerCase().startsWith('javascript:'),
      ).length;
      const unsafeJs = await window.sanctum.openExternalSafe('javascript:alert(1)');
      const unsafeLocal = await window.sanctum.openExternalSafe('http://127.0.0.1:8080/secret');
      const safePublic = await window.sanctum.openExternalSafe('https://example.org/local-llms');
      return { jsLinks, unsafeJs, unsafeLocal, safePublic };
    });
    expect(urlSafetyCheck.jsLinks).toBe(0);
    expect(urlSafetyCheck.unsafeJs.ok).toBe(false);
    expect(urlSafetyCheck.unsafeLocal.ok).toBe(false);
    expect(urlSafetyCheck.safePublic.ok).toBe(true);

    // Expand delete_file row -> verify Recycle Bin receipt (and no fake Undo button)
    await page.getByTestId('tool-action-toggle-call_delete_old_1').click();
    const deleteDrawer = page.getByTestId('tool-action-drawer-call_delete_old_1');
    await expect(deleteDrawer.getByTestId('tool-recycle-receipt')).toContainText('Recycle Bin');
    await expect(deleteDrawer.getByTestId('tool-undo-btn')).toHaveCount(0);

    // 3. ComputerTab: Start -> Take Control -> Hand Back + localhost noVNC iframe check
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    await page.getByTestId('panel-tab-computer').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Asleep');

    await page.getByTestId('computer-start-btn').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Running');

    // Take control -> paused_for_human -> Hand back -> running
    await page.getByTestId('computer-takeover-btn').click();
    await expect(page.getByTestId('computer-takeover-banner')).toBeVisible();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Paused');

    await page.getByTestId('computer-handback-btn').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Running');

    // Simulate a live non-mock container session pointing to our local noVNC HTTP test server
    const liveSession = fixture.mockContainer.getSession(fixture.botId);
    expect(liveSession).toBeTruthy();
    if (liveSession) {
      const upgradedSession = {
        ...liveSession,
        containerId: `podman-live-${fixture.botId}`,
        novncWsUrl: `ws://127.0.0.1:${fixture.novncPort}/websockify`,
      };
      fixture.mockContainer.getSession = () => upgradedSession;
    }
    // Close and re-open right panel to trigger fresh getComputerStatus fetch
    await page.getByTestId('panel-close-btn').click();
    await page.getByTestId('chat-header-pill').click();
    await page.getByTestId('panel-tab-computer').click();
    const novncIframe = page.getByTestId('computer-novnc-iframe');
    await expect(novncIframe).toBeVisible();
    await expect(novncIframe).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
    await expect(novncIframe).toHaveAttribute(
      'src',
      `http://127.0.0.1:${fixture.novncPort}/vnc.html?autoconnect=true&resize=scale`,
    );

    // 4. Light & Dark design compliance + zero blocked outbound egress
    for (const targetTheme of ['light', 'dark'] as const) {
      const currentTheme = await page.evaluate(() =>
        document.documentElement.getAttribute('data-theme'),
      );
      if (currentTheme !== targetTheme) {
        await page.getByTestId('theme-toggle').click();
      }
      await expect(page.locator('html')).toHaveAttribute('data-theme', targetTheme);

      const styleAudit = await page.evaluate(() => {
        const toolRow = document.querySelector('.tool-action-row');
        const toolDrawer = document.querySelector('.tool-action-drawer');
        const chip = document.querySelector('.source-chip');
        return {
          rowShadow: toolRow ? getComputedStyle(toolRow).boxShadow : null,
          rowBackdrop: toolRow ? getComputedStyle(toolRow).backdropFilter : null,
          drawerBackdrop: toolDrawer ? getComputedStyle(toolDrawer).backdropFilter : null,
          chipShadow: chip ? getComputedStyle(chip).boxShadow : null,
        };
      });
      expect(styleAudit.rowShadow).toBe('none');
      expect(styleAudit.rowBackdrop).toBe('none');
      expect(styleAudit.drawerBackdrop).toBe('none');
      expect(styleAudit.chipShadow).toBe('none');
    }

    const egressStats = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(egressStats.blockedCount).toBe(0);
    expect(egressStats.blockedUrls).toEqual([]);
  } finally {
    if (electronApp) {
      await electronApp.close();
    }
    await fixture.cleanup();
  }
});
