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

interface V12Fixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  harness: AgentHarness;
  daemon: DaemonServer;
  novaBotId: string;
  quillBotId: string;
  slot1Id: string;
  slot2Id: string;
  historyThreadId: string;
  quillHistoryThreadId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startV12Daemon(): Promise<V12Fixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-v12-e2e-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
  const mockProvider = new MockModelProvider();
  const mockContainer = new MockContainerRuntime();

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
    execute: async (args) => JSON.stringify({ ok: true, deliveredTo: args.to }),
  };

  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: mockContainer,
    tools: [sendEmailTool],
  });

  // Nova: slots 1 and 2 populated; slots 3, 4, 5 empty initially; 1 archived history thread
  const novaBot = harness.createBot({
    name: 'Nova',
    job: 'Workspace lead',
    instructions: 'Keep replies concise.',
    avatar: 'cobalt:toad',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'ask_first',
    allowSendAsUser: false,
    computerEnabled: false,
  });

  const slot1 = harness.createThread({
    title: 'Morning Inbox',
    primaryBotId: novaBot.id,
    kind: 'direct',
    workspaceSlot: 1,
    isActiveTab: true,
  });
  mockProvider.enqueueTurn({ content: 'Top message reply in Slot 1.' });
  const r1 = await harness.sendUserMessage(slot1.id, 'First message in Slot 1');
  await r1.runHandle.done;
  for (let i = 2; i <= 14; i += 1) {
    mockProvider.enqueueTurn({
      content: `Slot 1 long reply ${i} with extra lines.\n\nSecond paragraph ${i}.`,
    });
    const r = await harness.sendUserMessage(slot1.id, `Slot 1 turn ${i}`);
    await r.runHandle.done;
  }

  const slot2 = harness.createThread({
    title: 'Research Notes',
    primaryBotId: novaBot.id,
    kind: 'direct',
    workspaceSlot: 2,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Research baseline loaded.' });
  const r2 = await harness.sendUserMessage(slot2.id, 'Start research notes');
  await r2.runHandle.done;

  const historyThread = harness.createThread({
    title: 'Archived Quarterly',
    primaryBotId: novaBot.id,
    kind: 'direct',
    workspaceSlot: null,
    tabOpen: false,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Quarterly archive reply with novaArchiveNeedle.' });
  const rHist = await harness.sendUserMessage(historyThread.id, 'Save quarterly archive');
  await rHist.runHandle.done;

  // Quill: all 5 slots full + 1 history thread for cross-bot Ctrl+K Replace-Slot test
  const quillBot = harness.createBot({
    name: 'Quill',
    job: 'Editorial assistant',
    instructions: 'Write clearly.',
    avatar: 'berry:cat-playing',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: false,
  });

  for (let s = 1; s <= 5; s += 1) {
    const t = harness.createThread({
      title: `Quill Slot ${s}`,
      primaryBotId: quillBot.id,
      kind: 'direct',
      workspaceSlot: s,
      isActiveTab: s === 1,
    });
    mockProvider.enqueueTurn({ content: `Quill reply in slot ${s}.` });
    const rs = await harness.sendUserMessage(t.id, `Quill prompt ${s}`);
    await rs.runHandle.done;
  }

  const quillHist = harness.createThread({
    title: 'Quill Secret Archive',
    primaryBotId: quillBot.id,
    kind: 'direct',
    workspaceSlot: null,
    tabOpen: false,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Archive contains quillFullReplaceToken for search.' });
  const rqHist = await harness.sendUserMessage(quillHist.id, 'Archive prompt on Quill');
  await rqHist.runHandle.done;

  const daemon = new DaemonServer({ harness, dataDir: tmpDir });
  const addr = await daemon.start();

  return {
    tmpDir,
    mockProvider,
    harness,
    daemon,
    novaBotId: novaBot.id,
    quillBotId: quillBot.id,
    slot1Id: slot1.id,
    slot2Id: slot2.id,
    historyThreadId: historyThread.id,
    quillHistoryThreadId: quillHist.id,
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

test.describe('T-15 Minimal 5-Slot Workspace Indicator Pill', () => {
  let fixture: V12Fixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startV12Daemon();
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

  test('1. Layout, background behind floating pill, no overlap over messages, 5 slots & a11y hit targets', async () => {
    // Tab strip and + button are completely removed
    await expect(page.getByTestId('chat-tab-bar')).toHaveCount(0);
    await expect(page.getByTestId('new-chat-tab-btn')).toHaveCount(0);
    await expect(page.getByTestId('workspace-indicator-pill')).toBeVisible();
    await expect(page.getByTestId('workspace-history-btn')).toBeVisible();

    // Set a global background preset and verify chat-stage & background begin directly below .chat-header-bar
    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-appearance').click();
    await page.getByTestId('bg-preset-dots').click();
    await page.getByTestId('settings-close-btn').click();

    await expect(page.getByTestId('chat-bg-layer')).toHaveAttribute('data-bg-kind', 'preset');

    const geometry = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.chat-header-bar')!.getBoundingClientRect();
      const headerPill = document
        .querySelector<HTMLElement>('[data-testid="chat-header-pill"]')!
        .getBoundingClientRect();
      const stage = document.querySelector<HTMLElement>('.chat-stage')!.getBoundingClientRect();
      const bgLayer = document
        .querySelector<HTMLElement>('[data-testid="chat-bg-layer"]')!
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
      const slots = [1, 2, 3, 4, 5].map((s) => {
        const el = document.querySelector<HTMLElement>(`[data-testid="workspace-slot-${s}"]`)!;
        const r = el.getBoundingClientRect();
        return {
          slot: s,
          width: r.width,
          height: r.height,
          ariaLabel: el.getAttribute('aria-label') ?? '',
        };
      });

      const pillStyle = getComputedStyle(
        document.querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!,
      );
      return {
        headerBottom: header.bottom,
        headerPillCenterX: (headerPill.left + headerPill.right) / 2,
        stageTop: stage.top,
        bgTop: bgLayer.top,
        wsPillTop: wsPill.top,
        wsPillBottom: wsPill.bottom,
        wsPillCenterX: (wsPill.left + wsPill.right) / 2,
        histWidth: histBtn.width,
        histHeight: histBtn.height,
        chatScrollTop: chatScroll.top,
        slots,
        pillBackdropFilter: pillStyle.backdropFilter,
        pillBg: pillStyle.backgroundColor,
      };
    });

    expect(Math.abs(geometry.stageTop - geometry.headerBottom)).toBeLessThanOrEqual(2);
    expect(Math.abs(geometry.bgTop - geometry.stageTop)).toBeLessThanOrEqual(1);
    expect(geometry.wsPillTop).toBeGreaterThanOrEqual(geometry.stageTop);
    expect(geometry.chatScrollTop).toBeGreaterThanOrEqual(geometry.wsPillBottom);
    expect(Math.abs(geometry.wsPillCenterX - geometry.headerPillCenterX)).toBeLessThanOrEqual(5);
    expect(geometry.pillBackdropFilter === 'none' || geometry.pillBackdropFilter === '').toBe(true);
    expect(geometry.pillBg).not.toBe('rgba(0, 0, 0, 0)');

    for (const s of geometry.slots) {
      expect(s.width).toBeGreaterThanOrEqual(24);
      expect(s.height).toBeGreaterThanOrEqual(24);
      expect(s.ariaLabel).toContain(`Workspace ${s.slot}:`);
    }
    expect(geometry.histWidth).toBeGreaterThanOrEqual(24);
    expect(geometry.histHeight).toBeGreaterThanOrEqual(24);

    // Scroll to the very top of Slot 1's long conversation and ensure top message never sits under the floating pill
    await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!;
      sc.scrollTop = 0;
    });
    const topOverlap = await page.evaluate(() => {
      const wsPill = document
        .querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!
        .getBoundingClientRect();
      const firstMsg = document.querySelector<HTMLElement>('.msg-user-wrap')!.getBoundingClientRect();
      return {
        wsPillBottom: wsPill.bottom,
        firstMsgTop: firstMsg.top,
      };
    });
    expect(topOverlap.firstMsgTop).toBeGreaterThanOrEqual(topOverlap.wsPillBottom);

    // Check slot visual states: 1 active square, 2 bright used, 3..5 dim empty
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-1').locator('.workspace-slot-active-sq')).toBeVisible();
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-used', 'true');
    await expect(page.getByTestId('workspace-slot-2').locator('.workspace-slot-num.used')).toHaveText('2');
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-used', 'false');
    await expect(page.getByTestId('workspace-slot-3').locator('.workspace-slot-num.empty')).toHaveText('3');

    const emptyOpacity = await page.evaluate(() =>
      Number(
        getComputedStyle(
          document.querySelector<HTMLElement>('[data-testid="workspace-slot-3"] .workspace-slot-num.empty')!,
        ).opacity,
      ),
    );
    expect(emptyOpacity).toBeLessThan(0.8);

    // Reset global background back to none
    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-appearance').click();
    await page.getByTestId('bg-reset-btn').click();
    await page.getByTestId('settings-close-btn').click();
  });

  test('2. Shortcuts (Ctrl+1..5), click empty slot, wheel cycling without junk DB threads, composer-on-empty-slot, per-slot draft & scroll', async () => {
    // Scroll Slot 1 to a mid-position and type a draft
    await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!;
      sc.scrollTop = 140;
    });
    const composer = page.getByTestId('composer-input');
    await composer.fill('Draft saved for slot 1');

    // Ctrl+2 jumps to Slot 2 directly even from inside composer textarea
    await composer.press('Control+2');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('chat-stream')).toContainText('Research baseline loaded.');
    await expect(composer).toHaveValue('');
    await composer.fill('Draft saved for slot 2');

    // Switch back via Ctrl+1 -> Slot 1 restores exact draft AND exact scrollTop!
    await composer.press('Control+1');
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await expect(composer).toHaveValue('Draft saved for slot 1');
    const restoredScrollTop = await page.evaluate(
      () => document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!.scrollTop,
    );
    expect(Math.abs(restoredScrollTop - 140)).toBeLessThanOrEqual(8);

    // Wheel cycling over the pill: 1 -> 2 -> 3 -> 4 -> 5 -> 1 -> 5 without creating junk DB threads
    const threadCountBeforeWheel = fixture.harness.listThreads(fixture.novaBotId).length;
    const pillBox = (await page.getByTestId('workspace-indicator-pill').boundingBox())!;
    await page.mouse.move(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2);

    await page.mouse.wheel(0, 100);
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await page.mouse.wheel(0, 100);
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-used', 'false');
    await expect(page.getByTestId('empty-slot-state')).toBeVisible();
    await page.mouse.wheel(0, 100);
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-active', 'true');
    await page.mouse.wheel(0, 100);
    await expect(page.getByTestId('workspace-slot-5')).toHaveAttribute('data-slot-active', 'true');
    await page.mouse.wheel(0, 100);
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await page.mouse.wheel(0, -100);
    await expect(page.getByTestId('workspace-slot-5')).toHaveAttribute('data-slot-active', 'true');

    // Zero junk threads created while wheeling across empty slots 3, 4, 5!
    expect(fixture.harness.listThreads(fixture.novaBotId).length).toBe(threadCountBeforeWheel);

    // Typing in composer while parked on empty Slot 5 seamlessly creates a thread in Slot 5 and sends!
    fixture.mockProvider.enqueueTurn({ content: 'Created slot 5 thread on send.' });
    await composer.fill('Hello from wheel-parked slot 5');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText('Created slot 5 thread on send.');
    await expect(page.getByTestId('workspace-slot-5')).toHaveAttribute('data-slot-used', 'true');

    // Clicking empty Slot 3 starts a new chat there immediately
    await page.getByTestId('workspace-slot-3').click();
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-used', 'true');

    // Ctrl+4 jumps to empty Slot 4 and starts a new chat there immediately
    await page.keyboard.press('Control+4');
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-used', 'true');

    // Verify Slot 2 draft is still preserved
    await page.keyboard.press('Control+2');
    await expect(composer).toHaveValue('Draft saved for slot 2');
    await composer.fill('');
  });

  test('3. Working pulse, shape-distinct Unread (circle) vs Needs-You (diamond), reduced motion, hover/focus tooltip', async () => {
    // 3a. Background working pulse on Slot 3 while viewing Slot 1
    await page.getByTestId('workspace-slot-3').click();
    fixture.mockProvider.enqueueTurn({ content: 'Background slot 3 finished!', delayMs: 1400 });
    await page.getByTestId('composer-input').fill('Run background task in slot 3');
    await page.getByTestId('composer-input').press('Enter');

    await page.getByTestId('workspace-slot-1').click();
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-status', 'working');

    const workingAnim = await page.evaluate(
      () =>
        getComputedStyle(document.querySelector<HTMLElement>('[data-testid="workspace-slot-3"]')!)
          .animationName,
    );
    expect(workingAnim).toContain('sanctumPulse');

    // Verify prefers-reduced-motion disables pulse animation cleanly
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reducedAnim = await page.evaluate(
      () =>
        getComputedStyle(document.querySelector<HTMLElement>('[data-testid="workspace-slot-3"]')!)
          .animationName,
    );
    expect(reducedAnim).toBe('none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Wait for Slot 3 run to finish -> because Slot 1 is active, Slot 3 shows Unread (circle)!
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-status', 'unread', {
      timeout: 5000,
    });
    const unreadBadge = page.getByTestId('workspace-slot-badge-3');
    await expect(unreadBadge).toBeVisible();
    await expect(unreadBadge).toHaveAttribute('data-badge-shape', 'circle');

    // 3b. Needs-You (diamond) on Slot 4 when approval is requested in background
    await page.getByTestId('workspace-slot-4').click();
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_ws_approval',
            name: 'send_email',
            arguments: { to: 'team@example.com', subject: 'Ping', body: 'Hello' },
          },
        ],
      },
      { content: 'Sent after approval.' },
    ]);
    await page.getByTestId('composer-input').fill('Send email from slot 4');
    await page.getByTestId('composer-input').press('Enter');
    await expect(page.getByTestId('approval-approve-btn')).toBeVisible();

    // Switch back to Slot 1 -> Slot 4 displays amber rotated diamond (needs_you), distinct from Slot 3's circle (unread)
    await page.getByTestId('workspace-slot-1').click();
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute(
      'data-slot-status',
      'needs_you',
    );
    const needsYouBadge = page.getByTestId('workspace-slot-badge-4');
    await expect(needsYouBadge).toBeVisible();
    await expect(needsYouBadge).toHaveAttribute('data-badge-shape', 'diamond');

    // Verify hover & keyboard focus tooltip shows title + status
    await page.getByTestId('workspace-slot-4').hover();
    const tooltip = page.getByTestId('workspace-slot-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('Waiting for you');

    await page.getByTestId('workspace-slot-3').focus();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('Unread reply');

    // Clicking Slot 3 clears unread marker
    await page.getByTestId('workspace-slot-3').click();
    await expect(page.getByTestId('workspace-slot-badge-3')).toHaveCount(0);
    await expect(page.getByTestId('chat-stream')).toContainText('Background slot 3 finished!');

    // Resolve Slot 4 approval so Nova finishes cleanly
    await page.getByTestId('workspace-slot-4').click();
    await page.getByTestId('approval-approve-btn').click();
    await expect(page.getByTestId('chat-stream')).toContainText('Sent after approval.');
  });

  test('4. Context menu (right-click & Shift+F10): Rename, Clear slot, Delete chat + History & SlotReplaceModal (History & Ctrl+K)', async () => {
    // 4a. Activate Slot 2, right-click Slot 2 -> Rename (and verify Ctrl+1 is ignored while rename input is open)
    await page.getByTestId('workspace-slot-2').click();
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await page.getByTestId('workspace-slot-2').click({ button: 'right' });
    await expect(page.getByTestId('workspace-slot-menu')).toBeVisible();
    await page.getByTestId('workspace-slot-rename-2').click();

    const renameInput = page.getByTestId('workspace-rename-input');
    await expect(renameInput).toBeVisible();
    await renameInput.fill('Renamed Notes');
    await renameInput.press('Control+1');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await renameInput.press('Enter');

    await page.getByTestId('workspace-slot-2').hover();
    await expect(page.getByTestId('workspace-slot-tooltip')).toContainText('Renamed Notes');

    // 4b. All 5 slots on Nova are currently occupied (1..5). Open History -> click Archived Quarterly -> SlotReplaceModal!
    await page.getByTestId('workspace-history-btn').click();
    await expect(page.getByTestId('workspace-history-popover')).toBeVisible();
    await page.getByTestId(`history-thread-${fixture.historyThreadId}`).click();

    const replaceModal = page.getByTestId('slot-replace-modal');
    await expect(replaceModal).toBeVisible();
    await expect(replaceModal).toContainText('Choose a workspace slot to replace');
    await expect(replaceModal).toContainText('Renamed Notes');

    // Replace Slot 2 -> Renamed Notes moves safely to History without losing any messages
    await page.getByTestId('replace-slot-option-2').click();
    await expect(replaceModal).toHaveCount(0);
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('chat-stream')).toContainText('novaArchiveNeedle');

    // Confirm Renamed Notes is now in History popover
    await page.getByTestId('workspace-history-btn').click();
    await expect(page.getByTestId(`history-thread-${fixture.slot2Id}`)).toContainText('Renamed Notes');
    await page.keyboard.press('Escape');

    // 4c. Shift+F10 on Slot 5 -> Clear slot (moves to History, leaves Slot 5 empty)
    await page.getByTestId('workspace-slot-5').focus();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByTestId('workspace-slot-menu')).toBeVisible();
    await page.getByTestId('workspace-slot-clear-5').click();
    await expect(page.getByTestId('workspace-slot-5')).toHaveAttribute('data-slot-used', 'false');

    // 4d. Delete a chat from Slot 4 context menu with confirmation
    await page.getByTestId('workspace-slot-4').click({ button: 'right' });
    await page.getByTestId('workspace-slot-delete-4').click();
    const delModal = page.getByTestId('confirm-delete-tab-modal');
    await expect(delModal).toBeVisible();
    await expect(page.getByTestId('confirm-delete-loss-summary')).toContainText('message(s)');
    await page.getByTestId('confirm-delete-confirm-btn').click();
    await expect(delModal).toHaveCount(0);
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-used', 'false');

    // 4e. Ctrl+K Search result for Quill's History thread when all 5 Quill slots are full -> opens SlotReplaceModal!
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('universal-search-modal')).toBeVisible();
    await page.getByTestId('universal-search-input').fill('quillFullReplaceToken');
    const searchResult = page.locator('[data-testid^="search-result-"]').first();
    await expect(searchResult).toBeVisible();
    await searchResult.click();

    await expect(replaceModal).toBeVisible();
    await expect(replaceModal).toContainText('Quill Slot 3');
    await page.getByTestId('replace-slot-option-3').click();
    await expect(replaceModal).toHaveCount(0);

    await expect(page.getByTestId('chat-header-pill')).toContainText('Quill');
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('chat-stream')).toContainText('quillFullReplaceToken');
    await expect(page.locator('.msg-search-highlight')).toBeVisible();

    // 4f. Reload persistence: active slot 3 on Quill (and active slot 2 on Nova) persist across reload!
    await page.reload();
    await expect(page.locator('[data-bot-name="Quill"]')).toBeVisible();
    await page.locator('[data-bot-name="Quill"]').click();
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('chat-stream')).toContainText('quillFullReplaceToken');

    await page.locator('[data-bot-name="Nova"]').click();
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('chat-stream')).toContainText('novaArchiveNeedle');
  });

  test('5. Minimum window size (820x580), right panel overlay clearance, Light/Dark & zero outbound egress', async () => {
    await page.setViewportSize({ width: 820, height: 580 });
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();

    const narrowGeo = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('[data-testid="right-panel"]')!.getBoundingClientRect();
      const wsPill = document
        .querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!
        .getBoundingClientRect();
      const histBtn = document
        .querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!
        .getBoundingClientRect();
      const headerPill = document
        .querySelector<HTMLElement>('[data-testid="chat-header-pill"]')!
        .getBoundingClientRect();
      return {
        panelLeft: panel.left,
        wsPillRight: wsPill.right,
        histRight: histBtn.right,
        headerBottom: headerPill.bottom,
        wsPillTop: wsPill.top,
        wsPillBottom: wsPill.bottom,
        headerRight: headerPill.right,
        winControlsLeft: window.innerWidth - 140,
      };
    });

    expect(narrowGeo.wsPillRight).toBeLessThanOrEqual(narrowGeo.panelLeft);
    expect(narrowGeo.histRight).toBeLessThanOrEqual(narrowGeo.panelLeft);
    expect(narrowGeo.wsPillTop).toBeGreaterThan(narrowGeo.headerBottom);
    expect(narrowGeo.headerRight).toBeLessThanOrEqual(narrowGeo.panelLeft);

    await page.getByTestId('panel-close-btn').click();
    await page.setViewportSize({ width: 1200, height: 780 });

    // Light/Dark toggle renders cleanly
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    // Zero outbound non-localhost requests
    const egress = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(egress.blockedCount).toBe(0);
    expect(egress.blockedUrls).toEqual([]);
  });
});
