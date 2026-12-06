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
import { AgentHarness } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

interface PermissionsFixture {
  tmpDir: string;
  harness: AgentHarness;
  daemon: DaemonServer;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  alphaBotId: string;
  betaBotId: string;
  cleanup: () => Promise<void>;
}

async function startFixture(): Promise<PermissionsFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-v14-perms-'));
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
  });

  const alpha = harness.createBot({
    name: 'Alpha',
    job: 'Primary research assistant',
    instructions: 'Be concise.',
    avatar: 'cobalt',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'ask_first',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const beta = harness.createBot({
    name: 'Beta',
    job: 'Secondary operations assistant',
    instructions: 'Be thorough.',
    avatar: 'emerald',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'ask_first',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  // Create a direct thread for Alpha so "Apply to every chat" has >= 1 chat to update
  harness.createThread({ kind: 'direct', title: 'Alpha Chat 1', primaryBotId: alpha.id });

  const daemon = new DaemonServer({ harness });
  const addr = await daemon.start();

  return {
    tmpDir,
    harness,
    daemon,
    httpUrl: addr.httpUrl,
    pipePath: addr.pipePath,
    bearerToken: addr.bearerToken,
    alphaBotId: alpha.id,
    betaBotId: beta.id,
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

async function openPermissionsForBot(page: Page, botName: string): Promise<void> {
  await page.locator(`[data-bot-name="${botName}"]`).click();
  const panel = page.getByTestId('right-panel');
  if ((await panel.count()) === 0) {
    await page.getByTestId('chat-header-pill').click();
    await expect(panel).toBeVisible();
  }
  const backBtn = page.getByTestId('panel-back-btn');
  if ((await backBtn.count()) > 0) {
    await backBtn.click();
  }
  await page.getByTestId('panel-tab-settings').click();
  await expect(page.getByTestId('panel-settings')).toBeVisible();
  await page.getByTestId('settings-permissions-row').click();
  await expect(page.getByTestId('panel-permissions')).toBeVisible();
}

test.describe('T-27 v1.4 Permissions, Command Allowlist, Daily Send & Settings > Bots Defaults UI', () => {
  let fixture: PermissionsFixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startFixture();
    electronApp = await electron.launch({
      args: [electronMainEntry],
      env: {
        ...process.env,
        SANCTUM_TEST_MODE: '1',
        SANCTUM_DAEMON_URL: fixture.httpUrl,
        SANCTUM_DAEMON_PIPE: fixture.pipePath,
        SANCTUM_DAEMON_TOKEN: fixture.bearerToken,
      },
    });
    page = await getMainWindow(electronApp);
    await expect(page.locator('[data-bot-name="Alpha"]')).toBeVisible({
      timeout: 15_000,
    });
  });

  test.afterAll(async () => {
    if (electronApp) {
      await electronApp.close();
    }
    if (fixture) {
      await fixture.cleanup();
    }
  });

  test('1. Chief of staff toggle and transfer confirmation between bots', async () => {
    await openPermissionsForBot(page, 'Alpha');

    const chiefToggle = page.getByTestId('chief-of-staff-toggle');
    await expect(chiefToggle).toHaveAttribute('aria-checked', 'false');
    await chiefToggle.click();
    await expect(chiefToggle).toHaveAttribute('aria-checked', 'true');

    // Switch to Beta and toggle Chief of staff -> must show transfer confirmation naming Alpha
    await openPermissionsForBot(page, 'Beta');
    const betaChiefToggle = page.getByTestId('chief-of-staff-toggle');
    await expect(betaChiefToggle).toHaveAttribute('aria-checked', 'false');
    await betaChiefToggle.click();

    const transferConfirm = page.getByTestId('chief-transfer-confirm');
    await expect(transferConfirm).toBeVisible();
    await expect(transferConfirm).toContainText('Alpha');
    await expect(transferConfirm).toContainText('Beta');

    await page.getByTestId('chief-transfer-confirm-btn').click();
    await expect(transferConfirm).toBeHidden();
    await expect(betaChiefToggle).toHaveAttribute('aria-checked', 'true');

    // Verify Alpha is no longer Chief of staff
    await openPermissionsForBot(page, 'Alpha');
    await expect(page.getByTestId('chief-of-staff-toggle')).toHaveAttribute('aria-checked', 'false');
  });

  test('2. Ask before contacting other bots, 4-level approval, Full Access confirmation & Apply to every chat', async () => {
    await openPermissionsForBot(page, 'Alpha');

    // Ask before contacting other bots (on by default)
    const askBotsToggle = page.getByTestId('ask-before-contacting-bots-toggle');
    await expect(askBotsToggle).toHaveAttribute('aria-checked', 'true');
    await askBotsToggle.click();
    await expect(askBotsToggle).toHaveAttribute('aria-checked', 'false');

    // 4-level approval selector
    await expect(page.getByTestId('autonomy-option-read_only')).toBeVisible();
    await expect(page.getByTestId('autonomy-option-ask_first')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('autonomy-option-auto_edits')).toBeVisible();
    await expect(page.getByTestId('autonomy-option-full_access')).toBeVisible();

    await page.getByTestId('autonomy-option-auto_edits').click();
    await expect(page.getByTestId('autonomy-option-auto_edits')).toHaveAttribute('aria-checked', 'true');

    // Full access requires plain-words confirmation before saving
    await page.getByTestId('autonomy-option-full_access').click();
    const fullAccessConfirm = page.getByTestId('full-access-confirm');
    await expect(fullAccessConfirm).toBeVisible();
    await expect(fullAccessConfirm).toContainText(
      'Acts without asking inside its sandbox and working folder.',
    );
    await expect(page.getByTestId('autonomy-option-auto_edits')).toHaveAttribute('aria-checked', 'true');

    await page.getByTestId('full-access-confirm-btn').click();
    await expect(fullAccessConfirm).toBeHidden();
    await expect(page.getByTestId('autonomy-option-full_access')).toHaveAttribute('aria-checked', 'true');

    // Apply to every chat
    await page.getByTestId('apply-approval-all-btn').click();
    await expect(page.getByTestId('apply-approval-receipt')).toContainText(/Applied to \d+ chat/);
  });

  test('3. Command allowlist add, edit, remove and wildcard rejection', async () => {
    await openPermissionsForBot(page, 'Alpha');
    await page.getByTestId('command-allowlist-row').click();
    await expect(page.getByTestId('panel-command-allowlist')).toBeVisible();

    // Wildcard rejected
    await page.getByTestId('allowlist-add-input').fill('npm test *');
    await page.getByTestId('allowlist-add-btn').click();
    await expect(page.getByTestId('allowlist-error')).toBeVisible();
    await expect(page.getByTestId('allowlist-error')).toContainText('Exact commands only');

    // Add exact command
    await page.getByTestId('allowlist-add-input').fill('npm test');
    await page.getByTestId('allowlist-add-btn').click();
    await expect(page.getByTestId('allowlist-entry-command').first()).toHaveText('npm test');

    // Edit command
    await page.getByTestId('allowlist-edit-btn').first().click();
    await page.getByTestId('allowlist-edit-input').fill('npm run lint');
    await page.getByTestId('allowlist-edit-save-btn').click();
    await expect(page.getByTestId('allowlist-entry-command').first()).toHaveText('npm run lint');

    // Remove command
    await page.getByTestId('allowlist-delete-btn').first().click();
    await expect(page.getByTestId('allowlist-empty')).toBeVisible();

    await page.getByTestId('allowlist-back-btn').click();
    await expect(page.getByTestId('panel-permissions')).toBeVisible();
  });

  test('4. Sending in my name policy and daily send counter', async () => {
    await openPermissionsForBot(page, 'Alpha');

    await expect(page.getByTestId('send-policy-ask_each_time')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('send-policy-never').click();
    await expect(page.getByTestId('send-policy-never')).toHaveAttribute('aria-checked', 'true');

    await page.getByTestId('send-policy-daily_limit').click();
    await expect(page.getByTestId('send-policy-daily_limit')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('send-usage-counter')).toHaveText('0 of 10 used today');

    await page.getByTestId('send-daily-limit-input').fill('15');
    await page.getByTestId('send-daily-limit-save-btn').click();
    await expect(page.getByTestId('send-usage-counter')).toHaveText('0 of 15 used today');
  });

  test('5. Global Settings > Bots defaults persist across reload', async () => {
    await page.getByTestId('open-settings-btn').click();
    await expect(page.getByTestId('settings-modal')).toBeVisible();

    await page.getByTestId('settings-nav-bots').click();
    await expect(page.getByTestId('tab-bots')).toBeVisible();

    await page.getByTestId('bot-defaults-autonomy-auto_edits').click();
    await expect(page.getByTestId('bot-defaults-autonomy-auto_edits')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    await page.getByTestId('bot-defaults-ask-bots-toggle').click();
    await expect(page.getByTestId('bot-defaults-ask-bots-toggle')).toHaveAttribute(
      'aria-checked',
      'false',
    );

    await page.getByTestId('bot-defaults-send-daily_limit').click();
    await expect(page.getByTestId('bot-defaults-daily-limit-row')).toBeVisible();
    await page.getByTestId('bot-defaults-daily-limit-input').fill('25');
    await page.getByTestId('bot-defaults-daily-limit-save-btn').click();
    await expect(page.getByTestId('bot-defaults-saved')).toBeVisible();

    await expect(page.getByTestId('bot-defaults-working-folder-mode')).toHaveText('Private');

    // Reload page and verify defaults persisted
    await page.reload();
    await expect(page.locator('[data-bot-name="Alpha"]')).toBeVisible({
      timeout: 15_000,
    });

    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-bots').click();
    await expect(page.getByTestId('bot-defaults-autonomy-auto_edits')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('bot-defaults-ask-bots-toggle')).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await expect(page.getByTestId('bot-defaults-send-daily_limit')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('bot-defaults-daily-limit-input')).toHaveValue('25');
  });
});
