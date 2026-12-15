import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { MockContainerRuntime } from '@sanctum/core/computer';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

interface E2eDaemonFixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  sentEmails: Record<string, unknown>[];
  harness: AgentHarness;
  daemon: DaemonServer;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startOfflineDaemon(): Promise<E2eDaemonFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t08-e2e-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
  const mockProvider = new MockModelProvider();
  const mockContainer = new MockContainerRuntime();
  const sentEmails: Record<string, unknown>[] = [];

  const sendEmailTool: HarnessTool = {
    name: 'send_email',
    description: 'Send an email reply to a customer',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['to', 'body'],
    },
    riskClass: 'send',
    execute: async (args) => {
      sentEmails.push(args);
      return JSON.stringify({ ok: true, deliveredTo: args.to });
    },
  };

  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: mockContainer,
    tools: [sendEmailTool],
  });

  // Seed default "Sanctum" bot
  harness.createBot({
    name: 'Sanctum',
    job: 'Local desktop assistant',
    instructions: 'Be concise and helpful.',
    avatar: 'cobalt',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const daemon = new DaemonServer({ harness });
  const addr = await daemon.start();

  return {
    tmpDir,
    mockProvider,
    sentEmails,
    harness,
    daemon,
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
  // Wait for windows to load and pick the main chat window (not ?view=overlay)
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const pages = app.windows();
    for (const p of pages) {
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

test('T-08 Core UI: theme switch, create bot, rich markdown, Named Pipe approval, Global Stop < 500ms, 0 outbound egress', async () => {
  const fixture = await startOfflineDaemon();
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

    // Wait for seeded "Sanctum" bot to appear in sidebar
    await expect(page.locator('[data-bot-name="Sanctum"]')).toBeVisible();

    // 1. Light/Dark theme switch updates CSS tokens cleanly
    const initialTheme = await page.evaluate(() =>
      document.documentElement.getAttribute('data-theme'),
    );
    const initialCanvasBg = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim(),
    );
    await page.getByTestId('theme-toggle').click();
    const toggledTheme = await page.evaluate(() =>
      document.documentElement.getAttribute('data-theme'),
    );
    const toggledCanvasBg = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim(),
    );
    expect(toggledTheme).not.toBe(initialTheme);
    expect(toggledCanvasBg).not.toBe(initialCanvasBg);

    // 2. Create a new bot via UI (routed over Named Pipe)
    await page.getByTestId('new-bot-btn').click();
    await page.getByTestId('role-choice-custom').click();
    await page.getByTestId('create-bot-name').fill('Nova');
    await page.getByTestId('create-bot-job').fill('Tracks competitor prices');
    await page.getByTestId('create-bot-submit').click();

    await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();
    await expect(page.getByTestId('chat-header-pill')).toContainText('Nova');

    // 3. Send message and render Markdown table, fenced code block, diff card, and file card
    fixture.mockProvider.enqueueTurns([
      {
        content: [
          '### Mug prices comparison',
          '',
          '| Shop | 350 ml mug | Shipping |',
          '| --- | --- | --- |',
          '| Juniper Lane | 28 | 9 |',
          '| North Kiln | 32 | 7 |',
          '',
          '```python',
          'import pandas as pd',
          'df = pd.read_csv("mug-prices.csv")',
          '```',
          '',
          '```diff pricing.csv',
          '-shipping,9',
          '+shipping,0',
          '```',
          '',
          '[file:mug-prices.csv|CSV|4.2 KB]',
        ].join('\n'),
      },
    ]);

    const composer = page.getByTestId('composer-input');
    await composer.fill('Compare mug prices');
    await composer.press('Enter');

    await expect(page.getByTestId('markdown-table')).toBeVisible();
    await expect(page.getByTestId('markdown-table')).toContainText('Juniper Lane');
    await expect(page.getByTestId('code-block')).toBeVisible();
    await expect(page.getByTestId('code-block')).toContainText('import pandas as pd');
    await expect(page.getByTestId('diff-card')).toBeVisible();
    await expect(page.getByTestId('file-card')).toBeVisible();
    await expect(page.getByTestId('file-card')).toContainText('mug-prices.csv');

    // 4. Tap inline approval card -> resolves over Named Pipe -> bot completes turn
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_email_1',
            name: 'send_email',
            arguments: {
              to: 'order1187@example.com',
              subject: 'Replacement mug',
              body: 'We are sending a replacement right away.',
            },
          },
        ],
      },
      {
        content: 'Email sent to Order 1187.',
      },
    ]);

    await composer.fill('Reply to Order 1187');
    await composer.press('Enter');

    const approveBtn = page.getByTestId('approval-approve-btn');
    await expect(approveBtn).toBeVisible();
    await approveBtn.click();

    await expect(page.getByTestId('chat-stream')).toContainText('Email sent to Order 1187.');
    expect(fixture.sentEmails).toHaveLength(1);
    expect(fixture.sentEmails[0]?.to).toBe('order1187@example.com');

    // 5. Trigger Global Stop (< 500 ms) -> active run stops immediately
    fixture.mockProvider.enqueueTurns([{ hangUntilAbort: true }]);

    await composer.fill('Start a long task');
    await composer.press('Enter');

    await expect(page.getByTestId('composer-stop-btn')).toBeVisible();

    const stopStartedAt = Date.now();
    await page.getByTestId('global-stop-btn').click();
    await expect(page.getByTestId('system-banner')).toContainText('Stopped');
    const stopElapsedMs = Date.now() - stopStartedAt;
    expect(stopElapsedMs).toBeLessThan(500);

    // 6. Verify 0 outbound non-localhost requests recorded by session.webRequest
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
