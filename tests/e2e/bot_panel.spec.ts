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
import { AuditLog, SecretsVault } from '@sanctum/core/security';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { RoutineEngine } from '@sanctum/core/routines';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

interface BotPanelFixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  mockContainer: MockContainerRuntime;
  routineEngine: RoutineEngine;
  harness: AgentHarness;
  daemon: DaemonServer;
  botId: string;
  routineId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startOfflinePanelDaemon(): Promise<BotPanelFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t09-e2e-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
  const secretsVault = new SecretsVault({ db });
  const mockProvider = new MockModelProvider({
    models: [
      {
        id: 'mock-qwen3:4b',
        name: 'Mock Qwen3 4B',
        providerId: 'mock',
        sizeBytes: 2_600_000_000,
        parameterSize: '4B',
        quantization: 'Q4_K_M',
        family: 'qwen3',
      },
      {
        id: 'mock-qwen2.5:14b',
        name: 'Mock Qwen2.5 14B',
        providerId: 'mock',
        sizeBytes: 8_800_000_000,
        parameterSize: '14B',
        quantization: 'Q4_K_M',
        family: 'qwen2.5',
      },
    ],
  });
  const mockContainer = new MockContainerRuntime();

  const readPricesTool: HarnessTool = {
    name: 'read_prices',
    description: 'Read local competitor price sheet',
    parameters: {
      type: 'object',
      properties: { shop: { type: 'string' } },
      required: ['shop'],
    },
    riskClass: 'read',
    execute: async (args) => JSON.stringify({ shop: args.shop, price: 28 }),
  };

  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: mockContainer,
    tools: [readPricesTool],
  });

  const routineEngine = new RoutineEngine({
    db,
    harness,
    auditLog,
  });

  const bot = harness.createBot({
    name: 'Nova',
    job: 'Tracks competitor prices',
    instructions: 'Always compare shipping costs.',
    avatar: 'cobalt',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_read_only',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const routine = routineEngine.upsert({
    botId: bot.id,
    name: 'Monday price check',
    prompt: 'Check competitor mug prices and summarize.',
    triggerType: 'daily_weekdays',
    schedule: { days: [1, 2, 3, 4, 5], hour: 9, minute: 0 },
    keepAwakeAc: false,
    catchupLimitHours: 12,
    enabled: true,
  });

  const daemon = new DaemonServer({
    harness,
    containerRuntime: mockContainer,
    routineEngine,
    secretsVault,
    dataDir: tmpDir,
  });
  const addr = await daemon.start();

  return {
    tmpDir,
    mockProvider,
    mockContainer,
    routineEngine,
    harness,
    daemon,
    botId: bot.id,
    routineId: routine.id,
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
    const pages = app.windows();
    for (const p of pages) {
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

test('T-09 Right Bot Panel: Overview, Computer Take Control, Routines, Memory, Permissions, Model switch, Usage & Activity Log', async () => {
  const fixture = await startOfflinePanelDaemon();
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
    await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();

    // Send a chat message with a tool call so chat history, usage, and activity log are populated
    fixture.mockProvider.enqueueTurns([
      {
        toolCalls: [
          {
            id: 'call_prices_1',
            name: 'read_prices',
            arguments: { shop: 'Juniper Lane' },
          },
        ],
        usage: { promptTokens: 120, completionTokens: 35 },
      },
      {
        content: 'Juniper Lane charges 28 for a 350 ml mug.',
        usage: { promptTokens: 150, completionTokens: 25 },
      },
    ]);

    const composer = page.getByTestId('composer-input');
    await composer.fill('Check Juniper Lane mug price');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Juniper Lane charges 28 for a 350 ml mug.',
    );

    // 1. Open and close right panel (316px)
    await page.getByTestId('chat-header-pill').click();
    const rightPanel = page.getByTestId('right-panel');
    await expect(rightPanel).toBeVisible();
    await expect
      .poll(async () => (await rightPanel.boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(310);
    const box = await rightPanel.boundingBox();
    expect(box?.width).toBeLessThanOrEqual(322);

    await page.getByTestId('panel-close-btn').click();
    await expect(rightPanel).toHaveCount(0);

    // Re-open right panel
    await page.getByTestId('chat-header-pill').click();
    await expect(rightPanel).toBeVisible();

    // 2. Switch all 3 pills (Overview, Computer, Settings)
    await expect(page.getByTestId('panel-overview')).toBeVisible();
    await page.getByTestId('panel-tab-computer').click();
    await expect(page.getByTestId('panel-computer')).toBeVisible();
    await page.getByTestId('panel-tab-settings').click();
    await expect(page.getByTestId('panel-settings')).toBeVisible();
    await page.getByTestId('panel-tab-overview').click();
    await expect(page.getByTestId('panel-overview')).toBeVisible();

    // 3. Drill into Routines, toggle routine, verify persisted state, and go back with <
    await page.getByTestId('overview-routines-row').click();
    await expect(page.getByTestId('panel-routines')).toBeVisible();
    const routineToggle = page.getByTestId(`routine-toggle-${fixture.routineId}`);
    await expect(routineToggle).toHaveAttribute('aria-checked', 'true');
    await routineToggle.click();
    await expect(routineToggle).toHaveAttribute('aria-checked', 'false');
    expect(fixture.routineEngine.getById(fixture.routineId)?.enabled).toBe(false);

    await page.getByTestId('panel-back-btn').click();
    await expect(page.getByTestId('panel-overview')).toBeVisible();

    // 4. Drill into Memory: add, edit, and delete a memory note (verifying N/200 counter)
    await page.getByTestId('overview-memory-row').click();
    await expect(page.getByTestId('panel-memory')).toBeVisible();
    await expect(page.getByTestId('memory-counter')).toHaveText('0 / 200');

    // Add first note (will keep it to verify preservation across model switch)
    await page.getByTestId('add-memory-btn').click();
    await page.getByTestId('memory-content-input').fill('Prefers free shipping comparisons.');
    await page.getByTestId('memory-save-btn').click();
    await expect(page.getByTestId('memory-counter')).toHaveText('1 / 200');
    await expect(page.getByTestId('memory-list')).toContainText(
      'Prefers free shipping comparisons.',
    );

    // Add second note, edit it, then delete it
    await page.getByTestId('add-memory-btn').click();
    await page.getByTestId('memory-content-input').fill('Temporary note to edit');
    await page.getByTestId('memory-save-btn').click();
    await expect(page.getByTestId('memory-counter')).toHaveText('2 / 200');

    const memoriesAfterAdd = fixture.harness.listMemories(fixture.botId);
    const tempMem = memoriesAfterAdd.find((m) => m.content === 'Temporary note to edit');
    expect(tempMem).toBeTruthy();

    await page.getByTestId(`memory-edit-btn-${tempMem!.id}`).click();
    await page.getByTestId('memory-edit-input').fill('Edited temporary note');
    await page.getByTestId('memory-edit-save-btn').click();
    await expect(page.getByTestId('memory-list')).toContainText('Edited temporary note');

    await page.getByTestId(`memory-delete-btn-${tempMem!.id}`).click();
    await expect(page.getByTestId('memory-counter')).toHaveText('1 / 200');
    await expect(page.getByTestId('memory-list')).not.toContainText('Edited temporary note');

    await page.getByTestId('panel-back-btn').click();

    // 5. Computer tab: Start -> Take control (pausedForHuman) -> Hand back (resumes)
    await page.getByTestId('panel-tab-computer').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Asleep');

    await page.getByTestId('computer-start-btn').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Running');
    expect(fixture.mockContainer.getSession(fixture.botId)?.status).toBe('running');

    await page.getByTestId('computer-takeover-btn').click();
    await expect(page.getByTestId('computer-takeover-banner')).toBeVisible();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Paused');
    expect(fixture.mockContainer.getSession(fixture.botId)?.status).toBe('paused_for_human');

    await page.getByTestId('computer-handback-btn').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Running');
    expect(fixture.mockContainer.getSession(fixture.botId)?.status).toBe('running');

    // 6. Settings -> Permissions (update autonomy + Sending in my name over Named Pipe)
    await page.getByTestId('panel-tab-settings').click();
    await page.getByTestId('settings-permissions-row').click();
    await expect(page.getByTestId('panel-permissions')).toBeVisible();
    await page.getByTestId('autonomy-option-auto_edits').click();
    await expect(page.getByTestId('autonomy-option-auto_edits')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.getByTestId('send-policy-daily_limit').click();
    await expect(page.getByTestId('send-policy-daily_limit')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(fixture.harness.getBot(fixture.botId)?.autonomyLevel).toBe('auto_edits');
    expect(fixture.harness.getBot(fixture.botId)?.sendPolicy).toBe('daily_limit');
    await page.getByTestId('panel-back-btn').click();

    // 7. Overview -> Model: switch bot's model and verify chat history & memories remain 100% preserved
    await page.getByTestId('panel-tab-overview').click();
    await page.getByTestId('overview-model-row').click();
    await expect(page.getByTestId('panel-model')).toBeVisible();
    await page.getByTestId('model-option-mock-qwen2.5:14b').click();
    await expect(page.getByTestId('model-switched-notice')).toBeVisible();
    expect(fixture.harness.getBot(fixture.botId)?.modelId).toBe('mock-qwen2.5:14b');

    // Chat history still intact in center pane
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Juniper Lane charges 28 for a 350 ml mug.',
    );
    // Memory note still intact
    expect(fixture.harness.listMemories(fixture.botId)).toHaveLength(1);
    expect(fixture.harness.listMemories(fixture.botId)[0]?.content).toBe(
      'Prefers free shipping comparisons.',
    );

    await page.getByTestId('panel-back-btn').click();

    // 8. Overview -> Usage & Activity Log
    await page.getByTestId('panel-tab-overview').click();
    await expect(page.getByTestId('overview-model-value')).toHaveText('mock-qwen2.5:14b');

    await page.getByTestId('overview-usage-row').click();
    await expect(page.getByTestId('panel-usage')).toBeVisible();
    await expect(page.getByTestId('usage-runs-count')).toHaveText('1');
    await expect(page.getByTestId('usage-tools-count')).toHaveText('1');
    await page.getByTestId('panel-back-btn').click();

    await page.getByTestId('overview-activity-row').click();
    await expect(page.getByTestId('panel-activity')).toBeVisible();
    await expect(page.getByTestId('activity-list')).toContainText('read_prices');

    // 9. Verify 0 outbound non-localhost requests in session.webRequest
    const egressStats = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(egressStats.blockedCount).toBe(0);
    expect(egressStats.blockedUrls).toEqual([]);
  } finally {
    if (electronApp) {
      await electronApp.close();
    }
    await fixture.cleanup();
  }
});
