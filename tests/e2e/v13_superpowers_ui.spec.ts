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

interface SuperpowersUiFixture {
  tmpDir: string;
  allowedFolderPath: string;
  harness: AgentHarness;
  daemon: DaemonServer;
  botId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startOfflineSuperpowersDaemon(): Promise<SuperpowersUiFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t18-e2e-'));
  const allowedFolderPath = path.join(tmpDir, 'notes-sandbox');
  fs.mkdirSync(allowedFolderPath, { recursive: true });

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
      browser_control: {
        available: false,
        unavailableReason: 'Bot sandbox container runtime is unavailable.',
      },
      web_search: {
        available: false,
        unavailableReason: 'Local SearXNG is offline or not running on 127.0.0.1:8080.',
      },
      web_read: {
        available: false,
        unavailableReason: 'Firecrawl Local is offline or not running on 127.0.0.1:3002.',
      },
    }),
  });

  const bot = harness.createBot({
    name: 'Atlas',
    job: 'Research and file assistant',
    instructions: 'Be concise and verify every step.',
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
    allowedFolderPath,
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

test('T-18 Superpowers UI: CreateBotModal, Right Bot Panel, Folder Picker, Unavailable states & Design Audit', async () => {
  const fixture = await startOfflineSuperpowersDaemon();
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

    // 1. CreateBotModal: collapsible Superpowers section starts with all 11 powers 'off'
    await page.getByTestId('new-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();
    await page.getByTestId('create-bot-name').fill('Scout');
    await page.getByTestId('create-bot-job').fill('Tracks local notes');

    const toggleBtn = page.getByTestId('create-bot-superpowers-toggle');
    await expect(toggleBtn).toBeVisible();
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

    const createList = page.getByTestId('create-bot-superpowers-list');
    await expect(createList).toBeVisible();

    for (const powerId of SUPERPOWER_IDS) {
      await expect(createList.getByTestId(`superpower-row-${powerId}`)).toBeVisible();
      await expect(createList.getByTestId(`superpower-${powerId}-off`)).toHaveAttribute(
        'aria-checked',
        'true',
      );
    }

    // delete_files cannot be set to Allow
    await expect(createList.getByTestId('superpower-delete_files-allow')).toBeDisabled();

    // Enable read_files = ask and memory = allow during creation
    await createList.getByTestId('superpower-read_files-ask').click();
    await createList.getByTestId('superpower-memory-allow').click();
    await expect(createList.getByTestId('superpower-read_files-ask')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(createList.getByTestId('superpower-memory-allow')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    await page.getByTestId('create-bot-submit').click();
    await expect(page.locator('[data-bot-name="Scout"]')).toBeVisible();

    // 2. Open Right Bot Panel -> Overview Superpowers summary -> drills into SuperpowersView
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();

    const overviewSpRow = page.getByTestId('overview-superpowers-row');
    await expect(overviewSpRow).toBeVisible();
    await expect(overviewSpRow).toContainText('2 enabled');
    await overviewSpRow.click();

    await expect(page.getByTestId('panel-superpowers')).toBeVisible();
    await expect(page.getByTestId('panel-drill-title')).toHaveText('Superpowers');

    // Verify selections from CreateBotModal persisted into DB and panel
    await expect(page.getByTestId('superpower-read_files-ask')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('superpower-memory-allow')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Go back, switch to Settings tab -> Superpowers row at top
    await page.getByTestId('panel-back-btn').click();
    await page.getByTestId('panel-tab-settings').click();
    const settingsSpRow = page.getByTestId('settings-superpowers-row');
    await expect(settingsSpRow).toBeVisible();
    await expect(settingsSpRow).toContainText('2 enabled');
    await settingsSpRow.click();
    await expect(page.getByTestId('panel-superpowers')).toBeVisible();

    // 3. Verify all 11 powers, plain-English disclosures, delete_files cap, and Unavailable badges
    for (const powerId of SUPERPOWER_IDS) {
      const row = page.getByTestId(`superpower-row-${powerId}`);
      await expect(row).toBeVisible();
      await expect(row.locator('svg').first()).toBeVisible();
    }

    await expect(page.getByTestId('superpower-row-web_search')).toContainText(
      'Queries still go to outside search engines',
    );
    await expect(page.getByTestId('superpower-row-apps_mcp')).toContainText(
      'Sending always asks first',
    );
    await expect(page.getByTestId('superpower-delete_files-allow')).toBeDisabled();

    // Unavailable services show calm badge + plain reason and block Ask/Allow
    for (const unavailPower of ['run_commands', 'browser_control', 'web_search', 'web_read'] as const) {
      await expect(page.getByTestId(`superpower-unavailable-${unavailPower}`)).toHaveText(
        'Unavailable',
      );
      await expect(page.getByTestId(`superpower-unavailable-reason-${unavailPower}`)).toBeVisible();
      await expect(page.getByTestId(`superpower-${unavailPower}-ask`)).toBeDisabled();
      await expect(page.getByTestId(`superpower-${unavailPower}-allow`)).toBeDisabled();
    }

    // 4. Toggle write_files = ask and delete_files = ask over Named Pipe
    await page.getByTestId('superpower-write_files-ask').click();
    await expect(page.getByTestId('superpower-write_files-ask')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.getByTestId('superpower-delete_files-ask').click();
    await expect(page.getByTestId('superpower-delete_files-ask')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // 5. Folder grants: reject forbidden path (C:\Windows), add valid folder, verify reload persistence, then remove
    await expect(page.getByTestId('superpowers-folders-section')).toBeVisible();
    await expect(page.getByTestId('pick-folder-btn')).toBeVisible();

    await page.getByTestId('folder-path-input').fill('C:\\Windows');
    await page.getByTestId('add-folder-btn').click();
    await expect(page.getByTestId('superpowers-folder-error')).toBeVisible();

    await page.getByTestId('folder-path-input').fill(fixture.allowedFolderPath);
    await page.getByTestId('add-folder-btn').click();
    await expect(page.getByTestId('superpowers-folder-error')).toHaveCount(0);
    await expect(page.getByTestId('superpowers-folders-section')).toContainText('notes-sandbox');

    // Reload window to verify Named Pipe persistence for superpowers + folder grants
    await page.reload();
    await expect(page.locator('[data-bot-name="Scout"]')).toBeVisible();
    await page.locator('[data-bot-name="Scout"]').click();
    await page.getByTestId('chat-header-pill').click();
    await page.getByTestId('panel-tab-settings').click();
    await expect(page.getByTestId('settings-superpowers-row')).toContainText('4 enabled');
    await page.getByTestId('settings-superpowers-row').click();

    await expect(page.getByTestId('superpower-read_files-ask')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('superpower-write_files-ask')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('superpower-delete_files-ask')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('superpower-memory-allow')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('superpowers-folders-section')).toContainText('notes-sandbox');

    // Remove the granted folder
    const removeBtn = page.locator('[data-testid^="remove-folder-"]').first();
    await expect(removeBtn).toBeVisible();
    await removeBtn.click();
    await expect(page.getByTestId('superpowers-folders-section')).toContainText(
      'No folders granted yet.',
    );

    // 6. Design Policy Audit (Light & Dark): zero backdrop-filter, zero gradients, zero emoji icons, zero outbound egress
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((t) => {
        document.documentElement.setAttribute('data-theme', t);
      }, theme);

      const audit = await page.evaluate(() => {
        const panel = document.querySelector('[data-testid="panel-superpowers"]');
        if (!panel) return { ok: false, reason: 'missing panel' };
        const elements = [panel, ...Array.from(panel.querySelectorAll('*'))];
        const blurViolations: string[] = [];
        const gradientViolations: string[] = [];
        for (const el of elements) {
          const cs = window.getComputedStyle(el);
          if (cs.backdropFilter && cs.backdropFilter !== 'none') {
            blurViolations.push(`${el.tagName}:${cs.backdropFilter}`);
          }
          if (cs.backgroundImage && cs.backgroundImage.includes('gradient')) {
            gradientViolations.push(`${el.tagName}:${cs.backgroundImage}`);
          }
        }
        const text = panel.textContent ?? '';
        const emojiMatch = text.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
        return {
          ok: true,
          blurViolations,
          gradientViolations,
          hasEmoji: Boolean(emojiMatch),
        };
      });

      expect(audit.ok).toBe(true);
      expect(audit.blurViolations).toEqual([]);
      expect(audit.gradientViolations).toEqual([]);
      expect(audit.hasEmoji).toBe(false);
    }

    const egressStats = await page.evaluate(async () => {
      return window.sanctum.getEgressStats();
    });
    expect(egressStats.blockedCount).toBe(0);
    expect(egressStats.blockedUrls).toEqual([]);
  } finally {
    if (electronApp) {
      await electronApp.close();
    }
    await fixture.cleanup();
  }
});
