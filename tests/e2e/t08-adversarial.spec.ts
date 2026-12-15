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
const rendererDir = path.join(repoRoot, 'apps/desktop/renderer');
const rendererDistDir = path.join(repoRoot, 'apps/desktop/dist/renderer');

interface OfflineFixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  daemon: DaemonServer;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startOfflineDaemon(): Promise<OfflineFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t08-adv-'));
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

  harness.createBot({
    name: 'Sanctum',
    job: 'Local desktop assistant',
    instructions: 'Be concise.',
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

async function getWindows(app: ElectronApplication): Promise<{ mainPage: Page; overlayPage: Page | null }> {
  let mainPage: Page | null = null;
  let overlayPage: Page | null = null;

  for (let attempt = 0; attempt < 40; attempt += 1) {
    for (const p of app.windows()) {
      const url = p.url();
      if (!url) continue;
      if (url.includes('view=overlay')) {
        overlayPage = p;
      } else {
        mainPage = p;
      }
    }
    if (mainPage) {
      await mainPage.waitForLoadState('domcontentloaded');
      if (overlayPage) {
        await overlayPage.waitForLoadState('domcontentloaded');
      }
      return { mainPage, overlayPage };
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  const fallback = await app.firstWindow();
  await fallback.waitForLoadState('domcontentloaded');
  return { mainPage: fallback, overlayPage };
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

const EXPECTED_SANCTUM_METHODS = [
  'getConfig',
  'getEgressStats',
  'getHealth',
  'getHardwareInfo',
  'setOfflineMode',
  'listSecrets',
  'createSecret',
  'deleteSecret',
  'grantSecret',
  'revokeSecret',
  'listIntegrations',
  'createIntegration',
  'deleteIntegration',
  'setBotIntegration',
  'previewImport',
  'commitImport',
  'exportBackup',
  'restoreBackup',
  'migrateSanctum',
  'checkForUpdates',
  'eraseAllData',
  'listBots',
  'createBot',
  'updateBot',
  'deleteBot',
  'getBotDeletePreview',
  'transferBotData',
  'setWindowTheme',
  'setActiveWorkspaceSlot',
  'assignThreadToWorkspaceSlot',
  'listThreads',
  'createThread',
  'updateThread',
  'reorderThreads',
  'deleteThread',
  'listMessages',
  'listToolInvocations',
  'rewindCheckpoint',
  'openExternalSafe',
  'sendMessage',
  'editUserMessage',
  'deleteUserMessage',
  'rerunFromMessage',
  'getGlobalBackground',
  'setGlobalBackground',
  'setBotBackground',
  'uploadBackgroundImage',
  'getBackgroundImageUrl',
  'searchMessages',
  'subscribeThread',
  'unsubscribeThread',
  'listApprovals',
  'resolveApproval',
  'stopRun',
  'stopAll',
  'listModels',
  'getComputerStatus',
  'startComputer',
  'takeoverComputer',
  'handbackComputer',
  'stopComputer',
  'listRoutines',
  'createRoutine',
  'updateRoutine',
  'deleteRoutine',
  'listMemories',
  'createMemory',
  'updateMemory',
  'deleteMemory',
  'listSkills',
  'setSkill',
  'duplicateBot',
  'deleteAllConversations',
  'setWorkingFolder',
  'listInstalledSkills',
  'searchSkillsDirectory',
  'previewSkill',
  'installSkill',
  'checkSkillUpdate',
  'applySkillUpdate',
  'uninstallSkill',
  'listBotSkills',
  'setBotSkillEnabled',
  'pickFolder',
  'updateBotPermissions',
  'applyApprovalToAllChats',
  'listAllowlist',
  'addAllowlistCommand',
  'updateAllowlistCommand',
  'deleteAllowlistCommand',
  'getSendUsage',
  'setChiefOfStaff',
  'removeChiefOfStaff',
  'getChiefMetadata',
  'getNewBotDefaults',
  'setNewBotDefaults',
  'getWebToolsSettings',
  'setWebToolsSettings',
  'listCompanions',
  'startCompanion',
  'listUsage',
  'listActivity',
  'updateOverlay',
  'focusBot',
  'onProtocolEvent',
  'onGlobalStop',
  'onOverlayState',
  'onSelectBot',
].sort();

test.describe('T-08 Adversarial Security, Egress, XSS, Shortcuts & Design Policy', () => {
  let fixture: OfflineFixture;
  let electronApp: ElectronApplication;
  let page: Page;
  let overlayPage: Page | null;

  test.beforeAll(async () => {
    fixture = await startOfflineDaemon();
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
    const wins = await getWindows(electronApp);
    page = wins.mainPage;
    overlayPage = wins.overlayPage;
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

  test('1. Electron Sandbox & Preload Security', async () => {
    const sandboxAudit = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const g = globalThis as unknown as Record<string, unknown>;
      const sanctum = w.sanctum as Record<string, unknown> | undefined;
      const keys = sanctum ? Object.keys(sanctum).sort() : [];
      const nonFunctionKeys = sanctum
        ? keys.filter((k) => typeof sanctum[k] !== 'function')
        : [];
      return {
        windowRequire: typeof w.require,
        windowProcess: typeof w.process,
        windowBuffer: typeof w.Buffer,
        globalRequire: typeof g.require,
        globalProcess: typeof g.process,
        globalBuffer: typeof g.Buffer,
        electronGlobal: typeof w.electron,
        ipcRendererGlobal: typeof w.ipcRenderer,
        sanctumKeys: keys,
        nonFunctionKeys,
      };
    });

    expect(sandboxAudit.windowRequire).toBe('undefined');
    expect(sandboxAudit.windowProcess).toBe('undefined');
    expect(sandboxAudit.windowBuffer).toBe('undefined');
    expect(sandboxAudit.globalRequire).toBe('undefined');
    expect(sandboxAudit.globalProcess).toBe('undefined');
    expect(sandboxAudit.globalBuffer).toBe('undefined');
    expect(sandboxAudit.electronGlobal).toBe('undefined');
    expect(sandboxAudit.ipcRendererGlobal).toBe('undefined');
    expect(sandboxAudit.sanctumKeys).toEqual(EXPECTED_SANCTUM_METHODS);
    expect(sandboxAudit.nonFunctionKeys).toEqual([]);
    expect(sandboxAudit.sanctumKeys).not.toContain('ipcRenderer');
    expect(sandboxAudit.sanctumKeys).not.toContain('invoke');
    expect(sandboxAudit.sanctumKeys).not.toContain('send');

    // Verify window.open to external origin is denied by setWindowOpenHandler
    const windowCountBefore = electronApp.windows().length;
    const popupResult = await page.evaluate(() => window.open('https://example.com') === null);
    expect(popupResult).toBe(true);
    expect(electronApp.windows().length).toBe(windowCountBefore);

    // Verify overlay window enforces identical sandbox isolation
    if (overlayPage) {
      const overlaySandbox = await overlayPage.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return {
          windowRequire: typeof w.require,
          windowProcess: typeof w.process,
          windowBuffer: typeof w.Buffer,
          sanctumKeys: w.sanctum ? Object.keys(w.sanctum as Record<string, unknown>).sort() : [],
        };
      });
      expect(overlaySandbox.windowRequire).toBe('undefined');
      expect(overlaySandbox.windowProcess).toBe('undefined');
      expect(overlaySandbox.windowBuffer).toBe('undefined');
      expect(overlaySandbox.sanctumKeys).toEqual(EXPECTED_SANCTUM_METHODS);
    }
  });

  test('2. Network Egress Lock (CSP + session.webRequest deny-by-default)', async () => {
    // Normal app boot & rendering must trigger 0 blocked non-localhost requests
    const baselineEgress = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(baselineEgress.blockedCount).toBe(0);
    expect(baselineEgress.blockedUrls).toEqual([]);
    expect(baselineEgress.allowedCount).toBeGreaterThan(0);

    // Layer 1 (Renderer): fetch() to external hosts MUST fail/be blocked (CSP connect-src + webRequest)
    const rendererFetchAttempt = await page.evaluate(async () => {
      const results: { url: string; failed: boolean }[] = [];
      for (const url of ['https://example.com', 'http://1.1.1.1']) {
        try {
          await fetch(url);
          results.push({ url, failed: false });
        } catch {
          results.push({ url, failed: true });
        }
      }
      return results;
    });

    expect(rendererFetchAttempt[0]?.failed).toBe(true);
    expect(rendererFetchAttempt[1]?.failed).toBe(true);

    // Layer 2 (Electron Main session.webRequest): even bypassing renderer CSP via session.defaultSession.fetch,
    // ElectronEgressLock MUST cancel both requests and increment blockedCount
    const sessionFetchAttempt = await electronApp.evaluate(async ({ session }) => {
      const results: { url: string; failed: boolean }[] = [];
      for (const url of ['https://example.com', 'http://1.1.1.1']) {
        try {
          await session.defaultSession.fetch(url);
          results.push({ url, failed: false });
        } catch {
          results.push({ url, failed: true });
        }
      }
      return results;
    });

    expect(sessionFetchAttempt[0]?.failed).toBe(true);
    expect(sessionFetchAttempt[1]?.failed).toBe(true);

    const postEgress = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(postEgress.blockedCount).toBeGreaterThanOrEqual(2);
    const blockedUrlStrings = postEgress.blockedUrls.map((e) => e.url);
    expect(blockedUrlStrings.some((u) => u.startsWith('https://example.com'))).toBe(true);
    expect(blockedUrlStrings.some((u) => u.startsWith('http://1.1.1.1'))).toBe(true);
  });

  test('3. XSS & Markdown Injection Defense', async () => {
    const xssPayload = [
      '<script>window.__xss=1</script>',
      '',
      '<img src=x onerror="window.__xss=2">',
      '',
      '[click me](javascript:window.__xss=3)',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| <img src=x onerror="window.__xss=4"> | [bad](javascript:window.__xss=5) |',
      '',
      '[file:<script>window.__xss=6</script>.txt|TXT|1 KB]',
    ].join('\n');

    fixture.mockProvider.enqueueTurns([{ content: xssPayload }]);

    const composer = page.getByTestId('composer-input');
    await composer.fill('Test XSS resilience');
    await composer.press('Enter');

    await expect(page.getByTestId('bot-message')).toBeVisible();
    await expect(page.getByTestId('bot-message')).toContainText('click me');

    const xssAudit = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const stream = document.querySelector('[data-testid="chat-stream"]');
      const scriptsInStream = stream ? stream.querySelectorAll('script').length : -1;
      const onerrorImgs = stream ? stream.querySelectorAll('img[onerror]').length : -1;
      const jsLinks = Array.from(document.querySelectorAll('a[href]')).filter((a) =>
        (a.getAttribute('href') ?? '').trim().toLowerCase().startsWith('javascript:'),
      ).length;
      return {
        xssFlag: w.__xss,
        scriptsInStream,
        onerrorImgs,
        jsLinks,
      };
    });

    expect(xssAudit.xssFlag).toBeUndefined();
    expect(xssAudit.scriptsInStream).toBe(0);
    expect(xssAudit.onerrorImgs).toBe(0);
    expect(xssAudit.jsLinks).toBe(0);

    // Live computed style check: ZERO box-shadow on user & bot chat bubbles
    const bubbleShadows = await page.evaluate(() => {
      const userEl = document.querySelector('[data-testid="user-message"]');
      const botEl = document.querySelector('.msg-bot');
      return {
        userShadow: userEl ? getComputedStyle(userEl).boxShadow : null,
        botShadow: botEl ? getComputedStyle(botEl).boxShadow : null,
      };
    });
    expect(bubbleShadows.userShadow).toBe('none');
    expect(bubbleShadows.botShadow).toBe('none');
  });

  test('4. Keyboard Shortcuts & Reduced Motion', async () => {
    // Ctrl+B toggles sidebar collapsed state
    await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-collapsed/);
    await page.keyboard.press('Control+b');
    await expect(page.locator('.app-shell')).toHaveClass(/sidebar-collapsed/);
    await page.keyboard.press('Control+b');
    await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-collapsed/);

    // Ctrl+K opens Universal Search modal, Esc closes it
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('universal-search-input')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('universal-search-modal')).toHaveCount(0);

    // Ctrl+Shift+K opens Create Bot modal, Esc closes it
    await page.keyboard.press('Control+Shift+K');
    await expect(page.locator('[role="dialog"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);

    // Right Panel opens via header pill, Esc closes it
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('right-panel')).toHaveCount(0);

    // Verify @media (prefers-reduced-motion: reduce) exists in live loaded stylesheets
    const hasReducedMotionRule = await page.evaluate(() => {
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          for (const rule of Array.from(sheet.cssRules)) {
            if (
              rule instanceof CSSMediaRule &&
              rule.conditionText.includes('prefers-reduced-motion') &&
              rule.conditionText.includes('reduce')
            ) {
              return true;
            }
          }
        } catch {
          // ignore
        }
      }
      return false;
    });
    expect(hasReducedMotionRule).toBe(true);
  });

  test('5. Design Policy Static Enforcement & Built CSS Reduced Motion', () => {
    const cssFiles = collectFiles(rendererDir, ['.css']);
    const tsxFiles = collectFiles(rendererDir, ['.tsx', '.ts']);
    const htmlFiles = collectFiles(rendererDir, ['.html']);
    const allSourceFiles = [...cssFiles, ...tsxFiles, ...htmlFiles];

    expect(cssFiles.length).toBeGreaterThan(0);
    expect(tsxFiles.length).toBeGreaterThan(0);

    // 5a. ZERO backdrop-filter, ZERO CSS gradients, ZERO Google Fonts CDN links
    for (const file of allSourceFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(repoRoot, file);

      expect(content, `${rel} must not use backdrop-filter`).not.toMatch(
        /(?:-webkit-)?backdrop-filter\s*:/i,
      );
      expect(content, `${rel} must not use CSS gradients`).not.toMatch(
        /\b(?:linear|radial|conic)-gradient\s*\(/i,
      );
      expect(content, `${rel} must not reference fonts.googleapis.com`).not.toMatch(
        /fonts\.googleapis\.com/i,
      );
      expect(content, `${rel} must not reference fonts.gstatic.com`).not.toMatch(
        /fonts\.gstatic\.com/i,
      );
    }

    // 5b. ZERO box-shadow on chat bubble selectors (.msg-user, .msg-bot, .msg-bot-rich)
    for (const cssFile of cssFiles) {
      const css = fs.readFileSync(cssFile, 'utf8');
      const rel = path.relative(repoRoot, cssFile);
      const bubbleRuleRegex = /\.(?:msg-user|msg-bot|msg-bot-rich)[^{]*\{([^}]*)\}/g;
      let match: RegExpExecArray | null;
      while ((match = bubbleRuleRegex.exec(css)) !== null) {
        const body = match[1] ?? '';
        expect(body, `${rel} chat bubble rule must not have box-shadow`).not.toMatch(
          /\bbox-shadow\s*:/i,
        );
      }
    }

    // 5c. ZERO emoji UI icons in component chrome (.tsx/.ts files)
    const emojiRegex = /\p{Extended_Pictographic}/u;
    for (const tsxFile of tsxFiles) {
      const content = fs.readFileSync(tsxFile, 'utf8');
      const rel = path.relative(repoRoot, tsxFile);
      expect(emojiRegex.test(content), `${rel} must not contain emoji UI icons`).toBe(false);
    }

    // 5d. Verify @media (prefers-reduced-motion: reduce) exists in built CSS bundle
    const builtCssFiles = collectFiles(rendererDistDir, ['.css']);
    expect(builtCssFiles.length).toBeGreaterThan(0);
    const builtCssCombined = builtCssFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    expect(builtCssCombined).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i);
  });
});
