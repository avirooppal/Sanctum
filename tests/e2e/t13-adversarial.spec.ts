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

interface T13AdversarialFixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  sentEmails: Record<string, unknown>[];
  harness: AgentHarness;
  daemon: DaemonServer;
  novaBotId: string;
  quillBotId: string;
  victimBotId: string;
  searchBotId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startAdversarialDaemon(): Promise<T13AdversarialFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t13-adv-'));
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

  // 1. Nova: full_access + allowSendAsUser=true
  const novaBot = harness.createBot({
    name: 'Nova',
    job: 'Operations lead',
    instructions: 'Be concise.',
    avatar: 'cobalt:toad',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'full_access',
    allowSendAsUser: true,
    computerEnabled: false,
  });

  const novaPrimary = harness.createThread({
    title: 'Primary Thread',
    primaryBotId: novaBot.id,
    kind: 'direct',
    tabOpen: true,
    isActiveTab: true,
  });
  mockProvider.enqueueTurn({ content: 'Initial tab message preserved.' });
  const rNova1 = await harness.sendUserMessage(
    novaPrimary.id,
    'Seed prompt with filterSplitKey inside user message and delMsgUnique candidate',
  );
  await rNova1.runHandle.done;

  // 2. Quill: second bot with closed XSS/search thread + open thread
  const quillBot = harness.createBot({
    name: 'Quill',
    job: 'Editor',
    instructions: 'Edit carefully.',
    avatar: 'berry:cat-playing',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: false,
  });

  const quillOpen = harness.createThread({
    title: 'Quill Main',
    primaryBotId: quillBot.id,
    kind: 'direct',
    tabOpen: true,
    isActiveTab: true,
  });
  mockProvider.enqueueTurn({
    content: 'Bot reply only contains filterSplitKey without prompt match.',
  });
  const rQuillOpen = await harness.sendUserMessage(quillOpen.id, 'Quill neutral prompt');
  await rQuillOpen.runHandle.done;

  const quillClosed = harness.createThread({
    title: 'Closed Secret Tab',
    primaryBotId: quillBot.id,
    kind: 'direct',
    tabOpen: false,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({
    content: 'Payload <script>window.__xss=1</script> and advNeedleToken inside closed tab.',
  });
  const rQuillClosed = await harness.sendUserMessage(
    quillClosed.id,
    'Archive request without needle',
  );
  await rQuillClosed.runHandle.done;

  // Seed a long 20-turn thread on Quill so message #1 scrolls off-screen above the fold
  const quillLong = harness.createThread({
    title: 'Long History Tab',
    primaryBotId: quillBot.id,
    kind: 'direct',
    tabOpen: true,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Long thread first reply.' });
  const rLongFirst = await harness.sendUserMessage(
    quillLong.id,
    'Early anchor message with topOfLongThreadToken at very top',
  );
  await rLongFirst.runHandle.done;
  for (let i = 2; i <= 16; i += 1) {
    mockProvider.enqueueTurn({
      content: `Filler reply ${i} with enough multiline padding to push the first message well above the scroll viewport.\n\nLine two of filler ${i}.`,
    });
    const rFill = await harness.sendUserMessage(quillLong.id, `Filler prompt ${i}`);
    await rFill.runHandle.done;
  }

  // 3. VictimBot: exact counts for delete modal cancel + confirm test
  const victimBot = harness.createBot({
    name: 'VictimBot',
    job: 'Count verification bot',
    instructions: 'Temporary.',
    avatar: 'slate:cat-sleeping',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: false,
  });
  const vThread1 = harness.createThread({
    title: 'Victim Chat 1',
    primaryBotId: victimBot.id,
    kind: 'direct',
    tabOpen: true,
    isActiveTab: true,
  });
  mockProvider.enqueueTurn({ content: 'Victim reply one.' });
  const rV1 = await harness.sendUserMessage(vThread1.id, 'Victim prompt one');
  await rV1.runHandle.done;

  const vThread2 = harness.createThread({
    title: 'Victim Chat 2',
    primaryBotId: victimBot.id,
    kind: 'direct',
    tabOpen: true,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Victim reply two.' });
  const rV2 = await harness.sendUserMessage(vThread2.id, 'Victim prompt two');
  await rV2.runHandle.done;

  harness.createMemory({
    botId: victimBot.id,
    category: 'fact',
    content: 'Victim memory 1',
    provenance: 'user',
  });
  harness.createMemory({
    botId: victimBot.id,
    category: 'preference',
    content: 'Victim memory 2',
    provenance: 'user',
  });
  harness.repos.routines.upsert({
    botId: victimBot.id,
    name: 'Victim routine',
    prompt: 'Check status',
    triggerType: 'once',
    scheduleJson: JSON.stringify({ runAt: '2030-01-01T09:00:00Z' }),
    keepAwakeAc: false,
    catchupLimitHours: 12,
    enabled: false,
  });

  // 4. SearchDeleteBot: dedicated bot to test bot deletion purge from Ctrl+K search
  const searchBot = harness.createBot({
    name: 'PurgeTarget',
    job: 'Search purge test',
    instructions: 'Temporary.',
    avatar: 'emerald:golden-retriever',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: false,
  });
  const sThread = harness.createThread({
    title: 'Purge Thread',
    primaryBotId: searchBot.id,
    kind: 'direct',
  });
  mockProvider.enqueueTurn({ content: 'Reply mentioning delBotUnique token.' });
  const rS = await harness.sendUserMessage(sThread.id, 'Prompt mentioning delBotUnique token');
  await rS.runHandle.done;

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
    victimBotId: victimBot.id,
    searchBotId: searchBot.id,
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

test.describe('T-13 Adversarial QA Suite', () => {
  let fixture: T13AdversarialFixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startAdversarialDaemon();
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

  test('1. Workspace Slots Stress & Shared Memory: clear ALL slots + reload, History reopen, 5-slot geometry, background working dot & shared memory', async () => {
    const primaryThreadId = (await page.getByTestId('workspace-slot-1').getAttribute('data-thread-id'))!;
    await expect(page.getByTestId('chat-stream')).toContainText('Initial tab message preserved.');

    // Clear Slot 1 of Nova -> calm empty slot state, History count = 1, composer remains available
    await page.getByTestId('workspace-slot-1').click({ button: 'right' });
    await page.getByTestId('workspace-slot-clear-1').click();
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-used', 'false');
    await expect(page.getByTestId('empty-slot-state')).toBeVisible();
    await expect(page.getByTestId('workspace-history-count')).toHaveText('1');
    await expect(page.getByTestId('composer-input')).toBeVisible();

    // Reload Electron while ALL slots are empty -> must preserve empty state & History count cleanly without crash
    await page.reload();
    await expect(page.getByTestId('empty-slot-state')).toBeVisible();
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-used', 'false');
    await expect(page.getByTestId('workspace-history-count')).toHaveText('1');

    // Reopen Primary Thread from History popover -> messages remain 100% intact
    await page.getByTestId('workspace-history-btn').click();
    await page.getByTestId(`history-thread-${primaryThreadId}`).click();
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-used', 'true');
    await expect(page.getByTestId('chat-stream')).toContainText('Initial tab message preserved.');

    // Populate slots 2..5
    for (const s of [2, 3, 4, 5]) {
      await page.getByTestId(`workspace-slot-${s}`).click();
      await expect(page.getByTestId(`workspace-slot-${s}`)).toHaveAttribute('data-slot-used', 'true');
    }

    // Verify floating workspace pill geometry & clearance below chat-header-bar
    const layoutMetrics = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.chat-header-bar')!.getBoundingClientRect();
      const wsWrap = document
        .querySelector<HTMLElement>('[data-testid="workspace-float-wrap"]')!
        .getBoundingClientRect();
      const wsPill = document
        .querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!
        .getBoundingClientRect();
      const histBtn = document
        .querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!
        .getBoundingClientRect();
      const chatScroll = document
        .querySelector<HTMLElement>('[data-testid="chat-stream"]')!
        .getBoundingClientRect();
      return {
        headerBottom: header.bottom,
        wsWrapTop: wsWrap.top,
        wsPillBottom: wsPill.bottom,
        histRight: histBtn.right,
        viewportWidth: window.innerWidth,
        chatScrollTop: chatScroll.top,
      };
    });
    expect(layoutMetrics.wsWrapTop).toBeGreaterThanOrEqual(layoutMetrics.headerBottom);
    expect(layoutMetrics.chatScrollTop).toBeGreaterThanOrEqual(layoutMetrics.wsPillBottom);
    expect(layoutMetrics.histRight).toBeLessThanOrEqual(layoutMetrics.viewportWidth);

    // Open Right Panel and verify no clipping/overlap against Right Panel at both 1200px and 920px widths
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();

    const checkNoPanelOverlap = async () => {
      const boxes = await page.evaluate(() => {
        const panel = document.querySelector<HTMLElement>('[data-testid="right-panel"]')!;
        const wsPill = document
          .querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!
          .getBoundingClientRect();
        const histBtn = document
          .querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!
          .getBoundingClientRect();
        return {
          panelLeft: panel.getBoundingClientRect().left,
          wsPillRight: wsPill.right,
          histRight: histBtn.right,
        };
      });
      expect(boxes.wsPillRight).toBeLessThanOrEqual(boxes.panelLeft);
      expect(boxes.histRight).toBeLessThanOrEqual(boxes.panelLeft);
    };

    await checkNoPanelOverlap();
    await page.setViewportSize({ width: 920, height: 700 });
    await checkNoPanelOverlap();
    await page.setViewportSize({ width: 1200, height: 780 });

    // Shared bot memory across Slot 5 and Slot 1
    await page.getByTestId('overview-memory-row').click();
    await expect(page.getByTestId('panel-memory')).toBeVisible();
    await page.getByTestId('add-memory-btn').click();
    await page.getByTestId('memory-content-input').fill('Shared memory across Nova tabs');
    await page.getByTestId('memory-save-btn').click();
    await expect(page.getByTestId('panel-memory')).toContainText('Shared memory across Nova tabs');

    // Switch to Slot 1 and verify MemoryView shows the exact same note
    await page.getByTestId('workspace-slot-1').click();
    await expect(page.getByTestId('panel-memory')).toContainText('Shared memory across Nova tabs');
    await page.getByTestId('panel-close-btn').click();

    // Background slot working status: start delayed run on Slot 3, switch immediately to Slot 1
    await page.getByTestId('workspace-slot-3').click();
    fixture.mockProvider.enqueueTurn({
      content: 'Background tab run completed cleanly.',
      delayMs: 1800,
    });
    const composer = page.getByTestId('composer-input');
    await composer.fill('Run in background slot');
    await composer.press('Enter');

    await page.getByTestId('workspace-slot-1').click();
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute(
      'data-slot-status',
      'working',
    );

    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute(
      'data-slot-status',
      'unread',
      { timeout: 6000 },
    );
    await page.getByTestId('workspace-slot-3').click();
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Background tab run completed cleanly.',
    );

    // Reload preserves active Slot 3
    await page.reload();
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Background tab run completed cleanly.',
    );
  });

  test('2. Edit/Delete Confirmations & Safe Rerun Guard: bot delete counts + cancel/confirm, blank edit rejection, earlier-turn rerun approval', async () => {
    // 2a. Bot delete modal shows exact counts, cancels cleanly, then confirms delete
    const victimRow = page.locator('[data-bot-name="VictimBot"]');
    await expect(victimRow).toBeVisible();
    await victimRow.hover();
    await page.getByTestId(`delete-bot-btn-${fixture.victimBotId}`).click();

    const botModal = page.getByTestId('confirm-delete-bot-modal');
    await expect(botModal).toBeVisible();
    const lossBox = page.getByTestId('confirm-delete-loss-summary');
    await expect(lossBox).toContainText('2 chat(s)');
    await expect(lossBox).toContainText('4 message(s)');
    await expect(lossBox).toContainText('2 memory note(s)');
    await expect(lossBox).toContainText('1 routine(s)');

    // Cancel cleanly
    await page.getByTestId('confirm-delete-cancel-btn').click();
    await expect(botModal).toHaveCount(0);
    await expect(victimRow).toBeVisible();

    // Confirm delete
    await victimRow.hover();
    await page.getByTestId(`delete-bot-btn-${fixture.victimBotId}`).click();
    await expect(botModal).toBeVisible();
    await page.getByTestId('confirm-delete-confirm-btn').click();
    await expect(botModal).toHaveCount(0);
    await expect(page.locator('[data-bot-name="VictimBot"]')).toHaveCount(0);

    // 2b. Blank/whitespace user message edit is rejected cleanly
    await page.locator('[data-bot-name="Nova"]').click();
    await page.getByTestId('workspace-slot-4').click();
    const composer = page.getByTestId('composer-input');

    const emailsBefore = fixture.sentEmails.length;
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_email_early',
            name: 'send_email',
            arguments: {
              to: 'ops@example.com',
              subject: 'Turn 1 Dispatch',
              body: 'Initial batch.',
            },
          },
        ],
      },
      { content: 'Turn 1 email sent.' },
    ]);
    await composer.fill('Turn 1 send email');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText('Turn 1 email sent.');
    expect(fixture.sentEmails.length).toBe(emailsBefore + 1);

    // Add Turn 2 after Turn 1 so Turn 1 is an EARLIER user message
    fixture.mockProvider.enqueueTurn({ content: 'Turn 2 answer.' });
    await composer.fill('Turn 2 follow-up');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText('Turn 2 answer.');

    const turn1Wrap = page.locator('.msg-user-wrap').first();
    const turn1Id = (await turn1Wrap.getAttribute('data-message-id'))!;
    await turn1Wrap.hover();
    await page.getByTestId(`edit-msg-btn-${turn1Id}`).click();

    // Whitespace-only edit must be rejected cleanly
    const editInput = page.getByTestId(`edit-msg-input-${turn1Id}`);
    await editInput.fill('   \n\t   ');
    await expect(page.getByTestId('edit-msg-save-btn')).toBeDisabled();
    await expect(page.getByTestId('edit-msg-rerun-btn')).toBeDisabled();
    await editInput.fill('');
    await expect(page.getByTestId('edit-msg-save-btn')).toBeDisabled();
    await expect(page.getByTestId('edit-msg-rerun-btn')).toBeDisabled();

    // Now edit Turn 1 with valid text and click "Save & rerun from here"
    await editInput.fill('Turn 1 revised send email');
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_email_rerun',
            name: 'send_email',
            arguments: {
              to: 'ops@example.com',
              subject: 'Revised Dispatch',
              body: 'Updated batch.',
            },
          },
        ],
      },
      { content: 'Turn 1 rerun email sent after approval.' },
    ]);
    await page.getByTestId('edit-msg-rerun-btn').click();

    // Turn 2 superseded branch must be pruned, and ApprovalCard MUST block re-sending until user approves!
    await expect(page.getByTestId('chat-stream')).not.toContainText('Turn 2 answer.');
    const approveBtn = page.getByTestId('approval-approve-btn');
    await expect(approveBtn).toBeVisible();
    expect(fixture.sentEmails.length).toBe(emailsBefore + 1);

    // Click Send/Approve -> now email sends
    await approveBtn.click();
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Turn 1 rerun email sent after approval.',
    );
    expect(fixture.sentEmails.length).toBe(emailsBefore + 2);

    // Edit -> Save (without rerun) updates message in place without triggering rerun or sending extra email
    const savedMsgWrap = page.locator('.msg-user-wrap').last();
    const savedMsgId = (await savedMsgWrap.getAttribute('data-message-id'))!;
    await savedMsgWrap.hover();
    await page.getByTestId(`edit-msg-btn-${savedMsgId}`).click();
    await page.getByTestId(`edit-msg-input-${savedMsgId}`).fill('Turn 1 saved without rerun');
    await page.getByTestId('edit-msg-save-btn').click();
    await expect(page.locator(`[data-message-id="${savedMsgId}"]`)).toContainText(
      'Turn 1 saved without rerun',
    );
    expect(fixture.sentEmails.length).toBe(emailsBefore + 2);
  });

  test('3. Custom Background Validation & Readability: invalid bytes rejected, global dim 0-80 Light/Dark parity, per-bot override & Use global default reset', async () => {
    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-appearance').click();
    await expect(page.getByTestId('bg-settings-global')).toBeVisible();

    // Attempt uploading invalid non-image bytes disguised as .png
    await page.getByTestId('bg-upload-input').setInputFiles({
      name: 'disguised.png',
      mimeType: 'image/png',
      buffer: Buffer.from('<html><body><script>alert(1)</script>not-an-image</body></html>', 'utf8'),
    });
    await expect(page.getByTestId('bg-settings-error')).toBeVisible();
    await expect(page.getByTestId('chat-bg-layer')).not.toHaveAttribute('data-bg-kind', 'image');

    // Select preset "Soft Grid" and test dim slider across 0, 40, 80 in Light & Dark
    await page.getByTestId('bg-preset-grid').click();
    const dimSlider = page.getByTestId('bg-dim-slider');

    if ((await page.locator('html').getAttribute('data-theme')) !== 'light') {
      await page.getByTestId('settings-close-btn').click();
      await page.getByTestId('theme-toggle').click();
      await page.getByTestId('open-settings-btn').click();
      await page.getByTestId('settings-nav-appearance').click();
    }

    for (const dimVal of ['0', '40', '80']) {
      await dimSlider.fill(dimVal);
      await dimSlider.dispatchEvent('change');
      await expect(page.getByTestId('bg-dim-value')).toHaveText(`${dimVal}%`);
      await expect(page.getByTestId('chat-bg-scrim')).toHaveAttribute('data-bg-dim', dimVal);
    }
    const lightScrim80 = await page.evaluate(() =>
      getComputedStyle(document.querySelector('[data-testid="chat-bg-scrim"]')!).backgroundColor,
    );
    expect(lightScrim80).toContain('255, 255, 255');
    expect(lightScrim80).toContain('0.8');

    await page.getByTestId('settings-close-btn').click();
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const darkScrim80 = await page.evaluate(() =>
      getComputedStyle(document.querySelector('[data-testid="chat-bg-scrim"]')!).backgroundColor,
    );
    expect(darkScrim80).toContain('28, 28, 30');
    expect(darkScrim80).toContain('0.8');

    // Switch back to Light mode
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    // Per-bot override on Nova: upload valid PNG, verify Quill still uses global grid, then reset Nova
    await page.locator('[data-bot-name="Nova"]').click();
    await page.getByTestId('chat-header-pill').click();
    await page.getByTestId('panel-tab-settings').click();
    await page.getByTestId('settings-background-row').click();
    await expect(page.getByTestId('bg-settings-bot')).toBeVisible();

    await page.getByTestId('bg-upload-input').setInputFiles({
      name: 'nova-custom.png',
      mimeType: 'image/png',
      buffer: TINY_PNG_BYTES,
    });
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'image');
    await expect(page.getByTestId('bg-bot-override-status')).toContainText('Custom background override');

    // Quill remains on global grid preset
    await page.locator('[data-bot-name="Quill"]').click();
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'preset');
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-preset', 'grid');

    // Return to Nova, drill into Chat background, and click "Use global default"
    await page.locator('[data-bot-name="Nova"]').click();
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'image');
    await page.getByTestId('settings-background-row').click();
    await expect(page.getByTestId('bg-settings-bot')).toBeVisible();
    await page.getByTestId('bg-reset-btn').click();
    await expect(page.getByTestId('bg-bot-override-status')).toContainText('using the global default');
    await expect(page.getByTestId('bg-reset-btn')).toBeDisabled();
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'preset');
    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-preset', 'grid');
    await page.getByTestId('panel-close-btn').click();
  });

  test('4. Universal Search (Ctrl+K): XSS & FTS5 operator resilience, My prompts only, closed-tab cross-bot jump, and deletion purge', async () => {
    await page.locator('[data-bot-name="Nova"]').click();
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('universal-search-modal')).toBeVisible();

    const searchInput = page.getByTestId('universal-search-input');

    // XSS payload query & FTS5 operators must not crash or execute scripts
    await searchInput.fill('<script>window.__xss=1</script>');
    await expect(page.getByTestId('universal-search-modal')).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();

    await searchInput.fill('AND OR () " *');
    await expect(page.getByTestId('universal-search-modal')).toBeVisible();

    // Search for advNeedleToken inside a message containing <script>window.__xss=1</script>
    await searchInput.fill('advNeedleToken');
    const results = page.locator('[data-testid^="search-result-"]');
    await expect(results).toHaveCount(1);
    await expect(page.locator('mark.search-highlight')).toHaveText('advNeedleToken');
    expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();

    // Jump to message in CLOSED tab on DIFFERENT bot (Quill -> Closed Secret Tab)
    await results.first().click();
    await expect(page.getByTestId('universal-search-modal')).toHaveCount(0);
    await expect(page.getByTestId('chat-header-pill')).toContainText('Quill');
    await expect(
      page.locator('[data-slot-active="true"][data-thread-title="Closed Secret Tab"]'),
    ).toBeVisible();
    await expect(page.getByTestId('chat-stream')).toContainText('advNeedleToken');
    await expect(page.locator('.msg-search-highlight')).toBeVisible();

    // "My prompts only" strictly hides bot replies containing filterSplitKey
    await page.keyboard.press('Control+k');
    await page.getByTestId('universal-search-input').fill('filterSplitKey');
    await expect(results).toHaveCount(2);
    await page.getByTestId('search-my-prompts-toggle').check();
    await expect(results).toHaveCount(1);
    await expect(results.first()).toHaveAttribute('data-sender-type', 'user');
    await expect(results.first()).toContainText('Nova');
    await page.getByTestId('search-my-prompts-toggle').uncheck();
    await page.keyboard.press('Escape');

    // Delete a user message (delMsgUnique), a slot thread (delTabUnique), and a bot (delBotUnique) -> 0 search results
    // 4a. Delete user message on Nova's Primary Thread (Slot 1) containing delMsgUnique
    await page.locator('[data-bot-name="Nova"]').click();
    await page.getByTestId('workspace-slot-1').click();
    const delMsgWrap = page.locator('.msg-user-wrap', { hasText: 'delMsgUnique' }).first();
    const delMsgId = (await delMsgWrap.getAttribute('data-message-id'))!;
    await delMsgWrap.hover();
    await page.getByTestId(`delete-msg-btn-${delMsgId}`).click();
    await page.getByTestId('confirm-delete-confirm-btn').click();
    await expect(page.locator(`[data-message-id="${delMsgId}"]`)).toHaveCount(0);

    // 4b. Create & delete a slot thread containing delTabUnique
    await page.getByTestId('workspace-slot-5').click();
    fixture.mockProvider.enqueueTurn({ content: 'Tab body delTabUnique.' });
    await page.getByTestId('composer-input').fill('Tab prompt delTabUnique');
    await page.getByTestId('composer-input').press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText('Tab body delTabUnique.');

    await page.getByTestId('workspace-slot-5').click({ button: 'right' });
    await page.getByTestId('workspace-slot-delete-5').click();
    await page.getByTestId('confirm-delete-confirm-btn').click();
    await expect(page.getByTestId('workspace-slot-5')).toHaveAttribute('data-slot-used', 'false');

    // 4c. Delete PurgeTarget bot containing delBotUnique
    const purgeRow = page.locator('[data-bot-name="PurgeTarget"]');
    await purgeRow.hover();
    await page.getByTestId(`delete-bot-btn-${fixture.searchBotId}`).click();
    await page.getByTestId('confirm-delete-confirm-btn').click();
    await expect(purgeRow).toHaveCount(0);

    // Verify NONE of the deleted message, tab, or bot appear in Ctrl+K search
    await page.keyboard.press('Control+k');
    for (const deletedTerm of ['delMsgUnique', 'delTabUnique', 'delBotUnique']) {
      await page.getByTestId('universal-search-input').fill(deletedTerm);
      await expect(page.getByTestId('search-no-results')).toBeVisible();
    }
    await page.keyboard.press('Escape');
  });

  test('4b. Universal Search (Ctrl+K) Long-Thread Jump: jumping to an early message in a tall thread keeps target visible in viewport', async () => {
    await page.locator('[data-bot-name="Nova"]').click();
    await page.keyboard.press('Control+k');
    await page.getByTestId('universal-search-input').fill('topOfLongThreadToken');
    const results = page.locator('[data-testid^="search-result-"]');
    await expect(results).toHaveCount(1);
    await results.first().click();

    await expect(page.getByTestId('chat-header-pill')).toContainText('Quill');
    await expect(
      page.locator('[data-slot-active="true"][data-thread-title="Long History Tab"]'),
    ).toBeVisible();
    const highlightedMsg = page.locator('.msg-search-highlight');
    await expect(highlightedMsg).toBeVisible();

    const inViewport = await page.evaluate(() => {
      const container = document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!;
      const target = document.querySelector<HTMLElement>('.msg-search-highlight')!;
      const cRect = container.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      return {
        scrollTop: container.scrollTop,
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
        targetTop: tRect.top,
        targetBottom: tRect.bottom,
        containerTop: cRect.top,
        containerBottom: cRect.bottom,
        visibleInContainer: tRect.bottom > cRect.top && tRect.top < cRect.bottom,
      };
    });
    expect(inViewport.scrollHeight).toBeGreaterThan(inViewport.clientHeight);
    expect(inViewport.visibleInContainer).toBe(true);
  });

  test('5. Static Policy & Zero Outbound Egress: no backdrop-filter, gradients, emojis, external CDNs, dangerouslySetInnerHTML, and 0 blocked egress', async () => {
    const t13Files = [
      'apps/desktop/renderer/App.tsx',
      'apps/desktop/renderer/components/WorkspaceIndicator.tsx',
      'apps/desktop/renderer/components/SlotReplaceModal.tsx',
      'apps/desktop/renderer/components/ConfirmDeleteModal.tsx',
      'apps/desktop/renderer/components/BackgroundSettingsPanel.tsx',
      'apps/desktop/renderer/components/UniversalSearchModal.tsx',
      'apps/desktop/renderer/components/ContactSidebar.tsx',
      'apps/desktop/renderer/components/RightPanelShell.tsx',
      'apps/desktop/renderer/components/SettingsModal.tsx',
      'apps/desktop/renderer/components/panel/SettingsTab.tsx',
      'apps/desktop/renderer/components/panel/OverviewTab.tsx',
      'apps/desktop/renderer/utils/chat-background.ts',
      'apps/desktop/renderer/styles/app.css',
    ];

    const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const externalUrlRegex = /https:\/\/|http:\/\/(?!127\.0\.0\.1|localhost)/i;

    for (const relPath of t13Files) {
      const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
      expect(content, `${relPath} must not use backdrop-filter`).not.toMatch(/backdrop-filter/i);
      expect(content, `${relPath} must not use CSS gradients`).not.toMatch(
        /(?:linear|radial|conic)-gradient\s*\(/i,
      );
      if (relPath !== 'apps/desktop/renderer/components/UniversalSearchModal.tsx') {
        expect(content, `${relPath} must not use dangerouslySetInnerHTML`).not.toContain(
          'dangerouslySetInnerHTML',
        );
      } else {
        // Only comment mentions it; no actual JSX prop usage
        expect(content).not.toMatch(/dangerouslySetInnerHTML\s*=/);
      }
      expect(content, `${relPath} must not contain emoji UI icons`).not.toMatch(emojiRegex);
      // Exclude XML SVG namespace URI from external CDN check
      const strippedSvgNs = content.replaceAll('http://www.w3.org/2000/svg', '');
      expect(strippedSvgNs, `${relPath} must not reference external CDN URLs`).not.toMatch(
        externalUrlRegex,
      );
    }

    const egress = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(egress.blockedCount).toBe(0);
    expect(egress.blockedUrls).toEqual([]);
  });
});
