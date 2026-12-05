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

interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function rectsIntersect(a: RectBox, b: RectBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

interface AdversarialFixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  harness: AgentHarness;
  daemon: DaemonServer;
  novaBotId: string;
  quillBotId: string;
  novaSlot1Id: string;
  novaHistoryId: string;
  quillSlotIds: Record<number, string>;
  quillHistoryAlphaId: string;
  quillHistoryBetaId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startAdversarialDaemon(): Promise<AdversarialFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t15-adv-e2e-'));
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

  // Bot A (Nova): Slot 1 has 20 messages (10 turns), Slots 2..5 empty initially, plus 1 History thread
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

  const novaSlot1 = harness.createThread({
    title: 'Long Thread Slot 1',
    primaryBotId: novaBot.id,
    kind: 'direct',
    workspaceSlot: 1,
    isActiveTab: true,
  });

  for (let i = 1; i <= 10; i += 1) {
    const prompt =
      i === 1
        ? 'First turn with advJumpTopNeedle for top jump check.'
        : i === 6
          ? 'Middle turn with advJumpMidNeedle for mid jump check.'
          : `Nova slot 1 turn ${i} prompt.`;
    const reply =
      i === 1
        ? 'Top reply line 1.\n\nTop reply paragraph 2.'
        : `Long reply ${i} with enough vertical spacing.\n\nDetails for turn ${i}.`;
    mockProvider.enqueueTurn({ content: reply });
    const r = await harness.sendUserMessage(novaSlot1.id, prompt);
    await r.runHandle.done;
  }

  const novaHist = harness.createThread({
    title: 'Nova Archived Q1',
    primaryBotId: novaBot.id,
    kind: 'direct',
    workspaceSlot: null,
    tabOpen: false,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Archived reply with novaHistAdvNeedle.' });
  const rNovaHist = await harness.sendUserMessage(novaHist.id, 'Archive prompt for Nova');
  await rNovaHist.runHandle.done;

  // Bot B (Quill): all 5 slots full + 2 History threads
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

  const quillSlotIds: Record<number, string> = {};
  for (let s = 1; s <= 5; s += 1) {
    const t = harness.createThread({
      title: `Quill Slot ${s}`,
      primaryBotId: quillBot.id,
      kind: 'direct',
      workspaceSlot: s,
      isActiveTab: s === 1,
    });
    quillSlotIds[s] = t.id;
    mockProvider.enqueueTurn({ content: `Quill reply in slot ${s} preserved.` });
    const rs = await harness.sendUserMessage(t.id, `Quill prompt ${s}`);
    await rs.runHandle.done;
  }

  const quillAlpha = harness.createThread({
    title: 'Quill Archive Alpha',
    primaryBotId: quillBot.id,
    kind: 'direct',
    workspaceSlot: null,
    tabOpen: false,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Alpha archive reply with quillArchiveAlphaNeedle.' });
  const rAlpha = await harness.sendUserMessage(quillAlpha.id, 'Alpha archive prompt');
  await rAlpha.runHandle.done;

  const quillBeta = harness.createThread({
    title: 'Quill Archive Beta',
    primaryBotId: quillBot.id,
    kind: 'direct',
    workspaceSlot: null,
    tabOpen: false,
    isActiveTab: false,
  });
  mockProvider.enqueueTurn({ content: 'Beta archive reply with quillArchiveBetaNeedle.' });
  const rBeta = await harness.sendUserMessage(quillBeta.id, 'Beta archive prompt');
  await rBeta.runHandle.done;

  const daemon = new DaemonServer({ harness, dataDir: tmpDir });
  const addr = await daemon.start();

  return {
    tmpDir,
    mockProvider,
    harness,
    daemon,
    novaBotId: novaBot.id,
    quillBotId: quillBot.id,
    novaSlot1Id: novaSlot1.id,
    novaHistoryId: novaHist.id,
    quillSlotIds,
    quillHistoryAlphaId: quillAlpha.id,
    quillHistoryBetaId: quillBeta.id,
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

async function launchElectron(fixture: AdversarialFixture): Promise<{
  app: ElectronApplication;
  page: Page;
}> {
  const app = await electron.launch({
    args: [electronMainEntry],
    env: {
      ...process.env,
      SANCTUM_DAEMON_URL: fixture.httpUrl,
      SANCTUM_DAEMON_PIPE: fixture.pipePath,
      SANCTUM_DAEMON_TOKEN: fixture.bearerToken,
      SANCTUM_TEST_MODE: '1',
    },
  });
  const page = await getMainWindow(app);
  await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();
  return { app, page };
}

test.describe('T-15 Adversarial Edge-Case Audit', () => {
  let fixture: AdversarialFixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startAdversarialDaemon();
    const launched = await launchElectron(fixture);
    electronApp = launched.app;
    page = launched.page;
  });

  test.afterAll(async () => {
    if (electronApp) {
      await electronApp.close();
    }
    if (fixture) {
      await fixture.cleanup();
    }
  });

  test('1-2. Tab row/+ completely removed, edge-to-edge background, and zero message overlap across 20-msg scroll & Ctrl+K jump', async () => {
    // 1. Confirm zero legacy tab elements
    await expect(page.locator('.chat-tab-bar')).toHaveCount(0);
    await expect(page.locator('.chat-tab')).toHaveCount(0);
    await expect(page.getByTestId('chat-tab-bar')).toHaveCount(0);
    await expect(page.getByTestId('new-chat-tab-btn')).toHaveCount(0);

    // Pre-existing idle background slots must NOT display false unread badges on initial launch/SSE replay
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-status', 'idle');
    await expect(page.getByTestId('workspace-slot-badge-2')).toHaveCount(0);
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-status', 'idle');
    await expect(page.getByTestId('workspace-slot-badge-3')).toHaveCount(0);
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-status', 'idle');
    await expect(page.getByTestId('workspace-slot-badge-4')).toHaveCount(0);

    // Enable preset background to verify edge-to-edge fill behind pill
    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-appearance').click();
    await page.getByTestId('bg-preset-dots').click();
    await page.getByTestId('settings-close-btn').click();

    const layout = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.chat-header-bar')!.getBoundingClientRect();
      const stage = document.querySelector<HTMLElement>('.chat-stage')!.getBoundingClientRect();
      const bg = document.querySelector<HTMLElement>('[data-testid="chat-bg-layer"]')!.getBoundingClientRect();
      const wsPill = document
        .querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!
        .getBoundingClientRect();
      const histBtn = document
        .querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!
        .getBoundingClientRect();
      const scroll = document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!;
      const scrollRect = scroll.getBoundingClientRect();
      const msgCount = document.querySelectorAll('.msg-user-wrap, [data-testid="bot-message"]').length;
      return {
        headerBottom: header.bottom,
        stage: { left: stage.left, top: stage.top, right: stage.right, bottom: stage.bottom },
        bg: { left: bg.left, top: bg.top, right: bg.right, bottom: bg.bottom },
        wsPill: {
          left: wsPill.left,
          top: wsPill.top,
          right: wsPill.right,
          bottom: wsPill.bottom,
        },
        histBtn: {
          left: histBtn.left,
          top: histBtn.top,
          right: histBtn.right,
          bottom: histBtn.bottom,
        },
        scrollTopEdge: scrollRect.top,
        scrollHeight: scroll.scrollHeight,
        clientHeight: scroll.clientHeight,
        msgCount,
      };
    });

    expect(layout.msgCount).toBe(20);
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight + 250);
    expect(Math.abs(layout.stage.top - layout.headerBottom)).toBeLessThanOrEqual(2);
    expect(Math.abs(layout.bg.left - layout.stage.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.bg.right - layout.stage.right)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.bg.top - layout.stage.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.bg.bottom - layout.stage.bottom)).toBeLessThanOrEqual(1);
    expect(layout.wsPill.top).toBeGreaterThanOrEqual(layout.stage.top);
    expect(layout.scrollTopEdge).toBeGreaterThanOrEqual(layout.wsPill.bottom);
    expect(layout.scrollTopEdge).toBeGreaterThanOrEqual(layout.histBtn.bottom);

    const assertNoMessageOverlap = async (mode: 'top' | 'mid') => {
      const check = await page.evaluate((m) => {
        const scroll = document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!;
        const scrollRect = scroll.getBoundingClientRect();
        const wsPill = document
          .querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!
          .getBoundingClientRect();
        const histBtn = document
          .querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!
          .getBoundingClientRect();
        const msgs = Array.from(
          document.querySelectorAll<HTMLElement>('.msg-user-wrap, [data-testid="bot-message"]'),
        );
        const overlaps: Array<{ idx: number; box: RectBox }> = [];
        for (let idx = 0; idx < msgs.length; idx += 1) {
          const r = msgs[idx]!.getBoundingClientRect();
          // Visible clipped portion inside overflow-y:auto scroll container
          const visTop = Math.max(r.top, scrollRect.top);
          const visBottom = Math.min(r.bottom, scrollRect.bottom);
          if (visBottom <= visTop) continue;
          const visibleBox: RectBox = {
            left: r.left,
            top: visTop,
            right: r.right,
            bottom: visBottom,
            width: r.width,
            height: visBottom - visTop,
          };
          const pillBox: RectBox = {
            left: wsPill.left,
            top: wsPill.top,
            right: wsPill.right,
            bottom: wsPill.bottom,
            width: wsPill.width,
            height: wsPill.height,
          };
          const histBox: RectBox = {
            left: histBtn.left,
            top: histBtn.top,
            right: histBtn.right,
            bottom: histBtn.bottom,
            width: histBtn.width,
            height: histBtn.height,
          };
          const hitPill =
            visibleBox.left < pillBox.right &&
            visibleBox.right > pillBox.left &&
            visibleBox.top < pillBox.bottom &&
            visibleBox.bottom > pillBox.top;
          const hitHist =
            visibleBox.left < histBox.right &&
            visibleBox.right > histBox.left &&
            visibleBox.top < histBox.bottom &&
            visibleBox.bottom > histBox.top;
          if (hitPill || hitHist || (m === 'top' && r.top < wsPill.bottom)) {
            overlaps.push({ idx, box: visibleBox });
          }
        }
        return {
          scrollTop: scroll.scrollTop,
          firstMsgTop: msgs[0]!.getBoundingClientRect().top,
          wsPillBottom: wsPill.bottom,
          histBtnBottom: histBtn.bottom,
          overlaps,
        };
      }, mode);
      expect(check.overlaps).toEqual([]);
      if (mode === 'top') {
        expect(check.scrollTop).toBe(0);
        expect(check.firstMsgTop).toBeGreaterThanOrEqual(check.wsPillBottom);
        expect(check.firstMsgTop).toBeGreaterThanOrEqual(check.histBtnBottom);
      }
    };

    // Scroll all the way to top (scrollTop = 0)
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!.scrollTop = 0;
    });
    await assertNoMessageOverlap('top');

    // Scroll mid-thread
    await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!;
      sc.scrollTop = Math.floor((sc.scrollHeight - sc.clientHeight) / 2);
    });
    await assertNoMessageOverlap('mid');

    // Jump via Ctrl+K to FIRST message (advJumpTopNeedle) and verify jumped message never covered
    await page.keyboard.press('Control+k');
    await page.getByTestId('universal-search-input').fill('advJumpTopNeedle');
    await page.locator('[data-testid^="search-result-"]').first().click();
    await expect(page.locator('.msg-search-highlight')).toContainText('advJumpTopNeedle');
    const topJumpBox = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('.msg-search-highlight')!.getBoundingClientRect();
      const wsPill = document
        .querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!
        .getBoundingClientRect();
      const histBtn = document
        .querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!
        .getBoundingClientRect();
      return {
        el: { left: el.left, top: el.top, right: el.right, bottom: el.bottom, width: el.width, height: el.height },
        wsPill: { left: wsPill.left, top: wsPill.top, right: wsPill.right, bottom: wsPill.bottom, width: wsPill.width, height: wsPill.height },
        histBtn: { left: histBtn.left, top: histBtn.top, right: histBtn.right, bottom: histBtn.bottom, width: histBtn.width, height: histBtn.height },
      };
    });
    expect(rectsIntersect(topJumpBox.el, topJumpBox.wsPill)).toBe(false);
    expect(rectsIntersect(topJumpBox.el, topJumpBox.histBtn)).toBe(false);
    expect(topJumpBox.el.top).toBeGreaterThanOrEqual(topJumpBox.wsPill.bottom);

    // Jump via Ctrl+K to MID message (advJumpMidNeedle) and verify jumped message never covered
    await page.keyboard.press('Control+k');
    await page.getByTestId('universal-search-input').fill('advJumpMidNeedle');
    await page.locator('[data-testid^="search-result-"]').first().click();
    await expect(page.locator('.msg-search-highlight')).toContainText('advJumpMidNeedle');
    const midJumpBox = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('.msg-search-highlight')!.getBoundingClientRect();
      const wsPill = document
        .querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!
        .getBoundingClientRect();
      const histBtn = document
        .querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!
        .getBoundingClientRect();
      return {
        el: { left: el.left, top: el.top, right: el.right, bottom: el.bottom, width: el.width, height: el.height },
        wsPill: { left: wsPill.left, top: wsPill.top, right: wsPill.right, bottom: wsPill.bottom, width: wsPill.width, height: wsPill.height },
        histBtn: { left: histBtn.left, top: histBtn.top, right: histBtn.right, bottom: histBtn.bottom, width: histBtn.width, height: histBtn.height },
      };
    });
    expect(rectsIntersect(midJumpBox.el, midJumpBox.wsPill)).toBe(false);
    expect(rectsIntersect(midJumpBox.el, midJumpBox.histBtn)).toBe(false);

    // Reset background
    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-appearance').click();
    await page.getByTestId('bg-reset-btn').click();
    await page.getByTestId('settings-close-btn').click();
  });

  test('3-4. Wheel cycling over pill (no junk DB threads), send while parked on empty Slot 4, and per-slot scroll & draft restore', async () => {
    // Ensure Slots 2, 3, 4, 5 on Nova are empty before wheel test
    for (const s of [2, 3, 4, 5]) {
      await expect(page.getByTestId(`workspace-slot-${s}`)).toHaveAttribute('data-slot-used', 'false');
    }
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');

    const initialThreads = fixture.harness.listThreads(fixture.novaBotId).length;
    const pillBox = (await page.getByTestId('workspace-indicator-pill').boundingBox())!;
    await page.mouse.move(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2);

    // Wheel down 3 times: 1 -> 2 -> 3 -> 4
    await page.mouse.wheel(0, 120);
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await page.mouse.wheel(0, 120);
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');
    await page.mouse.wheel(0, 120);
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-active', 'true');

    // No blank Chat 2 / Chat 3 threads created in SQLite while passing through!
    const afterWheelThreads = fixture.harness.listThreads(fixture.novaBotId);
    expect(afterWheelThreads.length).toBe(initialThreads);
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-used', 'false');
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-used', 'false');
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-used', 'false');

    // Send prompt while parked on empty Slot 4 -> creates thread in Slot 4 and sends cleanly
    const composer = page.getByTestId('composer-input');
    fixture.mockProvider.enqueueTurn({ content: 'Reply in parked slot 4 with slot4DeleteNeedle.' });
    await composer.fill('Prompt parked on slot 4');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText('slot4DeleteNeedle');
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-used', 'true');

    // Return to Slot 1 (tall 20-message thread), scroll to scrollTop = 180
    await page.keyboard.press('Control+1');
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!;
      sc.scrollTop = 180;
      sc.dispatchEvent(new Event('scroll'));
    });

    // Switch to Slot 2 via Ctrl+2, type "slot 2 draft"
    await page.keyboard.press('Control+2');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-used', 'true');
    await composer.fill('slot 2 draft');

    // Switch back to Slot 1 via Ctrl+1 -> verify scrollTop restores near 180 (and stays after async fetch)
    await page.keyboard.press('Control+1');
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await page.waitForTimeout(200);
    const restoredScroll = await page.evaluate(
      () => document.querySelector<HTMLElement>('[data-testid="chat-stream"]')!.scrollTop,
    );
    expect(Math.abs(restoredScroll - 180)).toBeLessThanOrEqual(8);

    // Switch back to Slot 2 -> verify "slot 2 draft" restores
    await page.keyboard.press('Control+2');
    await expect(composer).toHaveValue('slot 2 draft');
    await composer.fill('');

    // Give Slot 2 some messages so later Clear/Delete tests have real messages to count
    fixture.mockProvider.enqueueTurn({ content: 'Slot 2 reply for clear/rename test.' });
    await composer.fill('Slot 2 initial message');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText('Slot 2 reply for clear/rename test.');
  });

  test('5. Ctrl+1..5 works inside composer-input and is blocked when any modal or inline rename input is open', async () => {
    const composer = page.getByTestId('composer-input');
    await composer.focus();
    await composer.press('Control+1');
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await composer.press('Control+2');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');

    // 5a. Settings modal blocks Ctrl+1
    await page.getByTestId('open-settings-btn').click();
    await expect(page.getByTestId('settings-modal')).toBeVisible();
    await page.keyboard.press('Control+1');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await page.getByTestId('settings-close-btn').click();

    // 5b. Ctrl+K Search modal blocks Ctrl+1
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('universal-search-modal')).toBeVisible();
    await page.keyboard.press('Control+1');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await page.keyboard.press('Escape');

    // 5c. ConfirmDeleteModal blocks Ctrl+1
    await page.getByTestId('workspace-slot-2').click({ button: 'right' });
    await page.getByTestId('workspace-slot-delete-2').click();
    await expect(page.getByTestId('confirm-delete-tab-modal')).toBeVisible();
    await page.keyboard.press('Control+1');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await page.getByTestId('confirm-delete-cancel-btn').click();

    // 5d. CreateBotModal blocks Ctrl+1
    await page.getByTestId('new-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();
    await page.keyboard.press('Control+1');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await page.getByTestId('bot-modal').getByRole('button', { name: 'Close' }).click();

    // 5e. Inline slot rename input blocks Ctrl+1
    await page.getByTestId('workspace-slot-2').click({ button: 'right' });
    await page.getByTestId('workspace-slot-rename-2').click();
    await expect(page.getByTestId('workspace-rename-input')).toBeVisible();
    await page.getByTestId('workspace-rename-input').press('Control+1');
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');
    await page.getByTestId('workspace-rename-input').press('Escape');

    // 5f. SlotReplaceModal (on Quill where all 5 slots full) blocks Ctrl+2
    await page.locator('[data-bot-name="Quill"]').click();
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await page.getByTestId('workspace-history-btn').click();
    await page.getByTestId(`history-thread-${fixture.quillHistoryAlphaId}`).click();
    await expect(page.getByTestId('slot-replace-modal')).toBeVisible();
    await page.keyboard.press('Control+2');
    await expect(page.getByTestId('workspace-slot-1')).toHaveAttribute('data-slot-active', 'true');
    await page.getByTestId('slot-replace-cancel-btn').click();

    // Return to Nova
    await page.locator('[data-bot-name="Nova"]').click();
  });

  test('6. Context menu: Shift+F10 XSS rename escaping, Clear slot preserves messages, Delete cancel/confirm + FTS5 purge, right-click empty slot', async () => {
    const dialogs: string[] = [];
    const onDialog = (d: { message: () => string; dismiss: () => Promise<void> }) => {
      dialogs.push(d.message());
      void d.dismiss();
    };
    page.on('dialog', onDialog);

    try {
      // Shift+F10 on Slot 2 -> XSS payload rename
      const slot2ThreadId = await page.getByTestId('workspace-slot-2').getAttribute('data-thread-id');
      expect(slot2ThreadId).toBeTruthy();
      const slot2MsgsBefore = fixture.harness.listMessages(slot2ThreadId!).length;
      expect(slot2MsgsBefore).toBe(2);

      await page.getByTestId('workspace-slot-2').focus();
      await page.keyboard.press('Shift+F10');
      await expect(page.getByTestId('workspace-slot-menu')).toBeVisible();
      await page.getByTestId('workspace-slot-rename-2').click();

      const xssTitle = '<img src=x onerror=alert(1)>';
      const renameInput = page.getByTestId('workspace-rename-input');
      await renameInput.fill(xssTitle);
      await renameInput.press('Enter');

      await page.getByTestId('workspace-slot-2').hover();
      await expect(page.getByTestId('workspace-slot-tooltip')).toContainText(xssTitle);
      expect(dialogs).toEqual([]);
      await expect(page.locator('img[src="x"]')).toHaveCount(0);

      // Shift+F10 on Slot 2 -> Clear slot moves chat to History without losing any messages
      await page.getByTestId('workspace-slot-2').focus();
      await page.keyboard.press('Shift+F10');
      await expect(page.getByTestId('workspace-slot-menu')).toContainText(xssTitle);
      await page.getByTestId('workspace-slot-clear-2').click();
      await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-used', 'false');

      expect(fixture.harness.listMessages(slot2ThreadId!).length).toBe(slot2MsgsBefore);
      await page.getByTestId('workspace-history-btn').click();
      await expect(page.getByTestId(`history-thread-${slot2ThreadId!}`)).toContainText(xssTitle);
      expect(dialogs).toEqual([]);
      await expect(page.locator('img[src="x"]')).toHaveCount(0);
      await page.keyboard.press('Escape');

      // Delete Slot 4 via right-click: Cancel preserves chat & FTS5 search; Confirm deletes & purges FTS5
      const slot4ThreadId = await page.getByTestId('workspace-slot-4').getAttribute('data-thread-id');
      expect(slot4ThreadId).toBeTruthy();
      const slot4Msgs = fixture.harness.listMessages(slot4ThreadId!).length;
      expect(slot4Msgs).toBe(2);

      await page.getByTestId('workspace-slot-4').click({ button: 'right' });
      await page.getByTestId('workspace-slot-delete-4').click();
      const delModal = page.getByTestId('confirm-delete-tab-modal');
      await expect(delModal).toBeVisible();
      await expect(page.getByTestId('confirm-delete-loss-summary')).toContainText(`${slot4Msgs} message(s)`);

      // Cancel preserves Slot 4
      await page.getByTestId('confirm-delete-cancel-btn').click();
      await expect(delModal).toHaveCount(0);
      await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-used', 'true');
      expect(fixture.harness.listMessages(slot4ThreadId!).length).toBe(slot4Msgs);

      // Confirm deletes Slot 4 & purges from FTS5 search
      await page.getByTestId('workspace-slot-4').click({ button: 'right' });
      await page.getByTestId('workspace-slot-delete-4').click();
      await expect(page.getByTestId('confirm-delete-loss-summary')).toContainText(`${slot4Msgs} message(s)`);
      await page.getByTestId('confirm-delete-confirm-btn').click();
      await expect(delModal).toHaveCount(0);
      await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-used', 'false');

      await page.keyboard.press('Control+k');
      await page.getByTestId('universal-search-input').fill('slot4DeleteNeedle');
      await page.waitForTimeout(250);
      await expect(page.locator('[data-testid^="search-result-"]')).toHaveCount(0);
      await page.keyboard.press('Escape');

      // Right-click empty Slot 5 -> offers start action and does NOT offer delete/rename/clear
      await page.getByTestId('workspace-slot-5').click({ button: 'right' });
      await expect(page.getByTestId('workspace-slot-menu')).toBeVisible();
      await expect(page.getByTestId('workspace-slot-new-5')).toBeVisible();
      await expect(page.getByTestId('workspace-slot-delete-5')).toHaveCount(0);
      await expect(page.getByTestId('workspace-slot-rename-5')).toHaveCount(0);
      await expect(page.getByTestId('workspace-slot-clear-5')).toHaveCount(0);
      await page.keyboard.press('Escape');
    } finally {
      page.off('dialog', onDialog);
    }
  });

  test('7. Working pulse, reducedMotion disables animation while keeping aria-label, and distinct CSS borderRadius/transform shapes for circle vs diamond', async () => {
    // Start a slow background run on Slot 3
    await page.getByTestId('workspace-slot-3').click();
    fixture.mockProvider.enqueueTurn({ content: 'Slot 3 finished background work.', delayMs: 1600 });
    await page.getByTestId('composer-input').fill('Background run on slot 3');
    await page.getByTestId('composer-input').press('Enter');

    await page.getByTestId('workspace-slot-1').click();
    const slot3 = page.getByTestId('workspace-slot-3');
    await expect(slot3).toHaveAttribute('data-slot-status', 'working');

    const normalAnim = await page.evaluate(
      () => getComputedStyle(document.querySelector<HTMLElement>('[data-testid="workspace-slot-3"]')!).animationName,
    );
    expect(normalAnim).toContain('sanctumPulse');

    // Reduced motion disables animation while preserving Working aria-label
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reducedCheck = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="workspace-slot-3"]')!;
      const cs = getComputedStyle(el);
      return {
        animationName: cs.animationName,
        animationDuration: cs.animationDuration,
        ariaLabel: el.getAttribute('aria-label') ?? '',
      };
    });
    expect(
      reducedCheck.animationName === 'none' || reducedCheck.animationDuration === '0.01ms',
    ).toBe(true);
    expect(reducedCheck.ariaLabel).toContain('Working');
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // Wait for Slot 3 to become unread (circle)
    await expect(slot3).toHaveAttribute('data-slot-status', 'unread', { timeout: 6000 });
    await expect(page.getByTestId('workspace-slot-badge-3')).toHaveAttribute('data-badge-shape', 'circle');

    // Trigger approval (needs_you -> diamond) on Slot 4
    await page.getByTestId('workspace-slot-4').click();
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_adv_approval',
            name: 'send_email',
            arguments: { to: 'ops@example.com', subject: 'Hi', body: 'Test' },
          },
        ],
      },
      { content: 'Approved email sent.' },
    ]);
    await page.getByTestId('composer-input').fill('Send email from slot 4');
    await page.getByTestId('composer-input').press('Enter');
    await expect(page.getByTestId('approval-approve-btn')).toBeVisible();

    await page.getByTestId('workspace-slot-1').click();
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-status', 'needs_you');
    await expect(page.getByTestId('workspace-slot-badge-4')).toHaveAttribute('data-badge-shape', 'diamond');

    // Programmatically verify borderRadius and transform matrix differ geometrically
    const shapeStyles = await page.evaluate(() => {
      const circle = getComputedStyle(
        document.querySelector<HTMLElement>('[data-testid="workspace-slot-badge-3"]')!,
      );
      const diamond = getComputedStyle(
        document.querySelector<HTMLElement>('[data-testid="workspace-slot-badge-4"]')!,
      );
      return {
        circle: {
          borderRadius: circle.borderRadius,
          transform: circle.transform,
          backgroundColor: circle.backgroundColor,
        },
        diamond: {
          borderRadius: diamond.borderRadius,
          transform: diamond.transform,
          backgroundColor: diamond.backgroundColor,
        },
      };
    });

    expect(shapeStyles.circle.borderRadius).not.toBe(shapeStyles.diamond.borderRadius);
    expect(shapeStyles.circle.transform).toBe('none');
    expect(shapeStyles.diamond.transform).toMatch(/^matrix\(/);
    expect(shapeStyles.diamond.transform).not.toBe(shapeStyles.circle.transform);

    // Resolve approval cleanly
    await page.getByTestId('workspace-slot-4').click();
    await page.getByTestId('approval-approve-btn').click();
    await expect(page.getByTestId('chat-stream')).toContainText('Approved email sent.');
  });

  test('8. All-5-slots-full History & Ctrl+K Search Replace Flow (Cancel preserves, Confirm displaces with 0 lost messages)', async () => {
    await page.locator('[data-bot-name="Quill"]').click();
    for (let s = 1; s <= 5; s += 1) {
      await expect(page.getByTestId(`workspace-slot-${s}`)).toHaveAttribute('data-slot-used', 'true');
    }

    const slot3BeforeId = fixture.quillSlotIds[3]!;
    const slot3MsgsBefore = fixture.harness.listMessages(slot3BeforeId).length;
    const slot4BeforeId = fixture.quillSlotIds[4]!;
    const slot4MsgsBefore = fixture.harness.listMessages(slot4BeforeId).length;

    // 8a. History Replace Modal: Cancel leaves all 5 slots untouched
    await page.getByTestId('workspace-history-btn').click();
    await page.getByTestId(`history-thread-${fixture.quillHistoryAlphaId}`).click();
    const replaceModal = page.getByTestId('slot-replace-modal');
    await expect(replaceModal).toBeVisible();
    await page.getByTestId('slot-replace-cancel-btn').click();
    await expect(replaceModal).toHaveCount(0);

    for (let s = 1; s <= 5; s += 1) {
      await expect(page.getByTestId(`workspace-slot-${s}`)).toHaveAttribute(
        'data-thread-id',
        fixture.quillSlotIds[s]!,
      );
    }

    // 8b. History Replace Modal: Replace Slot 3 -> Slot 3 moves to History with 0 lost messages
    await page.getByTestId('workspace-history-btn').click();
    await page.getByTestId(`history-thread-${fixture.quillHistoryAlphaId}`).click();
    await expect(replaceModal).toBeVisible();
    await page.getByTestId('replace-slot-option-3').click();
    await expect(replaceModal).toHaveCount(0);

    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute(
      'data-thread-id',
      fixture.quillHistoryAlphaId,
    );
    await expect(page.getByTestId('chat-stream')).toContainText('quillArchiveAlphaNeedle');
    expect(fixture.harness.listMessages(slot3BeforeId).length).toBe(slot3MsgsBefore);

    await page.getByTestId('workspace-history-btn').click();
    await expect(page.getByTestId(`history-thread-${slot3BeforeId}`)).toBeVisible();
    await page.keyboard.press('Escape');

    // 8c. Ctrl+K Search Replace Modal: Cancel preserves, Confirm replaces Slot 4 with 0 lost messages
    await page.keyboard.press('Control+k');
    await page.getByTestId('universal-search-input').fill('quillArchiveBetaNeedle');
    await page.locator('[data-testid^="search-result-"]').first().click();
    await expect(replaceModal).toBeVisible();
    await page.getByTestId('slot-replace-cancel-btn').click();
    await expect(replaceModal).toHaveCount(0);
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-thread-id', slot4BeforeId);

    await page.keyboard.press('Control+k');
    await page.getByTestId('universal-search-input').fill('quillArchiveBetaNeedle');
    await page.locator('[data-testid^="search-result-"]').first().click();
    await expect(replaceModal).toBeVisible();
    await page.getByTestId('replace-slot-option-4').click();
    await expect(replaceModal).toHaveCount(0);

    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute('data-slot-active', 'true');
    await expect(page.getByTestId('workspace-slot-4')).toHaveAttribute(
      'data-thread-id',
      fixture.quillHistoryBetaId,
    );
    await expect(page.getByTestId('chat-stream')).toContainText('quillArchiveBetaNeedle');
    await expect(page.locator('.msg-search-highlight')).toBeVisible();
    expect(fixture.harness.listMessages(slot4BeforeId).length).toBe(slot4MsgsBefore);

    await page.getByTestId('workspace-history-btn').click();
    await expect(page.getByTestId(`history-thread-${slot4BeforeId}`)).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('9. Electron restart active-slot persistence, 820x580 layout clearance, >=24x24px hit targets & >=2px focus-visible rings', async () => {
    // Set Nova -> Slot 3, Quill -> Slot 2
    await page.locator('[data-bot-name="Nova"]').click();
    await page.getByTestId('workspace-slot-3').click();
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');

    await page.locator('[data-bot-name="Quill"]').click();
    await page.getByTestId('workspace-slot-2').click();
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');

    // Close and relaunch Electron completely
    await electronApp.close();
    const relaunched = await launchElectron(fixture);
    electronApp = relaunched.app;
    page = relaunched.page;

    // Nova opens on Slot 3; Quill opens on Slot 2
    await expect(page.getByTestId('chat-header-pill')).toContainText('Nova');
    await expect(page.getByTestId('workspace-slot-3')).toHaveAttribute('data-slot-active', 'true');
    await page.locator('[data-bot-name="Quill"]').click();
    await expect(page.getByTestId('workspace-slot-2')).toHaveAttribute('data-slot-active', 'true');

    // Resize to 820x580 with sidebar open + right panel CLOSED -> verify no overlap with 140x40 window controls or header pill
    await page.setViewportSize({ width: 820, height: 580 });
    const closedPanelGeo = await page.evaluate(() => {
      const toBox = (el: HTMLElement): RectBox => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        wsPill: toBox(document.querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!),
        histBtn: toBox(document.querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!),
        headerPill: toBox(document.querySelector<HTMLElement>('[data-testid="chat-header-pill"]')!),
        winControls: { left: window.innerWidth - 140, top: 0, right: window.innerWidth, bottom: 40, width: 140, height: 40 },
      };
    });
    expect(rectsIntersect(closedPanelGeo.wsPill, closedPanelGeo.headerPill)).toBe(false);
    expect(rectsIntersect(closedPanelGeo.histBtn, closedPanelGeo.headerPill)).toBe(false);
    expect(rectsIntersect(closedPanelGeo.wsPill, closedPanelGeo.winControls)).toBe(false);
    expect(rectsIntersect(closedPanelGeo.histBtn, closedPanelGeo.winControls)).toBe(false);

    // Open right panel at 820x580 with sidebar still open -> verify zero overlap with headerPill, window controls, or .bot-panel
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    const openPanelGeo = await page.evaluate(() => {
      const toBox = (el: HTMLElement): RectBox => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      return {
        wsPill: toBox(document.querySelector<HTMLElement>('[data-testid="workspace-indicator-pill"]')!),
        histBtn: toBox(document.querySelector<HTMLElement>('[data-testid="workspace-history-btn"]')!),
        headerPill: toBox(document.querySelector<HTMLElement>('[data-testid="chat-header-pill"]')!),
        botPanel: toBox(document.querySelector<HTMLElement>('.bot-panel')!),
        winControls: { left: window.innerWidth - 140, top: 0, right: window.innerWidth, bottom: 40, width: 140, height: 40 },
      };
    });
    expect(rectsIntersect(openPanelGeo.wsPill, openPanelGeo.headerPill)).toBe(false);
    expect(rectsIntersect(openPanelGeo.histBtn, openPanelGeo.headerPill)).toBe(false);
    expect(rectsIntersect(openPanelGeo.wsPill, openPanelGeo.winControls)).toBe(false);
    expect(rectsIntersect(openPanelGeo.histBtn, openPanelGeo.winControls)).toBe(false);
    expect(rectsIntersect(openPanelGeo.wsPill, openPanelGeo.botPanel)).toBe(false);
    expect(rectsIntersect(openPanelGeo.histBtn, openPanelGeo.botPanel)).toBe(false);

    await page.getByTestId('panel-close-btn').click();
    await page.setViewportSize({ width: 1200, height: 780 });

    // Click targets >= 24x24px and visible :focus-visible ring (>= 2px outline) on every slot + history button
    const targets = [
      'workspace-slot-1',
      'workspace-slot-2',
      'workspace-slot-3',
      'workspace-slot-4',
      'workspace-slot-5',
      'workspace-history-btn',
    ];

    // Focus header pill first so Tab walks cleanly into workspace-slot-1..5 and workspace-history-btn
    await page.getByTestId('chat-header-pill').focus();
    for (const tid of targets) {
      await page.keyboard.press('Tab');
      const check = await page.evaluate((id) => {
        const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          isActiveElement: document.activeElement === el,
          matchesFocusVisible: el.matches(':focus-visible'),
          width: r.width,
          height: r.height,
          outlineStyle: cs.outlineStyle,
          outlineWidth: parseFloat(cs.outlineWidth),
          outlineOffset: parseFloat(cs.outlineOffset),
          dpr: window.devicePixelRatio || 1,
        };
      }, tid);
      expect(check.isActiveElement).toBe(true);
      expect(check.matchesFocusVisible).toBe(true);
      expect(check.width).toBeGreaterThanOrEqual(24);
      expect(check.height).toBeGreaterThanOrEqual(24);
      expect(check.outlineStyle).toBe('solid');
      // CSS specifies 2px outline; Chromium snaps outlineWidth to physical device pixels on fractional DPI (e.g. 1.6px at 1.25 DPR = 2 physical px)
      expect(Math.round(check.outlineWidth * check.dpr)).toBeGreaterThanOrEqual(2);
      expect(check.outlineOffset).toBeGreaterThanOrEqual(1);
    }
  });
});
