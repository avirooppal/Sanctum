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
import { openDatabase, type DatabaseHandle } from '@sanctum/core/storage';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

interface ChiefUiFixture {
  tmpDir: string;
  db: DatabaseHandle;
  harness: AgentHarness;
  daemon: DaemonServer;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  alphaBotId: string;
  pohBotId: string;
  alphaThreadId: string;
  cleanup: () => Promise<void>;
}

async function startFixture(): Promise<ChiefUiFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-v14-chief-ui-'));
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
    job: 'Primary coordinator',
    instructions: 'Be concise.',
    avatar: 'cobalt',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'ask_first',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const poh = harness.createBot({
    name: 'Poh',
    job: 'Test engineer',
    instructions: 'Write thorough tests.',
    avatar: 'emerald',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'ask_first',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const alphaThread = harness.createThread({
    kind: 'direct',
    title: 'Alpha Main',
    primaryBotId: alpha.id,
  });
  harness.createThread({
    kind: 'direct',
    title: 'Poh Main',
    primaryBotId: poh.id,
  });

  const daemon = new DaemonServer({ harness });
  const addr = await daemon.start();

  return {
    tmpDir,
    db,
    harness,
    daemon,
    httpUrl: addr.httpUrl,
    pipePath: addr.pipePath,
    bearerToken: addr.bearerToken,
    alphaBotId: alpha.id,
    pohBotId: poh.id,
    alphaThreadId: alphaThread.id,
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

async function openSettingsForBot(page: Page, botName: string): Promise<void> {
  await page.locator(`[data-bot-name="${botName}"]`).click();
  const panel = page.getByTestId('right-panel');
  if ((await panel.count()) === 0) {
    await page.getByTestId('chat-header-pill').click();
    await expect(panel).toBeVisible();
  }
  const backBtn = page.getByTestId('panel-back-btn');
  if (await backBtn.isVisible().catch(() => false)) {
    await backBtn.click();
  }
  await page.getByTestId('panel-tab-settings').click();
  await expect(page.getByTestId('panel-settings')).toBeVisible();
}

async function openPermissionsForBot(page: Page, botName: string): Promise<void> {
  await openSettingsForBot(page, botName);
  await page.getByTestId('settings-permissions-row').click();
  await expect(page.getByTestId('panel-permissions')).toBeVisible();
}

test.describe('T-28: Chief of Staff UI, Delegation Lines, Waiting Indicator & Small-Model Warning', () => {
  test('pinned badge, atomic transfer, removal, delegation line, waiting indicator, worker approval & small-model warning', async () => {
    const fixture = await startFixture();
    let app: ElectronApplication | undefined;

    try {
      app = await electron.launch({
        args: [electronMainEntry],
        env: {
          ...process.env,
          SANCTUM_TEST_MODE: '1',
          SANCTUM_DAEMON_URL: fixture.httpUrl,
          SANCTUM_DAEMON_PIPE: fixture.pipePath,
          SANCTUM_DAEMON_TOKEN: fixture.bearerToken,
        },
      });

      const page = await getMainWindow(app);
      await page.setViewportSize({ width: 1280, height: 820 });

      // Wait for bots to render
      const contactRows = page.locator('[data-testid^="contact-row-"]');
      await expect(contactRows).toHaveCount(2, { timeout: 15_000 });

      // Initially Alpha is first, Poh is second, and no Chief badge exists
      await expect(contactRows.nth(0)).toHaveAttribute('data-bot-name', 'Alpha');
      await expect(contactRows.nth(1)).toHaveAttribute('data-bot-name', 'Poh');
      await expect(page.getByTestId('chief-badge')).toHaveCount(0);

      // 1. Promote Poh (second in list) -> Poh is pinned at top with chief-badge
      await openPermissionsForBot(page, 'Poh');
      await page.getByTestId('chief-of-staff-toggle').click();
      await expect(contactRows.nth(0)).toHaveAttribute('data-bot-name', 'Poh');
      await expect(contactRows.nth(0).getByTestId('chief-badge')).toBeVisible();
      await expect(contactRows.nth(0).getByTestId('chief-badge')).toContainText('Chief');
      await expect(page.getByTestId('chief-badge')).toHaveCount(1);

      // 2. Transfer Chief from Poh to Alpha -> Alpha moves to top with chief-badge
      await openPermissionsForBot(page, 'Alpha');
      await page.getByTestId('chief-of-staff-toggle').click();
      await expect(page.getByTestId('chief-transfer-confirm')).toBeVisible();
      await page.getByTestId('chief-transfer-confirm-btn').click();
      await expect(contactRows.nth(0)).toHaveAttribute('data-bot-name', 'Alpha');
      await expect(contactRows.nth(0).getByTestId('chief-badge')).toBeVisible();
      await expect(page.getByTestId('chief-badge')).toHaveCount(1);

      // 3. Empirical Small-Model Warning (< 2B)
      // Alpha currently uses mock-qwen3:4b -> warning must NOT be visible
      await expect(page.getByTestId('chief-small-model-warning')).toHaveCount(0);
      await expect(page.getByTestId('chief-small-model-warning-chat')).toHaveCount(0);

      // Switch Alpha's model to sub-2B (mock-smollm2:135m) via IPC & reload bot state
      await page.evaluate(async (botId) => {
        await window.sanctum.updateBot(botId, { modelId: 'mock-smollm2:135m' });
      }, fixture.alphaBotId);
      await page.reload();
      await expect(contactRows.nth(0)).toHaveAttribute('data-bot-name', 'Alpha');
      await expect(page.getByTestId('chief-small-model-warning-chat')).toBeVisible();
      await expect(page.getByTestId('chief-small-model-warning-chat')).toContainText('< 2B');

      await openPermissionsForBot(page, 'Alpha');
      await expect(page.getByTestId('chief-small-model-warning')).toBeVisible();
      await expect(page.getByTestId('chief-small-model-warning')).toContainText('< 2B');

      // Switch back to mock-qwen3:4b -> warning hides
      await page.evaluate(async (botId) => {
        await window.sanctum.updateBot(botId, { modelId: 'mock-qwen3:4b' });
      }, fixture.alphaBotId);
      await page.reload();
      await expect(contactRows.nth(0)).toHaveAttribute('data-bot-name', 'Alpha');
      await expect(page.getByTestId('chief-small-model-warning-chat')).toHaveCount(0);

      // 4. Delegation chat line ("Asked Poh to write unit tests") & Waiting-on typing indicator
      const runId = `run_delegate_${crypto.randomUUID().slice(0, 8)}`;
      const nowIso = new Date().toISOString();
      fixture.db
        .prepare(
          `INSERT INTO runs (id, thread_id, bot_id, trigger_kind, model_id, status, tainted, started_at)
           VALUES (?, ?, ?, 'chat', 'mock-qwen3:4b', 'running', 0, ?)`,
        )
        .run(runId, fixture.alphaThreadId, fixture.alphaBotId, nowIso);

      const invId = `tinv_${crypto.randomUUID().slice(0, 8)}`;
      fixture.db
        .prepare(
          `INSERT INTO tool_invocations
             (id, run_id, thread_id, bot_id, call_id, tool_name, power_id, summary, detail_json, status, created_at)
           VALUES (?, ?, ?, ?, 'call_delegate_1', 'delegate_task', 'other_bots', 'Run delegate_task', ?, 'running', ?)`,
        )
        .run(
          invId,
          runId,
          fixture.alphaThreadId,
          fixture.alphaBotId,
          JSON.stringify({
            args: { botName: 'Poh', task: 'write unit tests for billing' },
          }),
          nowIso,
        );

      await page.reload();
      await page.locator('[data-bot-name="Alpha"]').click();

      const toolLine = page.getByTestId('tool-action-line-call_delegate_1');
      await expect(toolLine).toBeVisible({ timeout: 10_000 });
      await expect(toolLine).toContainText('Asked Poh to write unit tests for billing');

      const typingIndicator = page.getByTestId('typing-indicator');
      await expect(typingIndicator).toBeVisible();
      await expect(page.getByTestId('typing-waiting-on')).toContainText('Waiting on Poh...');

      // 5. Worker-forwarded approval card clearly labels the worker bot's name
      const approvalId = `appr_${crypto.randomUUID().slice(0, 8)}`;
      const approvalArgsJson = JSON.stringify({ path: 'billing.test.ts', content: 'test()' });
      const approvalArgsSha256 = crypto
        .createHash('sha256')
        .update(approvalArgsJson)
        .digest('hex');
      fixture.db
        .prepare(
          `INSERT INTO approvals
             (id, run_id, bot_id, call_id, tool_name, risk_category, summary_text, args_json, args_sha256, status)
           VALUES (?, ?, ?, 'call_edit_1', 'edit_file', 'permission', '[Poh] Edit billing.test.ts', ?, ?, 'pending')`,
        )
        .run(
          approvalId,
          runId,
          fixture.alphaBotId,
          approvalArgsJson,
          approvalArgsSha256,
        );

      await page.reload();
      await page.locator('[data-bot-name="Alpha"]').click();

      const approvalCard = page.getByTestId(`approval-card-${approvalId}`);
      await expect(approvalCard).toBeVisible({ timeout: 10_000 });
      await expect(approvalCard.getByTestId('approval-worker-label')).toHaveText('From Poh');
      await expect(approvalCard).toContainText('Edit billing.test.ts');

      // 6. Remove chief of staff via Settings -> Actions removes pin & badge
      await openSettingsForBot(page, 'Alpha');
      await page.getByTestId('settings-remove-chief-row').click();
      await expect(page.getByTestId('chief-badge')).toHaveCount(0);
    } finally {
      if (app) {
        await app.close();
      }
      await fixture.cleanup();
    }
  });
});
