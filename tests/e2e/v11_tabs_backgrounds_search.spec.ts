import crypto from 'node:crypto';
import fs from 'node:fs';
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
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { MockContainerRuntime } from '@sanctum/core/computer';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

// Valid 1x1 PNG image bytes
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2z0AAAAASUVORK5CYII=',
  'base64',
);

interface T13Fixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  sentEmails: Record<string, unknown>[];
  harness: AgentHarness;
  daemon: DaemonServer;
  novaBotId: string;
  quillBotId: string;
  disposableBotId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startT13Daemon(): Promise<T13Fixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t13-e2e-'));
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
    description: 'Send an email on behalf of the user',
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

  // 1. Nova: full_access + allowSendAsUser for testing Safe Rerun approval guard
  const novaBot = harness.createBot({
    name: 'Nova',
    job: 'Operations lead',
    instructions: 'Keep replies crisp.',
    avatar: 'cobalt:toad',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'full_access',
    allowSendAsUser: true,
    computerEnabled: false,
  });

  harness.createMemory({
    botId: novaBot.id,
    category: 'preference',
    content: 'User prefers concise tables.',
    provenance: 'user',
  });

  const novaInitialThread = harness.createThread({
    title: 'Inbox Triage',
    primaryBotId: novaBot.id,
    kind: 'direct',
    tabOpen: true,
    isActiveTab: true,
  });
  mockProvider.enqueueTurn({ content: 'Reply mentioning zephyrInvoice in Nova inbox triage.' });
  const r1 = await harness.sendUserMessage(
    novaInitialThread.id,
    'Check zephyrInvoice status in inbox',
  );
  await r1.runHandle.done;

  // 2. Quill: second bot with a closed tab containing searchable message
  const quillBot = harness.createBot({
    name: 'Quill',
    job: 'Writing assistant',
    instructions: 'Edit cleanly.',
    avatar: 'berry:cat-playing',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: false,
  });

  const quillOpen = harness.createThread({
    title: 'General Drafts',
    primaryBotId: quillBot.id,
    kind: 'direct',
    tabOpen: true,
    isActiveTab: true,
  });
  mockProvider.enqueueTurn({ content: 'Draft ready.' });
  const r2 = await harness.sendUserMessage(quillOpen.id, 'Draft a quick greeting');
  await r2.runHandle.done;

  const quillClosed = harness.createThread({
    title: 'Archived Brief',
    primaryBotId: quillBot.id,
    kind: 'direct',
    tabOpen: false,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Found zephyrInvoice inside Quill archived brief.' });
  const r3 = await harness.sendUserMessage(quillClosed.id, 'Archive memo without keyword');
  await r3.runHandle.done;

  // Seed deleted message and deleted thread to prove search excludes deleted content
  const delMsgThread = harness.createThread({
    title: 'Temp Tab',
    primaryBotId: quillBot.id,
    kind: 'direct',
    tabOpen: true,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Should never show zephyrDeleted anywhere.' });
  const rDel = await harness.sendUserMessage(delMsgThread.id, 'Prompt with zephyrDeleted');
  await rDel.runHandle.done;
  await harness.deleteThread(delMsgThread.id);

  // 3. Disposable bot for Delete Bot loss-summary confirmation check
  const disposableBot = harness.createBot({
    name: 'Disposable',
    job: 'Temporary test bot',
    instructions: 'Temporary.',
    avatar: 'slate:cat-sleeping',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: false,
  });
  const dispThread = harness.createThread({
    title: 'Disposable Chat',
    primaryBotId: disposableBot.id,
    kind: 'direct',
  });
  mockProvider.enqueueTurn({ content: 'Disposable reply.' });
  const rDisp = await harness.sendUserMessage(dispThread.id, 'Disposable prompt');
  await rDisp.runHandle.done;
  harness.createMemory({
    botId: disposableBot.id,
    category: 'fact',
    content: 'Disposable memory note',
    provenance: 'user',
  });
  harness.repos.routines.upsert({
    botId: disposableBot.id,
    name: 'Disposable routine',
    prompt: 'Ping',
    triggerType: 'once',
    scheduleJson: JSON.stringify({ runAt: '2030-01-01T09:00:00Z' }),
    keepAwakeAc: false,
    catchupLimitHours: 12,
    enabled: false,
  });

  const daemon = new DaemonServer({ harness, dataDir: tmpDir });
  const addr = await daemon.start();

  return {
    tmpDir,
    mockProvider,
    sentEmails,
    harness,
    daemon,
    novaBotId: novaBot.id,
    quillBotId: quillBot.id,
    disposableBotId: disposableBot.id,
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

async function getMainWindow(app: ElectronApplication): Promise<Page> {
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
  const fallback = await app.firstWindow();
  await fallback.waitForLoadState('domcontentloaded');
  return fallback;
}

test.describe('T-13 Browser Chat Tabs, Edit/Delete Confirmations + Safe Rerun, Custom Backgrounds & Universal Search', () => {
  let fixture: T13Fixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startT13Daemon();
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
    page = await getMainWindow(electronApp);
    await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();
  });

  test.afterAll(async () => {
    if (electronApp) {
      await electronApp.close();
    }
    if (fixture) {
      await fixture.cleanup();
    }
  });

  test('1. Browser-style chat tabs: new, rename, reorder, close/reopen, overflow, background working dot, shared memory & reload persistence', async () => {
    await expect(page.getByTestId('chat-tab-bar')).toBeVisible();
    const initialTab = page.locator('.chat-tab').first();
    const initialTabId = (await initialTab.getAttribute('data-testid'))!.replace('chat-tab-', '');
    await expect(initialTab).toContainText('Inbox Triage');

    // Create Tab 2 & rename via double-click
    await page.getByTestId('new-chat-tab-btn').click();
    await expect(page.locator('.chat-tab')).toHaveCount(2);
    const tab2 = page.locator('.chat-tab').nth(1);
    const tab2Id = (await tab2.getAttribute('data-testid'))!.replace('chat-tab-', '');

    await page.getByTestId(`chat-tab-trigger-${tab2Id}`).dblclick();
    const renameInput = page.getByTestId(`chat-tab-rename-input-${tab2Id}`);
    await expect(renameInput).toBeVisible();
    await renameInput.fill('Research Notes');
    await renameInput.press('Enter');
    await expect(page.getByTestId(`chat-tab-${tab2Id}`)).toContainText('Research Notes');

    // Create Tab 3 & rename via menu -> Rename
    await page.getByTestId('new-chat-tab-btn').click();
    await expect(page.locator('.chat-tab')).toHaveCount(3);
    const tab3 = page.locator('.chat-tab').nth(2);
    const tab3Id = (await tab3.getAttribute('data-testid'))!.replace('chat-tab-', '');

    await page.getByTestId(`chat-tab-menu-btn-${tab3Id}`).click();
    await page.getByTestId(`chat-tab-rename-action-${tab3Id}`).click();
    await page.getByTestId(`chat-tab-rename-input-${tab3Id}`).fill('Sprint Plan');
    await page.getByTestId(`chat-tab-rename-input-${tab3Id}`).press('Enter');
    await expect(page.getByTestId(`chat-tab-${tab3Id}`)).toContainText('Sprint Plan');

    // Reorder Tab 3 ("Sprint Plan") left so order becomes: Inbox Triage, Sprint Plan, Research Notes
    await page.getByTestId(`chat-tab-menu-btn-${tab3Id}`).click();
    await page.getByTestId(`chat-tab-move-left-${tab3Id}`).click();
    await expect(page.locator('.chat-tab').nth(1)).toContainText('Sprint Plan');
    await expect(page.locator('.chat-tab').nth(2)).toContainText('Research Notes');

    // Close "Research Notes" -> keeps history, increments Closed chats badge
    await page.getByTestId(`chat-tab-close-${tab2Id}`).click();
    await expect(page.locator('.chat-tab')).toHaveCount(2);
    await expect(page.getByTestId('closed-tabs-count')).toHaveText('1');

    // Reopen "Research Notes" from Closed chats popover
    await page.getByTestId('closed-tabs-btn').click();
    await expect(page.getByTestId(`reopen-tab-${tab2Id}`)).toBeVisible();
    await page.getByTestId(`reopen-tab-${tab2Id}`).click();
    await expect(page.locator('.chat-tab')).toHaveCount(3);
    await expect(page.getByTestId(`chat-tab-${tab2Id}`)).toHaveAttribute('data-active', 'true');

    // Shared memory across tabs: check Memory note on Nova while on Tab 2
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('overview-memory-row')).toContainText('1 / 200 notes');
    await page.getByTestId('panel-close-btn').click();

    // Start a delayed run on "Research Notes" (tab2) and switch back to Tab 1 -> tab2 shows 'working' dot
    fixture.mockProvider.enqueueTurn({
      content: 'Delayed background tab reply finished.',
      delayMs: 1300,
    });
    const composer = page.getByTestId('composer-input');
    await composer.fill('Background task check');
    await composer.press('Enter');

    await page.getByTestId(`chat-tab-trigger-${initialTabId}`).click();
    await expect(page.getByTestId(`chat-tab-${tab2Id}`)).toHaveAttribute(
      'data-tab-status',
      'working',
    );
    await expect(page.getByTestId(`chat-tab-status-${tab2Id}`)).toBeVisible();
    // Wait for background run to finish cleanly
    await expect(page.getByTestId(`chat-tab-${tab2Id}`)).toHaveAttribute(
      'data-tab-status',
      'idle',
      { timeout: 5000 },
    );

    // Overflow test: open 6 more tabs (9 open total) -> overflow menu & horizontal scroll appear cleanly
    for (let i = 0; i < 6; i += 1) {
      await page.getByTestId('new-chat-tab-btn').click();
    }
    await expect(page.locator('.chat-tab')).toHaveCount(9);
    await expect(page.getByTestId('chat-tabs-overflow-btn')).toBeVisible();

    const stripOverflows = await page.evaluate(() => {
      const el = document.querySelector('.chat-tab-strip');
      return el ? el.scrollWidth > el.clientWidth : false;
    });
    expect(stripOverflows).toBe(true);

    // Activate "Research Notes" via overflow menu, then reload and verify persistence
    await page.getByTestId('chat-tabs-overflow-btn').click();
    await page.getByTestId(`overflow-tab-item-${tab2Id}`).click();
    await expect(page.getByTestId(`chat-tab-${tab2Id}`)).toHaveAttribute('data-active', 'true');

    await page.reload();
    await expect(page.locator('.chat-tab')).toHaveCount(9);
    await expect(page.getByTestId(`chat-tab-${tab2Id}`)).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Delayed background tab reply finished.',
    );

    // Switch back to Inbox Triage tab and verify shared memory & original content remain intact
    await page.getByTestId(`chat-tab-trigger-${initialTabId}`).click();
    await expect(page.getByTestId('chat-stream')).toContainText('zephyrInvoice');
  });

  test('2. Edit & Delete confirmations (bot loss summary, tab delete, message delete) + Safe Rerun approval guard', async () => {
    // 2a. Bot delete confirmation shows exact loss counts and deletes bot
    const dispRow = page.locator('[data-bot-name="Disposable"]');
    await expect(dispRow).toBeVisible();
    await dispRow.hover();
    await page.getByTestId(`delete-bot-btn-${fixture.disposableBotId}`).click();

    const botModal = page.getByTestId('confirm-delete-bot-modal');
    await expect(botModal).toBeVisible();
    await expect(page.getByTestId('confirm-delete-loss-summary')).toContainText('1 chat(s)');
    await expect(page.getByTestId('confirm-delete-loss-summary')).toContainText('2 message(s)');
    await expect(page.getByTestId('confirm-delete-loss-summary')).toContainText('1 memory note(s)');
    await expect(page.getByTestId('confirm-delete-loss-summary')).toContainText('1 routine(s)');
    await page.getByTestId('confirm-delete-confirm-btn').click();
    await expect(botModal).toHaveCount(0);
    await expect(page.locator('[data-bot-name="Disposable"]')).toHaveCount(0);

    // 2b. Tab delete (separate from close) shows message count and permanently deletes tab
    await page.getByTestId('new-chat-tab-btn').click();
    const tempTab = page.locator('.chat-tab[data-active="true"]');
    const tempTabId = (await tempTab.getAttribute('data-testid'))!.replace('chat-tab-', '');
    fixture.mockProvider.enqueueTurn({ content: 'Tab delete reply.' });
    const composer = page.getByTestId('composer-input');
    await composer.fill('Tab delete prompt');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText('Tab delete reply.');

    await page.getByTestId(`chat-tab-menu-btn-${tempTabId}`).click();
    await page.getByTestId(`chat-tab-delete-action-${tempTabId}`).click();
    const tabDelModal = page.getByTestId('confirm-delete-tab-modal');
    await expect(tabDelModal).toBeVisible();
    await expect(page.getByTestId('confirm-delete-loss-summary')).toContainText('2 message(s)');
    await page.getByTestId('confirm-delete-confirm-btn').click();
    await expect(tabDelModal).toHaveCount(0);
    await expect(page.getByTestId(`chat-tab-${tempTabId}`)).toHaveCount(0);

    // 2c. Safe Rerun: Nova has full_access + allowSendAsUser=true.
    // First send executes send_email automatically; editing + "Save & rerun from here" MUST force approval!
    await page.getByTestId('new-chat-tab-btn').click();
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_send_1',
            name: 'send_email',
            arguments: {
              to: 'client@example.com',
              subject: 'Invoice update',
              body: 'Initial dispatch.',
            },
          },
        ],
      },
      { content: 'Initial email dispatched.' },
    ]);

    await composer.fill('Send invoice email to client');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText('Initial email dispatched.');
    expect(fixture.sentEmails).toHaveLength(1);

    // Edit that user message and click "Save & rerun from here"
    const userMsgWrap = page.locator('.msg-user-wrap').last();
    const msgId = (await userMsgWrap.getAttribute('data-message-id'))!;
    await userMsgWrap.hover();
    await page.getByTestId(`edit-msg-btn-${msgId}`).click();
    await page.getByTestId(`edit-msg-input-${msgId}`).fill('Send updated invoice email to client');

    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_send_2',
            name: 'send_email',
            arguments: {
              to: 'client@example.com',
              subject: 'Updated invoice',
              body: 'Revised dispatch.',
            },
          },
        ],
      },
      { content: 'Revised email dispatched after approval.' },
    ]);

    await page.getByTestId('edit-msg-rerun-btn').click();

    // Must pause for explicit approval instead of silently repeating send_email!
    const approveBtn = page.getByTestId('approval-approve-btn');
    await expect(approveBtn).toBeVisible();
    expect(fixture.sentEmails).toHaveLength(1);

    await approveBtn.click();
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Revised email dispatched after approval.',
    );
    expect(fixture.sentEmails).toHaveLength(2);

    // 2d. User message delete confirmation removes message cleanly
    const deleteTargetWrap = page.locator('.msg-user-wrap').last();
    const delMsgId = (await deleteTargetWrap.getAttribute('data-message-id'))!;
    await deleteTargetWrap.hover();
    await page.getByTestId(`delete-msg-btn-${delMsgId}`).click();
    const msgDelModal = page.getByTestId('confirm-delete-message-modal');
    await expect(msgDelModal).toBeVisible();
    await expect(page.getByTestId('confirm-delete-snippet')).toContainText(
      'Send updated invoice email to client',
    );
    await page.getByTestId('confirm-delete-confirm-btn').click();
    await expect(msgDelModal).toHaveCount(0);
    await expect(page.locator(`[data-message-id="${delMsgId}"]`)).toHaveCount(0);
  });

  test('3. Custom chat backgrounds: global preset + dim in Light & Dark, per-bot PNG upload override & Reset', async () => {
    // Open global Settings -> Chat background
    await page.getByTestId('open-settings-btn').click();
    await expect(page.getByTestId('settings-modal')).toBeVisible();
    await page.getByTestId('settings-nav-appearance').click();
    await expect(page.getByTestId('bg-settings-global')).toBeVisible();

    // Apply "Subtle Dots" preset and set dim to 30%
    await page.getByTestId('bg-preset-dots').click();
    await expect(page.getByTestId('bg-live-preview')).toBeVisible();
    const dimSlider = page.getByTestId('bg-dim-slider');
    await dimSlider.fill('30');
    await dimSlider.dispatchEvent('change');
    await expect(page.getByTestId('bg-dim-value')).toHaveText('30%');

    await page.getByTestId('settings-close-btn').click();

    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'preset');
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-preset', 'dots');
    await expect(page.getByTestId('chat-bg-scrim')).toHaveAttribute('data-bg-dim', '30');

    // Ensure Light theme first, verify Light & Dark scrim readability parity
    if ((await page.locator('html').getAttribute('data-theme')) !== 'light') {
      await page.getByTestId('theme-toggle').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    }
    const lightScrim = await page.evaluate(() =>
      getComputedStyle(document.querySelector('[data-testid="chat-bg-scrim"]')!).backgroundColor,
    );
    expect(lightScrim).toContain('255, 255, 255');

    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const darkScrim = await page.evaluate(() =>
      getComputedStyle(document.querySelector('[data-testid="chat-bg-scrim"]')!).backgroundColor,
    );
    expect(darkScrim).toContain('28, 28, 30');

    // Toggle back to light
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    // Per-bot override on Nova: upload local PNG image via Right Panel -> Settings -> Chat background
    await page.getByTestId('chat-header-pill').click();
    await page.getByTestId('panel-tab-settings').click();
    await page.getByTestId('settings-background-row').click();
    await expect(page.getByTestId('bg-settings-bot')).toBeVisible();

    await page.getByTestId('bg-upload-input').setInputFiles({
      name: 'calm-wallpaper.png',
      mimeType: 'image/png',
      buffer: TINY_PNG_BYTES,
    });

    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'image');
    await expect(page.getByTestId('bg-bot-override-status')).toContainText('Custom background override');
    const bgStyleImg = await page.evaluate(
      () =>
        document.querySelector<HTMLElement>('[data-testid="chat-bg-layer"]')?.style.backgroundImage ??
        '',
    );
    expect(bgStyleImg).toContain('data:image/png;base64,');

    // Reset per-bot override back to global default ("dots")
    await page.getByTestId('bg-reset-btn').click();
    await expect(page.getByTestId('bg-bot-override-status')).toContainText('using the global default');
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'preset');
    await page.getByTestId('panel-close-btn').click();

    // Reset global background back to default ("none")
    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-appearance').click();
    await page.getByTestId('bg-reset-btn').click();
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'none');
    await page.getByTestId('settings-close-btn').click();
  });

  test('4. Universal Search (Ctrl+K): cross-bot/tab search, My prompts only filter, jump-to-message, and zero deleted results', async () => {
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('universal-search-modal')).toBeVisible();

    const searchInput = page.getByTestId('universal-search-input');
    await searchInput.fill('zephyrInvoice');

    // Should match Nova's prompt + Nova's reply + Quill's archived closed tab reply (3 results)
    const allResults = page.locator('[data-testid^="search-result-"]');
    await expect(allResults).toHaveCount(3);
    await expect(page.getByTestId('universal-search-modal')).toContainText('Nova');
    await expect(page.getByTestId('universal-search-modal')).toContainText('Quill');
    await expect(page.getByTestId('universal-search-modal')).toContainText('Archived Brief');
    await expect(page.locator('mark.search-highlight').first()).toBeVisible();

    // Toggle "My prompts only" -> only user prompt match remains (1 result)
    await page.getByTestId('search-my-prompts-toggle').check();
    await expect(allResults).toHaveCount(1);
    await expect(allResults.first()).toHaveAttribute('data-sender-type', 'user');

    // Uncheck "My prompts only" and click Quill's archived closed tab result -> jumps directly there
    await page.getByTestId('search-my-prompts-toggle').uncheck();
    await expect(allResults).toHaveCount(3);

    const quillResult = page.locator('[data-testid^="search-result-"]', {
      hasText: 'Archived Brief',
    });
    await quillResult.click();

    await expect(page.getByTestId('universal-search-modal')).toHaveCount(0);
    await expect(page.getByTestId('chat-header-pill')).toContainText('Quill');
    await expect(page.locator('.chat-tab[data-active="true"]')).toContainText('Archived Brief');
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Found zephyrInvoice inside Quill archived brief.',
    );
    await expect(page.locator('.msg-search-highlight')).toBeVisible();

    // Verify deleted tab/message never appears in search
    await page.keyboard.press('Control+k');
    await page.getByTestId('universal-search-input').fill('zephyrDeleted');
    await expect(page.getByTestId('search-no-results')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('universal-search-modal')).toHaveCount(0);

    // 5. Verify 0 outbound non-localhost requests in session.webRequest
    const egress = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(egress.blockedCount).toBe(0);
    expect(egress.blockedUrls).toEqual([]);
  });
});
