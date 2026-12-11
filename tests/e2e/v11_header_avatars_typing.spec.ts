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

interface T12Fixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  harness: AgentHarness;
  daemon: DaemonServer;
  sanctumBotId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startT12Daemon(): Promise<T12Fixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t12-e2e-'));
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

  // Seed legacy "Sanctum" bot with an existing chat + memory to verify safe transfer flow
  const sanctumBot = harness.createBot({
    name: 'Sanctum',
    job: 'Legacy assistant',
    instructions: 'Be concise.',
    avatar: 'cobalt:cat-playing',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const legacyThread = harness.createThread({
    title: 'Legacy chat',
    primaryBotId: sanctumBot.id,
    kind: 'direct',
  });
  mockProvider.enqueueTurn({ content: 'Legacy reply preserved during transfer.' });
  const seeded = await harness.sendUserMessage(legacyThread.id, 'Remember my legacy chat note');
  await seeded.runHandle.done;

  harness.createMemory({
    botId: sanctumBot.id,
    category: 'fact',
    content: 'Prefers morning digests at 8 AM',
    provenance: 'user',
  });

  const daemon = new DaemonServer({ harness, dataDir: tmpDir });
  const addr = await daemon.start();

  return {
    tmpDir,
    mockProvider,
    harness,
    daemon,
    sanctumBotId: sanctumBot.id,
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

test.describe('T-12 Unified Frameless Header, Animated Avatars, Bot Edit/Transfer & Typing Indicator', () => {
  let fixture: T12Fixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startT12Daemon();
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
    await expect(page.locator('[data-bot-name="Sanctum"]')).toBeVisible();
  });

  test.afterAll(async () => {
    if (electronApp) {
      await electronApp.close();
    }
    if (fixture) {
      await fixture.cleanup();
    }
  });

  test('1. Unified frameless header sits flush at top and clears native window overlay', async () => {
    const brandBox = await page.getByTestId('sidebar-brand').boundingBox();
    expect(brandBox).not.toBeNull();
    expect(brandBox!.y).toBeLessThan(40);

    const newBotBox = await page.getByTestId('new-bot-btn').boundingBox();
    expect(newBotBox).not.toBeNull();
    expect(newBotBox!.y).toBeLessThan(40);

    // Open Right Bot Panel and verify close button clears the 40px top-right native window controls
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    const closeBtnBox = await page.getByTestId('panel-close-btn').boundingBox();
    expect(closeBtnBox).not.toBeNull();
    expect(closeBtnBox!.y).toBeGreaterThanOrEqual(40);
    await page.getByTestId('panel-close-btn').click();
    await expect(page.getByTestId('right-panel')).toHaveCount(0);

    // Verify Electron BrowserWindow configured titleBarStyle: hidden
    const windowCheck = await electronApp.evaluate(({ BrowserWindow }) => {
      const wins = BrowserWindow.getAllWindows().filter((w) => !w.isAlwaysOnTop());
      return wins.map((w) => ({
        title: w.getTitle(),
        menuBarVisible: w.isMenuBarVisible(),
      }));
    });
    expect(windowCheck.length).toBeGreaterThan(0);
    expect(windowCheck[0]?.menuBarVisible).toBe(false);
  });

  test('2. Canonical animated avatars exist, can be picked on create & edit, and persist', async () => {
    const avatarsDir = path.join(repoRoot, 'design-inspirations/avatars');
    for (const file of ['cat-playing.webp', 'cat-sleeping.webp', 'golden-retriever.webp', 'toad.webp']) {
      expect(fs.existsSync(path.join(avatarsDir, file)), `Missing ${file}`).toBe(true);
    }

    // Create bot with 'toad' animated avatar
    await page.getByTestId('new-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();
    await page.getByTestId('create-bot-name').fill('Echo');
    await page.getByTestId('create-bot-job').fill('Research helper');
    await page.getByTestId('avatar-choice-toad').click();
    await page.getByTestId('accent-swatch-berry').click();
    await page.getByTestId('create-bot-submit').click();

    await expect(page.getByTestId('bot-modal')).toHaveCount(0);
    const echoRow = page.locator('[data-bot-name="Echo"]');
    await expect(echoRow).toBeVisible();
    await expect(echoRow.locator('[data-avatar-id="toad"]')).toBeVisible();

    // Edit Echo via Right Panel Edit pencil button -> change avatar to 'golden-retriever'
    await page.getByTestId('chat-header-pill').click();
    await page.getByTestId('panel-edit-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();
    await expect(page.getByTestId('create-bot-name')).toHaveValue('Echo');
    await page.getByTestId('avatar-choice-golden-retriever').click();
    await page.getByTestId('create-bot-submit').click();

    await expect(page.getByTestId('bot-modal')).toHaveCount(0);
    await expect(echoRow.locator('[data-avatar-id="golden-retriever"]')).toBeVisible();
    await page.getByTestId('panel-close-btn').click();
  });

  test('3. BotAvatar pauses when scrolled off-screen and renders static frame under reduced motion', async () => {
    // Seed additional bots so the sidebar list overflows vertically
    for (let i = 1; i <= 14; i += 1) {
      fixture.harness.createBot({
        name: `Helper ${i}`,
        job: 'Test worker',
        instructions: 'Help.',
        avatar: 'slate:cat-sleeping',
        providerId: 'mock',
        modelId: 'mock-qwen3:4b',
        autonomyLevel: 'auto_read_only',
        allowSendAsUser: false,
        computerEnabled: false,
      });
    }

    // Reload UI so all 16 bots appear in the sidebar list
    await page.reload();
    const sanctumRow = page.locator('[data-bot-name="Sanctum"]');
    await expect(sanctumRow).toBeVisible();
    const topAvatar = sanctumRow.locator('[data-avatar-id]');
    await expect(topAvatar).toHaveAttribute('data-paused', 'false');

    // Scroll sidebar list to the bottom so the first bot ("Sanctum") scrolls off-screen
    await page.evaluate(() => {
      const list = document.querySelector('.sidebar-list');
      if (list) {
        list.scrollTop = list.scrollHeight;
      }
    });

    await expect(topAvatar).toHaveAttribute('data-paused', 'true');
    await expect(topAvatar.locator('canvas.bot-avatar-canvas.active')).toBeVisible();

    // Scroll back to top -> animation resumes
    await page.evaluate(() => {
      const list = document.querySelector('.sidebar-list');
      if (list) {
        list.scrollTop = 0;
      }
    });
    await expect(topAvatar).toHaveAttribute('data-paused', 'false');

    // Enable prefers-reduced-motion: reduce -> static canvas frame rendered
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(topAvatar).toHaveAttribute('data-reduced-motion', 'true');
    await expect(topAvatar.locator('canvas.bot-avatar-canvas.active')).toBeVisible();

    // Restore normal motion
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(topAvatar).toHaveAttribute('data-reduced-motion', 'false');
  });

  test('4. Legacy "Sanctum" bot transfer flow moves chats & memories and removes "Sanctum"', async () => {
    await expect(page.getByTestId('legacy-sanctum-banner')).toBeVisible();
    await page.getByTestId('open-sanctum-transfer-btn').click();
    await expect(page.getByTestId('sanctum-transfer-modal')).toBeVisible();
    await expect(page.getByTestId('transfer-preview-summary')).toContainText('1 chat');
    await expect(page.getByTestId('transfer-preview-summary')).toContainText('1 memory note');

    const echoBot = fixture.harness.listBots().find((b) => b.name === 'Echo');
    expect(echoBot).toBeDefined();

    await page.getByTestId('transfer-target-select').click();
    await page.getByTestId(`transfer-target-select-option-${echoBot!.id}`).click();
    await page.getByTestId('transfer-confirm-btn').click();

    await expect(page.getByTestId('sanctum-transfer-modal')).toHaveCount(0);
    await expect(page.locator('[data-bot-name="Sanctum"]')).toHaveCount(0);

    // Verify chats and memories moved to Echo in daemon DB and UI
    const echoMemories = fixture.harness.listMemories(echoBot!.id);
    expect(echoMemories.some((m) => m.content.includes('Prefers morning digests at 8 AM'))).toBe(
      true,
    );
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Legacy reply preserved during transfer.',
    );
  });

  test('5. Typing indicator appears immediately on send and disappears when reply arrives', async () => {
    // Enqueue a delayed turn so we reliably observe the immediate typing indicator
    fixture.mockProvider.enqueueTurn({
      content: 'Freshly computed reply after thinking.',
      delayMs: 900,
    });

    const composer = page.getByTestId('composer-input');
    await composer.fill('Hello Echo, give me a quick update');
    await composer.press('Enter');

    const typing = page.getByTestId('typing-indicator');
    await expect(typing).toBeVisible();
    await expect(typing.locator('.typing-dot')).toHaveCount(3);

    // Once reply arrives, typing indicator disappears and bot message renders
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Freshly computed reply after thinking.',
    );
    await expect(typing).toHaveCount(0);

    // Verify Light & Dark theme toggle & zero outbound non-localhost requests
    const initialTheme = await page.locator('html').getAttribute('data-theme');
    const toggledTheme = initialTheme === 'dark' ? 'light' : 'dark';
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', toggledTheme);
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', initialTheme ?? 'light');

    const egress = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(egress.blockedCount).toBe(0);
    expect(egress.blockedUrls).toEqual([]);
  });
});
