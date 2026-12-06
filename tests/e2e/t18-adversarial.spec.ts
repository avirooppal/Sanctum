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
import { SUPERPOWER_IDS, type IModelProvider, type ProviderId } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness } from '@sanctum/core/harness';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

const EXPECTED_SUPERPOWER_METHODS = [
  'listSuperpowers',
  'setSuperpower',
  'listBotFolders',
  'addBotFolder',
  'removeBotFolder',
  'pickFolder',
  'getWebToolsSettings',
  'setWebToolsSettings',
] as const;

interface AdversarialFixture {
  tmpDir: string;
  validFolderPath: string;
  harness: AgentHarness;
  daemon: DaemonServer;
  botId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startAdversarialDaemon(): Promise<AdversarialFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t18-adv-'));
  const validFolderPath = path.join(tmpDir, 'safe-workspace');
  fs.mkdirSync(validFolderPath, { recursive: true });

  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
  const mockProvider = new MockModelProvider();
  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);

  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    tools: [],
    superpowerAvailabilityProvider: async () => ({
      run_commands: {
        available: false,
        unavailableReason: 'WSL2 with Podman or Docker is not running.',
      },
      web_search: {
        available: false,
        unavailableReason: 'SearXNG is not running on 127.0.0.1:8080.',
      },
    }),
  });

  const bot = harness.createBot({
    name: 'Sentinel',
    job: 'Security verification bot',
    instructions: 'Verify every boundary.',
    avatar: 'cobalt:cat-playing',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const daemon = new DaemonServer({
    harness,
    dataDir: tmpDir,
  });
  const addr = await daemon.start();

  return {
    tmpDir,
    validFolderPath,
    harness,
    daemon,
    botId: bot.id,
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

test.describe('T-18 Adversarial Security & Acceptance Suite', () => {
  let fixture: AdversarialFixture;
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
    page = await getMainWindowPage(electronApp);
    await expect(page.locator('[data-bot-name="Sentinel"]')).toBeVisible();
  });

  test.afterAll(async () => {
    if (electronApp) {
      await electronApp.close();
    }
    if (fixture) {
      await fixture.cleanup();
    }
  });

  test('1. Trusted-channel enforcement: direct HTTP mutations return 403 trusted_channel_required', async () => {
    const authHeaders = {
      Authorization: `Bearer ${fixture.bearerToken}`,
      'Content-Type': 'application/json',
    };

    // Pre-create a folder grant directly via harness so DELETE targets a real grantId
    const preGrant = fixture.harness.addBotFolder(fixture.botId, fixture.validFolderPath);

    const putSpRes = await fetch(
      `${fixture.httpUrl}/v1/bots/${encodeURIComponent(fixture.botId)}/superpowers/read_files`,
      {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ mode: 'allow' }),
      },
    );
    expect(putSpRes.status).toBe(403);
    const putSpBody = (await putSpRes.json()) as { error?: string; code?: string };
    expect(putSpBody.error ?? putSpBody.code).toBe('trusted_channel_required');

    const postFolderRes = await fetch(
      `${fixture.httpUrl}/v1/bots/${encodeURIComponent(fixture.botId)}/folders`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ folderPath: fixture.validFolderPath }),
      },
    );
    expect(postFolderRes.status).toBe(403);
    const postFolderBody = (await postFolderRes.json()) as { error?: string; code?: string };
    expect(postFolderBody.error ?? postFolderBody.code).toBe('trusted_channel_required');

    const delFolderRes = await fetch(
      `${fixture.httpUrl}/v1/bots/${encodeURIComponent(fixture.botId)}/folders/${encodeURIComponent(preGrant.id)}`,
      {
        method: 'DELETE',
        headers: authHeaders,
      },
    );
    expect(delFolderRes.status).toBe(403);
    const delFolderBody = (await delFolderRes.json()) as { error?: string; code?: string };
    expect(delFolderBody.error ?? delFolderBody.code).toBe('trusted_channel_required');

    const putWebToolsRes = await fetch(`${fixture.httpUrl}/v1/settings/web-tools`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ searxngUrl: 'http://127.0.0.1:8080' }),
    });
    expect(putWebToolsRes.status).toBe(403);
    const putWebToolsBody = (await putWebToolsRes.json()) as { error?: string; code?: string };
    expect(putWebToolsBody.error ?? putWebToolsBody.code).toBe('trusted_channel_required');

    // Clean up pre-created grant via harness
    fixture.harness.removeBotFolder(fixture.botId, preGrant.id);
  });

  test('2. Delete ceiling enforcement: forcing delete_files=allow via preload fails cleanly and UI never activates Allow', async () => {
    const attempt = await page.evaluate(async (botId) => {
      return window.sanctum.setSuperpower(botId, 'delete_files', 'allow');
    }, fixture.botId);

    expect(attempt.ok).toBe(false);
    expect(attempt.status).toBeGreaterThanOrEqual(400);

    // Open Right Bot Panel -> Settings -> Superpowers
    await page.locator('[data-bot-name="Sentinel"]').click();
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    await page.getByTestId('panel-tab-settings').click();
    await page.getByTestId('settings-superpowers-row').click();
    await expect(page.getByTestId('panel-superpowers')).toBeVisible();

    const allowBtn = page.getByTestId('superpower-delete_files-allow');
    await expect(allowBtn).toBeDisabled();
    await expect(allowBtn).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('superpower-delete_files-off')).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  test('3. Dangerous folder rejection: C:\\Windows, C:\\Users, \\\\server\\share, and ..\\..\\secret show inline error and add 0 grants', async () => {
    const dangerousPaths = [
      'C:\\Windows',
      'C:\\Users',
      '\\\\server\\share',
      '..\\..\\secret',
    ];

    for (const badPath of dangerousPaths) {
      await page.getByTestId('folder-path-input').fill(badPath);
      await page.getByTestId('add-folder-btn').click();
      await expect(page.getByTestId('superpowers-folder-error')).toBeVisible();
    }

    // Verify zero grants were persisted in daemon
    const foldersRes = await page.evaluate(async (botId) => {
      return window.sanctum.listBotFolders(botId);
    }, fixture.botId);
    expect(foldersRes.ok).toBe(true);
    expect(foldersRes.data.folders ?? []).toEqual([]);

    // Verify UI is still responsive and displays empty folder state
    await expect(page.getByTestId('superpowers-folders-section')).toContainText(
      'No folders granted yet.',
    );
  });

  test('4. XSS / HTML injection: hostile bot name and folder path with <script> render as inert text', async () => {
    const xssBotName = '<img src=x onerror=window.__xss=1>';
    const xssFolderPath = '<script>window.__xss=2</script>';

    // Inject hostile folder path into Allowed Folders input (error message echoes input)
    await page.getByTestId('folder-path-input').fill(xssFolderPath);
    await page.getByTestId('add-folder-btn').click();
    await expect(page.getByTestId('superpowers-folder-error')).toBeVisible();

    // Create a bot with an XSS payload as its name
    await page.getByTestId('new-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();
    await page.getByTestId('create-bot-name').fill(xssBotName);
    await page.getByTestId('create-bot-submit').click();

    await expect(page.locator(`[data-bot-name="${xssBotName}"]`)).toBeVisible();

    // Verify zero script execution occurred
    const xssState = await page.evaluate(() => {
      const w = window as unknown as { __xss?: unknown };
      return {
        xssValue: w.__xss,
        injectedScripts: document.querySelectorAll('script:not([src])').length,
      };
    });
    expect(xssState.xssValue).toBeUndefined();
    expect(xssState.injectedScripts).toBe(0);

    // Verify the bot name is rendered as literal inert text in the sidebar
    const renderedName = await page.locator(`[data-bot-name="${xssBotName}"]`).textContent();
    expect(renderedName).toContain(xssBotName);
  });

  test('5. CreateBotModal default-off, delete_files disabled, persistence across reload & partial-failure handling', async () => {
    await page.getByTestId('new-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();

    await page.getByTestId('create-bot-name').fill('Persistor');
    await page.getByTestId('create-bot-superpowers-toggle').click();

    const createList = page.getByTestId('create-bot-superpowers-list');
    await expect(createList).toBeVisible();

    // All 11 powers must start off
    for (const powerId of SUPERPOWER_IDS) {
      await expect(createList.getByTestId(`superpower-${powerId}-off`)).toHaveAttribute(
        'aria-checked',
        'true',
      );
    }

    // delete_files Allow button must be disabled even in CreateBotModal
    await expect(createList.getByTestId('superpower-delete_files-allow')).toBeDisabled();

    // Enable documents=ask and routines=allow
    await createList.getByTestId('superpower-documents-ask').click();
    await createList.getByTestId('superpower-routines-allow').click();
    await page.getByTestId('create-bot-submit').click();

    await expect(page.locator('[data-bot-name="Persistor"]')).toBeVisible();

    // Reload and verify persistence
    await page.reload();
    await expect(page.locator('[data-bot-name="Persistor"]')).toBeVisible();
    await page.locator('[data-bot-name="Persistor"]').click();
    await page.getByTestId('chat-header-pill').click();
    await page.getByTestId('panel-tab-settings').click();
    await expect(page.getByTestId('settings-superpowers-row')).toContainText('2 enabled');
    await page.getByTestId('settings-superpowers-row').click();

    await expect(page.getByTestId('superpower-documents-ask')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('superpower-routines-allow')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Verify partial failure when creating a bot with an invalid/rejected superpower does not crash or duplicate
    // (Testing daemon rejection on unknown powerId via preload directly)
    const badPowerRes = await page.evaluate(async (botId) => {
      return window.sanctum.setSuperpower(
        botId,
        'nonexistent_power' as unknown as 'read_files',
        'allow',
      );
    }, fixture.botId);
    expect(badPowerRes.ok).toBe(false);
    expect(badPowerRes.status).toBe(400);
  });

  test('6. Strict preload surface & zero outbound egress', async () => {
    const surface = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const sanctum = w.sanctum as Record<string, unknown> | undefined;
      return {
        hasRequire: typeof w.require !== 'undefined',
        hasProcess: typeof w.process !== 'undefined',
        hasBuffer: typeof w.Buffer !== 'undefined',
        hasIpcRenderer: typeof w.ipcRenderer !== 'undefined',
        hasElectron: typeof w.electron !== 'undefined',
        sanctumKeys: sanctum ? Object.keys(sanctum).sort() : [],
        nonFunctionKeys: sanctum
          ? Object.entries(sanctum)
              .filter(([, v]) => typeof v !== 'function')
              .map(([k]) => k)
          : [],
      };
    });

    expect(surface.hasRequire).toBe(false);
    expect(surface.hasProcess).toBe(false);
    expect(surface.hasBuffer).toBe(false);
    expect(surface.hasIpcRenderer).toBe(false);
    expect(surface.hasElectron).toBe(false);
    expect(surface.nonFunctionKeys).toEqual([]);

    for (const method of EXPECTED_SUPERPOWER_METHODS) {
      expect(surface.sanctumKeys).toContain(method);
    }

    const egressStats = await page.evaluate(async () => {
      return window.sanctum.getEgressStats();
    });
    expect(egressStats.blockedCount).toBe(0);
    expect(egressStats.blockedUrls).toEqual([]);
  });
});
