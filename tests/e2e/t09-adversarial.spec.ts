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
import { MAX_MEMORY_CHARS, type IModelProvider, type ProviderId } from '@sanctum/contracts';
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
const panelDir = path.join(repoRoot, 'apps/desktop/renderer/components/panel');
const rightPanelShellFile = path.join(
  repoRoot,
  'apps/desktop/renderer/components/RightPanelShell.tsx',
);
const appCssFile = path.join(repoRoot, 'apps/desktop/renderer/styles/app.css');

interface AdversarialPanelFixture {
  tmpDir: string;
  db: ReturnType<typeof openDatabase>;
  mockProvider: MockModelProvider;
  mockContainer: MockContainerRuntime;
  routineEngine: RoutineEngine;
  harness: AgentHarness;
  daemon: DaemonServer;
  botId: string;
  seedRoutineId: string;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startAdversarialPanelDaemon(): Promise<AdversarialPanelFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t09-adv-'));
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

  const echoTool: HarnessTool = {
    name: 'echo_probe',
    description: 'Echo a local probe string',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    riskClass: 'read',
    execute: async (args) => JSON.stringify({ echoed: args.text }),
  };

  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: mockContainer,
    tools: [echoTool],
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
    autonomyLevel: 'ask_first',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  const seedRoutine = routineEngine.upsert({
    botId: bot.id,
    name: 'Seed weekday check',
    prompt: 'Check baseline prices.',
    triggerType: 'daily_weekdays',
    schedule: { days: [1, 2, 3, 4, 5], hour: 9, minute: 0 },
    keepAwakeAc: false,
    catchupLimitHours: 12,
    enabled: true,
  });

  // Seed an adversarial XSS activity log entry directly in SQLite
  db.prepare(
    `INSERT INTO activity_events (id, bot_id, run_id, kind, summary, detail_json, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?)`,
  ).run(
    'act_xss_probe_1',
    bot.id,
    'tool_call',
    'Tool output <img src=x onerror="window.__xss=3"><script>window.__xss=4</script>',
    '{}',
    new Date().toISOString(),
  );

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
    db,
    mockProvider,
    mockContainer,
    routineEngine,
    harness,
    daemon,
    botId: bot.id,
    seedRoutineId: seedRoutine.id,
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

test.describe('T-09 Adversarial QA: Memory, XSS, Permissions, Model Switch, Computer, Routines & Design', () => {
  let fixture: AdversarialPanelFixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startAdversarialPanelDaemon();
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
    await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible();

    // Send a baseline chat message so we can verify 100% message preservation across model switch
    fixture.mockProvider.enqueueTurns([
      {
        content: 'Baseline history message preserved across model switches.',
        usage: { promptTokens: 40, completionTokens: 12 },
      },
    ]);
    const composer = page.getByTestId('composer-input');
    await composer.fill('Remember this baseline message');
    await composer.press('Enter');
    await expect(page.getByTestId('chat-stream')).toContainText(
      'Baseline history message preserved across model switches.',
    );
  });

  test.afterAll(async () => {
    if (electronApp) {
      await electronApp.close();
    }
    if (fixture) {
      await fixture.cleanup();
    }
  });

  test('1. Memory Cap, Bad Input Enforcement & XSS Escaping (Memory, Routines, Activity Log)', async () => {
    // Open right panel -> Memory
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    await page.getByTestId('overview-memory-row').click();
    await expect(page.getByTestId('panel-memory')).toBeVisible();

    // 1a. Empty & whitespace-only memory note blocked
    await page.getByTestId('add-memory-btn').click();
    const saveBtn = page.getByTestId('memory-save-btn');
    const contentInput = page.getByTestId('memory-content-input');

    await expect(saveBtn).toBeDisabled();
    await contentInput.fill('     ');
    await expect(saveBtn).toBeDisabled();

    // Also verify direct IPC/daemon rejects empty memory cleanly without crash
    const emptyApiRes = await page.evaluate(
      (botId) =>
        window.sanctum.createMemory(botId, {
          category: 'fact',
          content: '   ',
          provenance: 'user',
        }),
      fixture.botId,
    );
    expect(emptyApiRes.ok).toBe(false);
    expect(fixture.harness.listMemories(fixture.botId)).toHaveLength(0);

    // 1b. >500-char memory note is clamped in UI and handled cleanly by daemon without crash
    const longText = 'A'.repeat(650);
    await contentInput.fill(longText);
    const actualUiValue = await contentInput.inputValue();
    expect(actualUiValue.length).toBeLessThanOrEqual(MAX_MEMORY_CHARS);
    expect(actualUiValue.length).toBe(MAX_MEMORY_CHARS);

    await saveBtn.click();
    await expect(page.getByTestId('memory-counter')).toHaveText('1 / 200');
    const savedLong = fixture.harness.listMemories(fixture.botId)[0];
    expect(savedLong).toBeTruthy();
    expect(savedLong!.content.length).toBeLessThanOrEqual(MAX_MEMORY_CHARS);

    // Direct IPC bypass with >500-char payload must clamp or reject cleanly (never crash)
    const overLimitApiRes = await page.evaluate(
      ({ botId, content }) =>
        window.sanctum.createMemory(botId, {
          category: 'fact',
          content,
          provenance: 'user',
        }),
      { botId: fixture.botId, content: 'B'.repeat(650) },
    );
    if (overLimitApiRes.ok && overLimitApiRes.data.memory) {
      expect(overLimitApiRes.data.memory.content.length).toBeLessThanOrEqual(MAX_MEMORY_CHARS);
      // Clean up the extra memory so UI state stays synchronized
      await page.evaluate(
        ({ botId, memId }) => window.sanctum.deleteMemory(botId, memId),
        { botId: fixture.botId, memId: overLimitApiRes.data.memory.id },
      );
    } else {
      expect(overLimitApiRes.status).toBeGreaterThanOrEqual(400);
    }

    // 1c. XSS payload in memory note
    const memXss = '<img src=x onerror="window.__xss=1">';
    await page.getByTestId('add-memory-btn').click();
    await page.getByTestId('memory-content-input').fill(memXss);
    await page.getByTestId('memory-save-btn').click();
    await expect(page.getByTestId('memory-list')).toContainText(memXss);

    // 1d. XSS payload in routine name
    await page.getByTestId('panel-back-btn').click();
    await page.getByTestId('overview-routines-row').click();
    await expect(page.getByTestId('panel-routines')).toBeVisible();

    const routineXss = '<script>window.__xss=2</script>';
    await page.getByTestId('new-routine-btn').click();
    await page.getByTestId('routine-name-input').fill(routineXss);
    await page.getByTestId('routine-prompt-input').fill('Safe prompt text');
    await page.getByTestId('routine-save-btn').click();
    await expect(page.getByTestId('panel-routines')).toContainText(routineXss);

    // 1e. XSS payload in activity log summary
    await page.getByTestId('panel-back-btn').click();
    await page.getByTestId('overview-activity-row').click();
    await expect(page.getByTestId('panel-activity')).toBeVisible();
    await expect(page.getByTestId('activity-list')).toContainText(
      '<img src=x onerror="window.__xss=3">',
    );
    await expect(page.getByTestId('activity-list')).toContainText(
      '<script>window.__xss=4</script>',
    );

    // Verify zero XSS execution and zero injected <script> / img[onerror] inside right panel
    const xssAudit = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const panel = document.querySelector('[data-testid="right-panel"]');
      return {
        xssFlag: w.__xss,
        scriptCount: panel ? panel.querySelectorAll('script').length : -1,
        onerrorImgCount: panel ? panel.querySelectorAll('img[onerror]').length : -1,
      };
    });
    expect(xssAudit.xssFlag).toBeUndefined();
    expect(xssAudit.scriptCount).toBe(0);
    expect(xssAudit.onerrorImgCount).toBe(0);

    // Return to overview
    await page.getByTestId('panel-back-btn').click();
    await expect(page.getByTestId('panel-overview')).toBeVisible();
  });

  test('2. Permissions Persistence via Named Pipe & Model Switch Integrity', async () => {
    // Ensure panel is open
    if ((await page.getByTestId('right-panel').count()) === 0) {
      await page.getByTestId('chat-header-pill').click();
      await expect(page.getByTestId('right-panel')).toBeVisible();
    }

    // Drill into Settings -> Permissions
    await page.getByTestId('panel-tab-settings').click();
    await page.getByTestId('settings-permissions-row').click();
    await expect(page.getByTestId('panel-permissions')).toBeVisible();

    // Initial state should be ask_first & sendPolicy = ask_each_time
    await expect(page.getByTestId('autonomy-option-ask_first')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('send-policy-ask_each_time')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Change autonomy level ask_first -> full_access (confirming plain-words prompt) and set sendPolicy -> daily_limit
    await page.getByTestId('autonomy-option-full_access').click();
    await expect(page.getByTestId('full-access-confirm')).toBeVisible();
    await page.getByTestId('full-access-confirm-btn').click();
    await expect(page.getByTestId('autonomy-option-full_access')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.getByTestId('send-policy-daily_limit').click();
    await expect(page.getByTestId('send-policy-daily_limit')).toHaveAttribute(
      'aria-checked',
      'true',
    );

    // Verify persisted in SQLite directly
    const dbBotRow = fixture.db
      .prepare('SELECT autonomy_level, send_policy FROM bots WHERE id = ?')
      .get(fixture.botId) as { autonomy_level: string; send_policy: string } | undefined;
    expect(dbBotRow?.autonomy_level).toBe('full_access');
    expect(dbBotRow?.send_policy).toBe('daily_limit');

    // Close and reopen panel from drill-down, then back out and re-enter Permissions to verify persistence
    await page.getByTestId('panel-close-btn').click();
    await expect(page.getByTestId('right-panel')).toHaveCount(0);
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    // If panel resumed on permissions drill-down, verify state and navigate back & re-enter
    if ((await page.getByTestId('panel-back-btn').count()) > 0) {
      await page.getByTestId('panel-back-btn').click();
    }
    await page.getByTestId('panel-tab-settings').click();
    await page.getByTestId('settings-permissions-row').click();
    await expect(page.getByTestId('autonomy-option-full_access')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await expect(page.getByTestId('send-policy-daily_limit')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.getByTestId('panel-back-btn').click();

    // Capture exact counts before model switch
    const threadsBefore = fixture.harness.listThreads(fixture.botId);
    expect(threadsBefore.length).toBeGreaterThan(0);
    const messagesBefore = fixture.harness.listMessages(threadsBefore[0]!.id);
    const memoriesBefore = fixture.harness.listMemories(fixture.botId);
    const routinesBefore = fixture.routineEngine.listForBot(fixture.botId);
    expect(messagesBefore.length).toBeGreaterThanOrEqual(2);
    expect(memoriesBefore.length).toBeGreaterThanOrEqual(2);
    expect(routinesBefore.length).toBeGreaterThanOrEqual(2);

    // Switch model: mock-qwen3:4b -> mock-qwen2.5:14b
    await page.getByTestId('panel-tab-overview').click();
    await page.getByTestId('overview-model-row').click();
    await expect(page.getByTestId('panel-model')).toBeVisible();
    await page.getByTestId('model-option-mock-qwen2.5:14b').click();
    await expect(page.getByTestId('model-switched-notice')).toBeVisible();

    // Verify 100% of messages, memories, routines, and permissions are preserved
    const botAfter = fixture.harness.getBot(fixture.botId);
    expect(botAfter?.modelId).toBe('mock-qwen2.5:14b');
    expect(botAfter?.autonomyLevel).toBe('full_access');
    expect(botAfter?.sendPolicy).toBe('daily_limit');

    const messagesAfter = fixture.harness.listMessages(threadsBefore[0]!.id);
    const memoriesAfter = fixture.harness.listMemories(fixture.botId);
    const routinesAfter = fixture.routineEngine.listForBot(fixture.botId);

    expect(messagesAfter.map((m) => m.id)).toEqual(messagesBefore.map((m) => m.id));
    expect(memoriesAfter.map((m) => m.id)).toEqual(memoriesBefore.map((m) => m.id));
    expect(routinesAfter.map((r) => r.id)).toEqual(routinesBefore.map((r) => r.id));

    await expect(page.getByTestId('chat-stream')).toContainText(
      'Baseline history message preserved across model switches.',
    );

    await page.getByTestId('panel-back-btn').click();
  });

  test('3. Computer Takeover / Hand Back, Put to Sleep & Localhost-Only noVNC', async () => {
    if ((await page.getByTestId('right-panel').count()) === 0) {
      await page.getByTestId('chat-header-pill').click();
      await expect(page.getByTestId('right-panel')).toBeVisible();
    }
    if ((await page.getByTestId('panel-back-btn').count()) > 0) {
      await page.getByTestId('panel-back-btn').click();
    }

    await page.getByTestId('panel-tab-computer').click();
    await expect(page.getByTestId('panel-computer')).toBeVisible();

    // Starts Asleep
    await expect(page.getByTestId('computer-status-pill')).toContainText('Asleep');
    expect(fixture.mockContainer.getSession(fixture.botId)).toBeUndefined();

    // Start now -> Running
    await page.getByTestId('computer-start-btn').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Running');
    expect(fixture.mockContainer.getSession(fixture.botId)?.status).toBe('running');

    // Verify rendered noVNC URL and any iframes point ONLY to localhost / 127.0.0.1
    const novncAudit = await page.evaluate(() => {
      const urlEl = document.querySelector('.screen-url');
      const iframes = Array.from(document.querySelectorAll('iframe'));
      return {
        displayedUrl: urlEl?.textContent?.trim() ?? '',
        iframeSrcs: iframes.map((f) => f.getAttribute('src') ?? ''),
      };
    });
    expect(novncAudit.displayedUrl).toMatch(/^(?:wss?|http):\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i);
    for (const src of novncAudit.iframeSrcs) {
      if (src) {
        expect(src).toMatch(/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i);
      }
    }

    // Take control -> containerRuntime MUST actually be paused_for_human
    await page.getByTestId('computer-takeover-btn').click();
    await expect(page.getByTestId('computer-takeover-banner')).toBeVisible();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Paused');
    expect(fixture.mockContainer.getSession(fixture.botId)?.status).toBe('paused_for_human');

    // Hand back -> containerRuntime MUST actually resume to running
    await page.getByTestId('computer-handback-btn').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Running');
    await expect(page.getByTestId('computer-takeover-banner')).toHaveCount(0);
    expect(fixture.mockContainer.getSession(fixture.botId)?.status).toBe('running');

    // Put to sleep -> containerRuntime MUST actually stop and UI returns to Asleep
    await page.getByTestId('computer-stop-btn').click();
    await expect(page.getByTestId('computer-status-pill')).toContainText('Asleep');
    await expect(page.getByTestId('computer-start-btn')).toBeVisible();
    const sessionAfterStop = fixture.mockContainer.getSession(fixture.botId);
    expect(!sessionAfterStop || sessionAfterStop.status === 'stopped').toBe(true);

    // Zero outbound non-localhost requests in session.webRequest
    const egressStats = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(egressStats.blockedCount).toBe(0);
    expect(egressStats.blockedUrls).toEqual([]);
  });

  test('4. Routines Bad Input Rejection, Create with AC Keep-Awake & Catch-Up, Toggle & Delete', async () => {
    if ((await page.getByTestId('right-panel').count()) === 0) {
      await page.getByTestId('chat-header-pill').click();
      await expect(page.getByTestId('right-panel')).toBeVisible();
    }
    if ((await page.getByTestId('panel-back-btn').count()) > 0) {
      await page.getByTestId('panel-back-btn').click();
    }

    await page.getByTestId('panel-tab-overview').click();
    await page.getByTestId('overview-routines-row').click();
    await expect(page.getByTestId('panel-routines')).toBeVisible();

    const initialCount = fixture.routineEngine.listForBot(fixture.botId).length;

    // 4a. Reject empty name + empty prompt
    await page.getByTestId('new-routine-btn').click();
    await expect(page.getByTestId('routine-editor')).toBeVisible();
    await page.getByTestId('routine-save-btn').click();
    await expect(page.locator('[role="alert"]')).toContainText('name and instructions');
    expect(fixture.routineEngine.listForBot(fixture.botId)).toHaveLength(initialCount);

    // 4b. Reject whitespace-only name with valid prompt
    await page.getByTestId('routine-name-input').fill('   ');
    await page.getByTestId('routine-prompt-input').fill('Valid instructions');
    await page.getByTestId('routine-save-btn').click();
    await expect(page.locator('[role="alert"]')).toContainText('name and instructions');
    expect(fixture.routineEngine.listForBot(fixture.botId)).toHaveLength(initialCount);

    // 4c. Reject valid name with empty prompt
    await page.getByTestId('routine-name-input').fill('Valid Name');
    await page.getByTestId('routine-prompt-input').fill('   ');
    await page.getByTestId('routine-save-btn').click();
    await expect(page.locator('[role="alert"]')).toContainText('name and instructions');
    expect(fixture.routineEngine.listForBot(fixture.botId)).toHaveLength(initialCount);

    // 4d. Create valid routine with keep_awake_ac = true and catchup_limit_hours = 6
    await page.getByTestId('routine-name-input').fill('Nightly AC audit');
    await page.getByTestId('routine-prompt-input').fill('Audit local files and summarize.');
    await page.getByTestId('routine-keep-awake-toggle').click();
    await expect(page.getByTestId('routine-keep-awake-toggle')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.getByTestId('routine-catchup-input').fill('6');
    await page.getByTestId('routine-save-btn').click();

    await expect(page.getByTestId('panel-routines')).toBeVisible();
    await expect(page.getByTestId('panel-routines')).toContainText('Nightly AC audit');

    const created = fixture.routineEngine
      .listForBot(fixture.botId)
      .find((r) => r.name === 'Nightly AC audit');
    expect(created).toBeTruthy();
    expect(created!.keepAwakeAc).toBe(true);
    expect(created!.catchupLimitHours).toBe(6);
    expect(created!.enabled).toBe(true);

    // 4e. Toggle routine off and back on, verifying persistence in RoutineEngine
    const toggleBtn = page.getByTestId(`routine-toggle-${created!.id}`);
    await expect(toggleBtn).toHaveAttribute('aria-checked', 'true');
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute('aria-checked', 'false');
    expect(fixture.routineEngine.getById(created!.id)?.enabled).toBe(false);

    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute('aria-checked', 'true');
    expect(fixture.routineEngine.getById(created!.id)?.enabled).toBe(true);

    // 4f. Open routine editor and delete it cleanly
    await page.getByTestId(`routine-row-${created!.id}`).locator('.panel-row-main').click();
    await expect(page.getByTestId('routine-editor')).toBeVisible();
    await page.getByTestId('routine-delete-btn').click();

    await expect(page.getByTestId('panel-routines')).toBeVisible();
    await expect(page.getByTestId(`routine-row-${created!.id}`)).toHaveCount(0);
    expect(fixture.routineEngine.getById(created!.id)).toBeNull();
  });

  test('5. Design & Boundary Policy Static Audit across T-09 Panel Files', () => {
    const panelFiles = collectFiles(panelDir, ['.tsx', '.ts']);
    expect(panelFiles.length).toBeGreaterThanOrEqual(8);

    const filesToAudit = [...panelFiles, rightPanelShellFile, appCssFile];
    const emojiRegex = /\p{Extended_Pictographic}/u;
    const externalUrlRegex = /https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$))/i;

    for (const file of filesToAudit) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(repoRoot, file);

      expect(content, `${rel} must not use backdrop-filter`).not.toMatch(
        /(?:-webkit-)?backdrop-filter\s*:/i,
      );
      expect(content, `${rel} must not use CSS gradients`).not.toMatch(
        /\b(?:linear|radial|conic)-gradient\s*\(/i,
      );
      expect(content, `${rel} must not reference external CDN/HTTP URLs`).not.toMatch(
        externalUrlRegex,
      );

      if (file.endsWith('.ts') || file.endsWith('.tsx')) {
        expect(emojiRegex.test(content), `${rel} must not contain emoji UI icons`).toBe(false);
        // Renderer boundary check: never import electron, node builtins, or packages/core
        expect(content, `${rel} must not import electron or packages/core`).not.toMatch(
          /from\s+['"](?:electron|node:|@sanctum\/core)/,
        );
      }
    }
  });
});
