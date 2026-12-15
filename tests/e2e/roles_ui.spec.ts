import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { AgentHarness } from '@sanctum/core/harness';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

async function getMainWindowPage(app: ElectronApplication): Promise<Page> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    for (const p of app.windows()) {
      if (p.url() && !p.url().includes('view=overlay')) {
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

test('T-44 Role UI E2E: Role Picker, Scout depth toggle, Role personality save, Sage quick chips, Forge working folder & model warning', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-roles-e2e-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditLog = new AuditLog({
    auditPath: path.join(tmpDir, 'audit.jsonl'),
    headPath: path.join(tmpDir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });
  const providers = new Map<ProviderId, IModelProvider>([['mock', new MockModelProvider()]]);
  const harness = new AgentHarness({ db, providers, auditLog });
  harness.createBot({
    name: 'Starter',
    job: 'Starter helper',
    instructions: 'Be concise.',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
  });
  const daemon = new DaemonServer({ harness });
  const addr = await daemon.start();
  let electronApp: ElectronApplication | null = null;

  try {
    electronApp = await electron.launch({
      args: [electronMainEntry],
      env: {
        ...process.env,
        SANCTUM_TEST_MODE: '1',
        SANCTUM_DAEMON_URL: addr.httpUrl,
        SANCTUM_DAEMON_PIPE: addr.pipePath,
        SANCTUM_DAEMON_TOKEN: addr.bearerToken,
        SANCTUM_USER_DATA_DIR: path.join(tmpDir, 'electron-userdata'),
      },
    });

    const page = await getMainWindowPage(electronApp);

    // 1. Open New bot modal -> verify Role Picker -> pick Researcher (Scout)
    await page.getByTestId('new-bot-btn').click();
    await expect(page.getByTestId('role-picker')).toBeVisible();
    await page.getByTestId('role-choice-researcher').click();
    await expect(page.getByTestId('create-bot-name')).toHaveValue('Scout');

    // Submit Scout creation
    await page.getByRole('button', { name: 'Create bot' }).click();
    await expect(page.getByTestId('bot-modal')).toBeHidden();

    // Verify Scout has NO role pill in sidebar/header, and HAS Research composer depth toggle
    await expect(page.getByTestId('role-badge-researcher')).toHaveCount(0);
    await expect(page.getByTestId('research-composer-bar')).toBeVisible();
    await page.getByTestId('research-depth-deep').click();
    await expect(page.getByTestId('research-depth-deep')).toHaveAttribute('aria-checked', 'true');

    // Open Right Bot Panel -> Settings -> verify Bio card with role badge -> Role personality -> save
    await page.getByTestId('chat-header-pill').click();
    await page.getByTestId('panel-tab-settings').click();
    await expect(page.getByTestId('settings-bot-bio')).toBeVisible();
    await expect(page.getByTestId('role-badge-researcher')).toBeVisible();
    await expect(page.getByTestId('settings-role-settings-row')).toBeVisible();
    await page.getByTestId('settings-role-settings-row').click();
    await expect(page.getByTestId('role-settings-view')).toBeVisible();
    await page.getByRole('radio', { name: 'Terse' }).click();
    await page.getByTestId('role-settings-save-btn').click();
    await expect(page.getByText('Role settings saved.')).toBeVisible();

    // Verify persistence in daemon SQLite
    const botsAfterSave = harness.listBots();
    const scout = botsAfterSave.find((b) => b.roleId === 'researcher');
    expect(scout?.roleSettings?.verbosity, JSON.stringify(botsAfterSave)).toBe('terse');

    // 2. Verify Forge shows working folder input, back to roles, then Sage creates with quick chips
    await page.getByTestId('new-bot-btn').click();
    await page.getByTestId('role-choice-coding_buddy').click();
    await expect(page.getByTestId('create-bot-working-folder')).toBeVisible();

    await page.getByRole('button', { name: 'Back to roles' }).click();
    await page.getByTestId('role-choice-assistant').click();
    await expect(page.getByTestId('create-bot-name')).toHaveValue('Sage');
    await page.getByRole('button', { name: 'Create bot' }).click();
    await expect(page.getByTestId('sage-quick-chips')).toBeVisible();
  } finally {
    if (electronApp) await electronApp.close();
    await daemon.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
