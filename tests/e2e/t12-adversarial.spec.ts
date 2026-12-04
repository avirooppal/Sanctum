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
import { AgentHarness } from '@sanctum/core/harness';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');
const desktopDir = path.join(repoRoot, 'apps/desktop');
const rendererDir = path.join(desktopDir, 'renderer');
const rendererDistDir = path.join(desktopDir, 'dist/renderer');

interface AdversarialFixture {
  tmpDir: string;
  db: ReturnType<typeof openDatabase>;
  mockProvider: MockModelProvider;
  harness: AgentHarness;
  daemon: DaemonServer;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startFixture(seedOnlySanctum = false): Promise<AdversarialFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t12-adv-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
  const mockProvider = new MockModelProvider();
  const mockContainer = new MockContainerRuntime();

  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: mockContainer,
    tools: [],
  });

  if (seedOnlySanctum) {
    const sanctumBot = harness.createBot({
      name: 'Sanctum',
      job: 'Legacy assistant',
      instructions: 'Be concise.',
      avatar: 'cobalt:toad',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
      autonomyLevel: 'auto_read_only',
      allowSendAsUser: false,
      computerEnabled: true,
    });

    const threadA = harness.createThread({
      title: 'Legacy Alpha',
      primaryBotId: sanctumBot.id,
      kind: 'direct',
    });
    mockProvider.enqueueTurn({ content: 'Legacy alpha reply 1.' });
    const runA = await harness.sendUserMessage(threadA.id, 'Legacy alpha prompt 1');
    await runA.runHandle.done;

    const threadB = harness.createThread({
      title: 'Legacy Beta',
      primaryBotId: sanctumBot.id,
      kind: 'direct',
    });
    mockProvider.enqueueTurn({ content: 'Legacy beta reply 2.' });
    const runB = await harness.sendUserMessage(threadB.id, 'Legacy beta prompt 2');
    await runB.runHandle.done;

    harness.createMemory({
      botId: sanctumBot.id,
      category: 'fact',
      content: 'Transfer memory alpha',
      provenance: 'user',
    });
    harness.createMemory({
      botId: sanctumBot.id,
      category: 'preference',
      content: 'Transfer memory beta',
      provenance: 'user',
    });
  } else {
    harness.createBot({
      name: 'Nova',
      job: 'Primary helper',
      instructions: 'Be concise.',
      avatar: 'cobalt:toad',
      providerId: 'mock',
      modelId: 'mock-qwen3:4b',
      autonomyLevel: 'auto_read_only',
      allowSendAsUser: false,
      computerEnabled: true,
    });
  }

  const daemon = new DaemonServer({ harness, dataDir: tmpDir });
  const addr = await daemon.start();

  return {
    tmpDir,
    db,
    mockProvider,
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

  for (let attempt = 0; attempt < 40; attempt += 1) {
    for (const p of app.windows()) {
      const url = p.url();
      if (url && !url.includes('view=overlay')) {
        await p.waitForLoadState('domcontentloaded');
        return { app, page: p };
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const fallback = await app.firstWindow();
  await fallback.waitForLoadState('domcontentloaded');
  return { app, page: fallback };
}

function collectFiles(dir: string, extensions: readonly string[]): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results;
}

interface OverlapFinding {
  label: string;
  rect: { x: number; y: number; width: number; height: number };
}

async function assertOverlayClearance(page: Page, contextLabel: string): Promise<void> {
  const audit = await page.evaluate(() => {
    const winW = window.innerWidth;
    const overlayRect = {
      left: winW - 140,
      top: 0,
      right: winW,
      bottom: 40,
    };

    const sidebarTop = document.querySelector('[data-testid="sidebar-top"]');
    const sidebarTopRect = sidebarTop ? sidebarTop.getBoundingClientRect() : null;

    const brand = document.querySelector('[data-testid="sidebar-brand"]');
    const brandRect = brand ? brand.getBoundingClientRect() : null;

    const overlaps: OverlapFinding[] = [];
    const buttons = Array.from(document.querySelectorAll('button'));
    for (const btn of buttons) {
      const style = window.getComputedStyle(btn);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }
      const r = btn.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right <= 0 || r.left >= winW || r.bottom <= 0) continue;

      const hitsOverlay =
        r.right > overlayRect.left &&
        r.left < overlayRect.right &&
        r.bottom > overlayRect.top &&
        r.top < overlayRect.bottom;

      if (hitsOverlay) {
        overlaps.push({
          label:
            btn.getAttribute('data-testid') ||
            btn.getAttribute('aria-label') ||
            btn.textContent?.trim() ||
            btn.className,
          rect: { x: r.x, y: r.y, width: r.width, height: r.height },
        });
      }
    }

    return {
      winW,
      sidebarTopY: sidebarTopRect ? sidebarTopRect.y : null,
      brandY: brandRect ? brandRect.y : null,
      overlaps,
    };
  });

  expect(audit.sidebarTopY, `${contextLabel}: sidebar-top must exist`).not.toBeNull();
  expect(
    audit.sidebarTopY!,
    `${contextLabel}: sidebar-top flush at top (y <= 12)`,
  ).toBeLessThanOrEqual(12);
  expect(audit.brandY, `${contextLabel}: sidebar-brand must exist`).not.toBeNull();
  expect(
    audit.brandY!,
    `${contextLabel}: sidebar-brand flush at top (y <= 12)`,
  ).toBeLessThanOrEqual(12);
  expect(
    audit.overlaps,
    `${contextLabel}: no visible button may overlap top-right 140x40 native window overlay`,
  ).toEqual([]);
}

test.describe('T-12 Adversarial Verification', () => {
  test('1. Legacy "Sanctum" only-bot transfer creates destination bot, moves 100% of threads/messages/memories, and persists', async () => {
    const fixture = await startFixture(true);
    const { app, page } = await launchElectron(fixture);
    try {
      await expect(page.locator('[data-bot-name="Sanctum"]')).toBeVisible();
      await expect(page.getByTestId('legacy-sanctum-banner')).toBeVisible();
      await page.getByTestId('open-sanctum-transfer-btn').click();
      await expect(page.getByTestId('sanctum-transfer-modal')).toBeVisible();
      await expect(page.getByTestId('transfer-preview-summary')).toContainText('2 chats');
      await expect(page.getByTestId('transfer-preview-summary')).toContainText('2 memory notes');

      // No target bots yet -> select hidden, confirm disabled, create-bot guidance shown
      await expect(page.getByTestId('transfer-target-select')).toHaveCount(0);
      await expect(page.getByTestId('transfer-confirm-btn')).toBeDisabled();
      await expect(page.getByTestId('sanctum-transfer-modal')).toContainText(
        'Create a destination bot first',
      );

      // Click "Create new bot" inside transfer modal and create destination bot "Nova"
      await page.getByTestId('transfer-create-bot-btn').click();
      await expect(page.getByTestId('bot-modal')).toBeVisible();
      await page.getByTestId('create-bot-name').fill('Nova');
      await page.getByTestId('create-bot-job').fill('Destination helper');
      await page.getByTestId('avatar-choice-toad').click();
      await page.getByTestId('create-bot-submit').click();

      await expect(page.getByTestId('bot-modal')).toHaveCount(0);
      await expect(page.getByTestId('sanctum-transfer-modal')).toBeVisible();
      await expect(page.getByTestId('transfer-target-select')).toBeVisible();
      await expect(page.getByTestId('transfer-confirm-btn')).toBeEnabled();

      // Execute transfer
      await page.getByTestId('transfer-confirm-btn').click();
      await expect(page.getByTestId('sanctum-transfer-modal')).toHaveCount(0);
      await expect(page.locator('[data-bot-name="Sanctum"]')).toHaveCount(0);

      // Verify 100% of threads, messages, and memories moved to Nova and selection switched cleanly
      const botsAfter = fixture.harness.listBots();
      expect(botsAfter.some((b) => b.name === 'Sanctum')).toBe(false);
      const nova = botsAfter.find((b) => b.name === 'Nova');
      expect(nova).toBeDefined();

      const novaThreads = fixture.harness.listThreads(nova!.id);
      expect(novaThreads.length).toBe(2);
      const allNovaMessages = novaThreads.flatMap((t) => fixture.harness.listMessages(t.id));
      expect(allNovaMessages.some((m) => m.contentMd.includes('Legacy alpha reply 1.'))).toBe(true);
      expect(allNovaMessages.some((m) => m.contentMd.includes('Legacy beta reply 2.'))).toBe(true);

      const novaMemories = fixture.harness.listMemories(nova!.id);
      expect(novaMemories.some((m) => m.content === 'Transfer memory alpha')).toBe(true);
      expect(novaMemories.some((m) => m.content === 'Transfer memory beta')).toBe(true);

      await expect(page.getByTestId('chat-header-pill')).toContainText('Nova');
      await expect(page.getByTestId('chat-stream')).toContainText('Legacy');

      // Reload and confirm persistence
      await page.reload();
      await expect(page.locator('[data-bot-name="Sanctum"]')).toHaveCount(0);
      await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();
      await expect(page.getByTestId('chat-header-pill')).toContainText('Nova');
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  test('1b. Escape when CreateBotModal is stacked on TransferBotModal closes topmost modal first', async () => {
    const fixture = await startFixture(true);
    const { app, page } = await launchElectron(fixture);
    try {
      await expect(page.locator('[data-bot-name="Sanctum"]')).toBeVisible();
      await page.getByTestId('open-sanctum-transfer-btn').click();
      await expect(page.getByTestId('sanctum-transfer-modal')).toBeVisible();

      await page.getByTestId('transfer-create-bot-btn').click();
      await expect(page.getByTestId('bot-modal')).toBeVisible();

      await page.keyboard.press('Escape');
      await expect(
        page.getByTestId('bot-modal'),
        'Escape must close topmost CreateBotModal before TransferBotModal underneath',
      ).toHaveCount(0);
      await expect(page.getByTestId('sanctum-transfer-modal')).toBeVisible();
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  test('2. Unified header geometry & native 140x40 overlay clearance across themes, sizes & panel states', async () => {
    const fixture = await startFixture(false);
    const { app, page } = await launchElectron(fixture);
    try {
      await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();

      const winMeta = await app.evaluate(({ BrowserWindow, Menu }) => {
        const appMenuIsNull = Menu.getApplicationMenu() === null;
        const wins = BrowserWindow.getAllWindows().filter((w) => !w.isAlwaysOnTop());
        return {
          appMenuIsNull,
          windows: wins.map((w) => ({
            isFullScreen: w.isFullScreen(),
            isMenuBarAutoHide: w.isMenuBarAutoHide(),
            isMenuBarVisible: w.isMenuBarVisible(),
          })),
        };
      });
      expect(winMeta.appMenuIsNull).toBe(true);
      expect(winMeta.windows.length).toBeGreaterThan(0);
      expect(winMeta.windows[0]?.isFullScreen).toBe(false);
      expect(winMeta.windows[0]?.isMenuBarAutoHide).toBe(true);
      expect(winMeta.windows[0]?.isMenuBarVisible).toBe(false);

      const sizes: Array<{ label: string; width: number; height: number }> = [
        { label: 'default(1200x780)', width: 1200, height: 780 },
        { label: 'min(820x580)', width: 820, height: 580 },
      ];
      const themes: Array<'light' | 'dark'> = ['light', 'dark'];

      for (const targetTheme of themes) {
        const curTheme = await page.locator('html').getAttribute('data-theme');
        if (curTheme !== targetTheme) {
          await page.getByTestId('theme-toggle').click();
          await expect(page.locator('html')).toHaveAttribute('data-theme', targetTheme);
        }

        for (const sz of sizes) {
          await app.evaluate(
            ({ BrowserWindow }, { width, height }) => {
              const win = BrowserWindow.getAllWindows().find((w) => !w.isAlwaysOnTop());
              win?.setSize(width, height);
            },
            { width: sz.width, height: sz.height },
          );
          await page.waitForFunction(
            ({ width, height }) =>
              Math.abs(window.innerWidth - width) <= 20 &&
              Math.abs(window.innerHeight - height) <= 20,
            { width: sz.width, height: sz.height },
          );

          if ((await page.getByTestId('right-panel').count()) > 0) {
            await page.getByTestId('panel-close-btn').click();
          }
          await assertOverlayClearance(page, `${targetTheme} ${sz.label} panel-closed`);

          await page.getByTestId('chat-header-pill').click();
          await expect(page.getByTestId('right-panel')).toBeVisible();
          await assertOverlayClearance(page, `${targetTheme} ${sz.label} panel-open`);

          await page.getByTestId('panel-close-btn').click();
          await expect(page.getByTestId('right-panel')).toHaveCount(0);
        }
      }
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  test('2b. At min size 820x580 with Right Panel open, chat-header-pill must not be covered by overlay panel', async () => {
    const fixture = await startFixture(false);
    const { app, page } = await launchElectron(fixture);
    try {
      await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((w) => !w.isAlwaysOnTop());
        win?.setSize(820, 580);
      });
      await page.waitForFunction(() => Math.abs(window.innerWidth - 820) <= 20);

      await page.getByTestId('chat-header-pill').click();
      await expect(page.getByTestId('right-panel')).toBeVisible();

      const collision = await page.evaluate(() => {
        const hp = document.querySelector('[data-testid="chat-header-pill"]')?.getBoundingClientRect();
        const rp = document.querySelector('[data-testid="right-panel"]')?.getBoundingClientRect();
        if (!hp || !rp) return { covered: false, hp: null, rp: null };
        const covered =
          hp.right > rp.left && hp.left < rp.right && hp.bottom > rp.top && hp.top < rp.bottom;
        return { covered, hp: { x: hp.x, right: hp.right }, rp: { x: rp.x, right: rp.right } };
      });

      expect(
        collision.covered,
        `chat-header-pill (${JSON.stringify(collision.hp)}) overlapped by fixed right-panel (${JSON.stringify(collision.rp)})`,
      ).toBe(false);
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  test('3. Animated avatars lifecycle (IntersectionObserver, visibilitychange, reduced-motion) & edit validation', async () => {
    const fixture = await startFixture(false);
    const { app, page } = await launchElectron(fixture);
    try {
      const nova = fixture.harness.listBots().find((b) => b.name === 'Nova')!;
      expect(nova).toBeDefined();
      await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();

      // 3a. Edit validation: whitespace name rejected cleanly
      await page.getByTestId('chat-header-pill').click();
      await page.getByTestId('panel-edit-bot-btn').click();
      await expect(page.getByTestId('bot-modal')).toBeVisible();

      await page.getByTestId('create-bot-name').fill('   ');
      await page.getByTestId('create-bot-submit').click();
      await expect(page.getByTestId('bot-modal')).toBeVisible();
      await expect(page.getByTestId('bot-modal')).toContainText('Give your bot a name.');

      // 3b. Valid avatar change: toad -> golden-retriever persists in SQLite and updates rendered src
      await page.getByTestId('create-bot-name').fill('Nova');
      await page.getByTestId('avatar-choice-golden-retriever').click();
      await page.getByTestId('create-bot-submit').click();
      await expect(page.getByTestId('bot-modal')).toHaveCount(0);
      await page.getByTestId('panel-close-btn').click();

      const updatedNova = fixture.harness.listBots().find((b) => b.id === nova.id);
      expect(updatedNova?.avatar).toContain('golden-retriever');

      const novaAvatar = page.locator('[data-bot-name="Nova"] [data-avatar-id]');
      await expect(novaAvatar).toHaveAttribute('data-avatar-id', 'golden-retriever');
      const novaImgSrc = await novaAvatar.locator('img').getAttribute('src');
      expect(novaImgSrc).toBeTruthy();
      expect(novaImgSrc).toMatch(/golden-retriever/i);

      await page.reload();
      await expect(page.locator('[data-bot-name="Nova"] [data-avatar-id]')).toHaveAttribute(
        'data-avatar-id',
        'golden-retriever',
      );

      // 3c. Overflow sidebar and verify IntersectionObserver pause/resume
      for (let i = 1; i <= 15; i += 1) {
        fixture.harness.createBot({
          name: `ScrollWorker ${i}`,
          job: 'Overflow test',
          instructions: 'Help.',
          avatar: 'slate:cat-sleeping',
          providerId: 'mock',
          modelId: 'mock-qwen3:4b',
          autonomyLevel: 'auto_read_only',
          allowSendAsUser: false,
          computerEnabled: false,
        });
      }
      await page.reload();

      const topAvatar = page.locator('[data-bot-name="Nova"] [data-avatar-id]');
      await expect(topAvatar).toHaveAttribute('data-paused', 'false');
      await expect(topAvatar.locator('img')).toBeVisible();

      await page.evaluate(() => {
        const list = document.querySelector('.sidebar-list');
        if (list) list.scrollTop = list.scrollHeight;
      });
      await expect(topAvatar).toHaveAttribute('data-paused', 'true');
      await expect(topAvatar.locator('canvas.bot-avatar-canvas.active')).toBeVisible();
      await expect(topAvatar.locator('img')).toHaveCount(0);

      // Verify frozen canvas actually painted non-transparent pixels
      const hasDrawnPixels = await topAvatar
        .locator('canvas.bot-avatar-canvas.active')
        .evaluate((c) => {
          const canvas = c as HTMLCanvasElement;
          if (canvas.width === 0 || canvas.height === 0) return false;
          const ctx = canvas.getContext('2d');
          if (!ctx) return false;
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          for (let i = 3; i < data.length; i += 4) {
            if ((data[i] ?? 0) > 0) return true;
          }
          return false;
        });
      expect(hasDrawnPixels).toBe(true);

      await page.evaluate(() => {
        const list = document.querySelector('.sidebar-list');
        if (list) list.scrollTop = 0;
      });
      await expect(topAvatar).toHaveAttribute('data-paused', 'false');
      await expect(topAvatar.locator('img')).toBeVisible();

      // 3d. visibilitychange pauses onto <canvas> when hidden and resumes <img> when visible
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', {
          configurable: true,
          get: () => true,
        });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect(topAvatar).toHaveAttribute('data-paused', 'true');
      await expect(topAvatar.locator('canvas.bot-avatar-canvas.active')).toBeVisible();
      await expect(topAvatar.locator('img')).toHaveCount(0);

      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', {
          configurable: true,
          get: () => false,
        });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect(topAvatar).toHaveAttribute('data-paused', 'false');
      await expect(topAvatar.locator('img')).toBeVisible();

      // 3e. prefers-reduced-motion freezes onto <canvas>
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(topAvatar).toHaveAttribute('data-reduced-motion', 'true');
      await expect(topAvatar.locator('canvas.bot-avatar-canvas.active')).toBeVisible();
      await expect(topAvatar.locator('img')).toHaveCount(0);

      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect(topAvatar).toHaveAttribute('data-reduced-motion', 'false');
      await expect(topAvatar.locator('img')).toBeVisible();
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  test('4. Immediate typing indicator disappears on completion, Global Stop (Ctrl+Alt+S), and error', async () => {
    const fixture = await startFixture(false);
    const { app, page } = await launchElectron(fixture);
    try {
      await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();
      const composer = page.getByTestId('composer-input');
      const typing = page.getByTestId('typing-indicator');

      // 4a. Delayed completion
      fixture.mockProvider.enqueueTurn({
        content: 'Adversarial completion reply.',
        delayMs: 900,
      });
      await composer.fill('First prompt');
      await composer.press('Enter');
      await expect(typing).toBeVisible();
      await expect(typing.locator('.typing-dot')).toHaveCount(3);
      await expect(page.getByTestId('chat-stream')).toContainText('Adversarial completion reply.');
      await expect(typing).toHaveCount(0);

      // 4b. Global Stop (Ctrl+Alt+S) clears typing indicator cleanly
      fixture.mockProvider.enqueueTurn({
        hangUntilAbort: true,
      });
      await composer.fill('Hang until global stop');
      await composer.press('Enter');
      await expect(typing).toBeVisible();

      await page.keyboard.press('Control+Alt+s');
      await expect(typing).toHaveCount(0);
      await expect(page.getByTestId('system-banner')).toBeVisible();

      // 4c. Model error clears typing indicator cleanly
      fixture.mockProvider.enqueueTurn({
        delayMs: 700,
        error: new Error('Simulated provider crash'),
      });
      await composer.fill('Trigger model error');
      await composer.press('Enter');
      await expect(typing).toBeVisible();
      await expect(page.getByTestId('error-banner')).toBeVisible();
      await expect(typing).toHaveCount(0);
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  test('5. XSS payload in bot name renders safely escaped in sidebar, header pill, and transfer modal', async () => {
    const fixture = await startFixture(true);
    const { app, page } = await launchElectron(fixture);
    try {
      const xssName = '<img src=x onerror="window.__xss=1">';
      await expect(page.locator('[data-bot-name="Sanctum"]')).toBeVisible();

      // Create destination bot with XSS payload name via UI
      await page.getByTestId('new-bot-btn').click();
      await page.getByTestId('create-bot-name').fill(xssName);
      await page.getByTestId('create-bot-submit').click();
      await expect(page.getByTestId('bot-modal')).toHaveCount(0);

      const xssRow = page.locator(`[data-bot-name='${xssName}']`);
      await expect(xssRow).toBeVisible();
      await expect(xssRow).toContainText(xssName);
      await expect(page.getByTestId('chat-header-pill')).toContainText(xssName);

      // Open transfer modal and check escaped rendering in option list
      await page.getByTestId('open-sanctum-transfer-btn').click();
      await expect(page.getByTestId('sanctum-transfer-modal')).toBeVisible();
      await expect(page.getByTestId('transfer-target-select')).toContainText(xssName);

      const xssCheck = await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return {
          xssFlag: w.__xss,
          onerrorImgs: document.querySelectorAll('img[onerror]').length,
          scriptTags: document.querySelectorAll('#root script').length,
        };
      });
      expect(xssCheck.xssFlag).toBeUndefined();
      expect(xssCheck.onerrorImgs).toBe(0);
      expect(xssCheck.scriptTags).toBe(0);
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  test('6. Design & boundary policy across all T-12 desktop files', () => {
    const sourceFiles = [
      ...collectFiles(rendererDir, ['.css', '.ts', '.tsx', '.html']),
      ...collectFiles(path.join(desktopDir, 'main'), ['.ts']),
      ...collectFiles(path.join(desktopDir, 'preload'), ['.ts']),
    ];
    expect(sourceFiles.length).toBeGreaterThan(0);

    const emojiRegex = /\p{Extended_Pictographic}/u;
    const cdnRegex =
      /(?:fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/i;

    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(repoRoot, file);

      expect(content, `${rel}: zero backdrop-filter`).not.toMatch(
        /(?:-webkit-)?backdrop-filter\s*:/i,
      );
      expect(content, `${rel}: zero CSS gradients`).not.toMatch(
        /\b(?:linear|radial|conic)-gradient\s*\(/i,
      );

      if (file.startsWith(rendererDir)) {
        expect(emojiRegex.test(content), `${rel}: zero emoji UI icons`).toBe(false);
        expect(content, `${rel}: zero external CDN URLs`).not.toMatch(cdnRegex);
      }
    }

    const t12RendererFiles = [
      'apps/desktop/renderer/App.tsx',
      'apps/desktop/renderer/types.ts',
      'apps/desktop/renderer/components/BotAvatar.tsx',
      'apps/desktop/renderer/components/ContactSidebar.tsx',
      'apps/desktop/renderer/components/CreateBotModal.tsx',
      'apps/desktop/renderer/components/OnboardingWizard.tsx',
      'apps/desktop/renderer/components/RightPanelShell.tsx',
      'apps/desktop/renderer/components/TransferBotModal.tsx',
      'apps/desktop/renderer/styles/app.css',
    ];
    for (const relPath of t12RendererFiles) {
      const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
      expect(content, `${relPath}: zero external URLs`).not.toMatch(
        /https?:\/\/(?!(?:127\.0\.0\.1|localhost)\b)/i,
      );
    }

    const builtCssFiles = collectFiles(rendererDistDir, ['.css']);
    expect(builtCssFiles.length).toBeGreaterThan(0);
    for (const cssFile of builtCssFiles) {
      const css = fs.readFileSync(cssFile, 'utf8');
      const rel = path.relative(repoRoot, cssFile);
      expect(css, `${rel}: zero backdrop-filter in built CSS`).not.toMatch(
        /(?:-webkit-)?backdrop-filter\s*:/i,
      );
      expect(css, `${rel}: zero CSS gradients in built CSS`).not.toMatch(
        /\b(?:linear|radial|conic)-gradient\s*\(/i,
      );
    }
  });
});
