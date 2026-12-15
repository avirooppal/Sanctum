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
import { ConnectorRegistry, McpClientManager } from '@sanctum/core/connectors';
import { AgentHarness } from '@sanctum/core/harness';
import { RoutineEngine } from '@sanctum/core/routines';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

interface OnboardingFixture {
  tmpDir: string;
  dataDir: string;
  backupFile: string;
  restoreDir: string;
  harness: AgentHarness;
  daemon: DaemonServer;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startOfflineOnboardingDaemon(): Promise<OnboardingFixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t10-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  const restoreDir = path.join(tmpDir, 'restored');
  const backupFile = path.join(tmpDir, 'snapshot.sanctumbak');
  fs.mkdirSync(dataDir, { recursive: true });

  const db = openDatabase({ filename: path.join(dataDir, 'sanctum.db') });
  const auditPath = path.join(dataDir, 'audit.jsonl');
  const headPath = path.join(dataDir, 'audit_head.json');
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

  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime: mockContainer,
    tools: [],
  });

  const routineEngine = new RoutineEngine({ db, harness, auditLog });
  const mcpManager = new McpClientManager({ db });
  const connectorRegistry = new ConnectorRegistry({
    db,
    secretsVault,
    mcpManager,
  });

  // Intentionally start with 0 bots so First-Run Onboarding Wizard opens automatically
  const daemon = new DaemonServer({
    harness,
    containerRuntime: mockContainer,
    routineEngine,
    secretsVault,
    connectorRegistry,
    mcpManager,
    dataDir,
  });
  const addr = await daemon.start();

  return {
    tmpDir,
    dataDir,
    backupFile,
    restoreDir,
    harness,
    daemon,
    httpUrl: addr.httpUrl,
    pipePath: addr.pipePath,
    bearerToken: addr.bearerToken,
    cleanup: async () => {
      mcpManager.closeAll();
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

test.describe('T-10 First-Run Onboarding, Connect Apps/MCP, Secrets, Move-In, Backup & Privacy E2E', () => {
  let fixture: OnboardingFixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startOfflineOnboardingDaemon();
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
  });

  test.afterAll(async () => {
    if (electronApp) {
      await electronApp.close();
    }
    if (fixture) {
      await fixture.cleanup();
    }
  });

  test('1. First-run onboarding detects hardware, picks model, and creates first bot', async () => {
    await expect(page.getByTestId('onboarding-wizard')).toBeVisible();
    await expect(page.getByTestId('onboarding-step-1')).toBeVisible();
    await expect(page.getByTestId('hw-cpu-cores')).toContainText('CPU cores');
    await expect(page.getByTestId('hw-ram-gb')).toContainText('GB RAM');
    await expect(page.getByTestId('hw-container-status')).toContainText('Ready');

    // Step 2: Pick model
    await page.getByTestId('onboarding-next-btn').click();
    await expect(page.getByTestId('onboarding-step-2')).toBeVisible();
    await page.getByTestId('onboarding-model-mock-qwen3:4b').click();

    // Step 3: Skip Sanctum migration
    await page.getByTestId('onboarding-next-btn').click();
    await expect(page.getByTestId('onboarding-step-3')).toBeVisible();
    await page.getByTestId('onboarding-skip-migration-btn').click();

    // Step 4: Pick a bot type — templates prefill the create form.
    await expect(page.getByTestId('onboarding-step-4')).toBeVisible();
    await expect(page.getByTestId('onboarding-bot-type-conversation')).toBeVisible();
    await expect(page.getByTestId('onboarding-bot-type-email')).toBeVisible();
    await expect(page.getByTestId('onboarding-bot-type-github')).toBeVisible();
    await expect(page.getByTestId('onboarding-bot-type-reminders')).toBeVisible();
    await page.screenshot({
      path: path.join(repoRoot, 'test-results', 'v16-bot-type-picker.png'),
    });
    await page.getByTestId('onboarding-bot-type-email').click();
    await page.getByTestId('onboarding-next-btn').click();

    // Step 5: Create first bot (email template prefilled Kakababu; never Sanctum)
    await expect(page.getByTestId('onboarding-step-5')).toBeVisible();
    await expect(page.getByTestId('onboarding-bot-name')).toHaveValue('Kakababu');
    await expect(page.getByTestId('onboarding-bot-job')).toHaveValue(/Email assistant/);
    await expect(page.getByTestId('onboarding-avatar-picker')).toBeVisible();
    await page.getByTestId('onboarding-avatar-golden-retriever').click();
    await page.getByTestId('onboarding-finish-btn').click();

    await expect(page.getByTestId('onboarding-wizard')).toBeHidden();
    await expect(page.locator('[data-bot-name="Kakababu"]')).toBeVisible();
    const kakababu = fixture.harness.listBots().find((b) => b.name === 'Kakababu');
    expect(kakababu).toBeTruthy();
    expect(kakababu!.instructions).toContain('Never send mail without explicit approval');
    expect(kakababu!.instructions).toContain('Settings > Connect apps');
  });

  test('2. Settings -> Move In imports ChatGPT export with ask_first and memories', async () => {
    await page.getByTestId('connect-apps-btn').click();
    await expect(page.getByTestId('settings-modal')).toBeVisible();
    await page.getByTestId('settings-nav-move_in').click();
    await expect(page.getByTestId('tab-move-in')).toBeVisible();

    const sampleExport = [
      '## Bot Name',
      'Echo',
      '## Job',
      'Weekly writing editor',
      '## Instructions',
      'Keep drafts concise and clear.',
      '## Preferences',
      '- Prefers bullet summaries',
      '## People',
      '- Alex is the design lead',
      '## Facts',
      '- Works in Pacific time',
    ].join('\n');

    await page.getByTestId('move-in-textarea').fill(sampleExport);
    await page.getByTestId('move-in-preview-btn').click();

    await expect(page.getByTestId('move-in-preview-card')).toBeVisible();
    await expect(page.getByTestId('move-in-preview-name')).toHaveValue('Echo');
    await expect(page.getByTestId('move-in-preview-memories')).toContainText(
      'Prefers bullet summaries',
    );

    await page.getByTestId('move-in-commit-btn').click();
    await expect(page.getByTestId('move-in-success')).toContainText('Created "Echo"');

    // Verify zero auto-permissions in daemon DB
    const bots = fixture.harness.listBots();
    const echo = bots.find((b) => b.name === 'Echo');
    expect(echo).toBeTruthy();
    expect(echo!.autonomyLevel).toBe('ask_first');
    expect(echo!.allowSendAsUser).toBe(false);
    const echoMemories = fixture.harness.listMemories(echo!.id);
    expect(echoMemories.length).toBe(3);
  });

  test('3. Settings -> Secrets Vault stores metadata only, hides plaintext, and deletes cleanly', async () => {
    await page.getByTestId('settings-nav-secrets').click();
    await expect(page.getByTestId('tab-secrets')).toBeVisible();

    const secretPlaintext = 'ghp_SUPER_SECRET_TOKEN_987654321';
    await page.getByTestId('add-secret-toggle-btn').click();
    await page.getByTestId('secret-label-input').fill('GitHub PAT');
    await page.getByTestId('secret-kind-select').click();
    await page.getByTestId('secret-kind-select-option-api_key').click();
    await page.getByTestId('secret-origin-input').fill('https://github.com');
    await page.getByTestId('secret-value-input').fill(secretPlaintext);
    await page.getByTestId('secret-submit-btn').click();

    await expect(page.getByTestId('secrets-list')).toContainText('GitHub PAT');
    await expect(page.getByTestId('secrets-list')).toContainText('https://github.com');

    // Plaintext MUST NEVER appear anywhere in the DOM
    const bodyText = await page.evaluate(() => document.body.innerText);
    expect(bodyText).not.toContain(secretPlaintext);

    // Delete secret
    await page.getByTestId('delete-secret-GitHub PAT').click();
    await expect(page.getByTestId('tab-secrets')).not.toContainText('GitHub PAT');
  });

  test('4. Settings -> Connect apps adds GitHub connector & MCP server and toggles per bot', async () => {
    await page.getByTestId('settings-nav-apps').click();
    await expect(page.getByTestId('tab-apps')).toBeVisible();

    // Connect GitHub built-in app
    await page.getByTestId('connect-builtin-github').click();
    await expect(page.getByTestId('builtin-connect-form')).toBeVisible();
    await page.getByTestId('builtin-conn-name').fill('Work GitHub');
    await page.getByTestId('builtin-conn-submit').click();

    await expect(page.getByTestId('integrations-list')).toContainText('Work GitHub');

    // Add stdio MCP server
    await page.getByTestId('mcp-name-input').fill('Local Notes MCP');
    await page.getByTestId('mcp-kind-select').click();
    await page.getByTestId('mcp-kind-select-option-mcp_stdio').click();
    await page.getByTestId('mcp-command-input').fill('node');
    await page.getByTestId('mcp-args-input').fill('./notes-mcp.js');
    await page.getByTestId('mcp-submit-btn').click();

    await expect(page.getByTestId('integrations-list')).toContainText('Local Notes MCP');

    // Enable both for Kakababu bot (created in test 1 via the email template)
    const ghToggle = page.getByTestId('toggle-integration-Work GitHub-Kakababu');
    await ghToggle.click();
    await expect(ghToggle).toHaveAttribute('aria-pressed', 'true');

    // Plug-and-play: newly added MCP server is auto-enabled for existing bots
    const mcpToggle = page.getByTestId('toggle-integration-Local Notes MCP-Kakababu');
    await expect(mcpToggle).toHaveAttribute('aria-pressed', 'true');
    // User can still toggle it off and back on
    await mcpToggle.click();
    await expect(mcpToggle).toHaveAttribute('aria-pressed', 'false');
    await mcpToggle.click();
    await expect(mcpToggle).toHaveAttribute('aria-pressed', 'true');
  });

  test('5. Settings -> Backup & Restore rejects < 12-char password and round-trips .sanctumbak', async () => {
    await page.getByTestId('settings-nav-backup').click();
    await expect(page.getByTestId('tab-backup')).toBeVisible();

    // Short password rejected
    await page.getByTestId('backup-export-path').fill(fixture.backupFile);
    await page.getByTestId('backup-export-password').fill('short123');
    await page.getByTestId('backup-export-btn').click();
    await expect(page.getByTestId('backup-export-error')).toContainText('at least 12 characters');
    expect(fs.existsSync(fixture.backupFile)).toBe(false);

    // Valid >= 12-char password exports encrypted .sanctumbak
    const validPass = 'SanctumBackupPass2026!';
    await page.getByTestId('backup-export-password').fill(validPass);
    await page.getByTestId('backup-export-btn').click();
    await expect(page.getByTestId('backup-export-success')).toContainText('Encrypted backup saved');
    expect(fs.existsSync(fixture.backupFile)).toBe(true);

    // Restore into clean target directory
    await page.getByTestId('backup-restore-path').fill(fixture.backupFile);
    await page.getByTestId('backup-restore-target').fill(fixture.restoreDir);
    await page.getByTestId('backup-restore-password').fill(validPass);
    await page.getByTestId('backup-restore-btn').click();
    await expect(page.getByTestId('backup-restore-success')).toContainText('Restored');
    expect(fs.existsSync(path.join(fixture.restoreDir, 'sanctum.db'))).toBe(true);
  });

  test('6. Settings -> Privacy & Updates toggles Offline Mode and runs manual update check', async () => {
    await page.getByTestId('settings-nav-privacy').click();
    await expect(page.getByTestId('tab-privacy')).toBeVisible();

    // Manual update check while online
    await page.getByTestId('check-updates-btn').click();
    await expect(page.getByTestId('update-check-result')).toContainText('Sanctum Desktop v0.1.0');

    // Toggle Offline Mode on
    const offlineToggle = page.getByTestId('offline-mode-toggle');
    await offlineToggle.click();
    await expect(offlineToggle).toHaveAttribute('aria-checked', 'true');
    expect(fixture.harness.isOfflineMode()).toBe(true);

    // Close settings and verify Offline pill appears in header
    await page.getByTestId('settings-close-btn').click();
    await expect(page.getByTestId('settings-modal')).toBeHidden();
    await expect(page.getByTestId('header-offline-pill')).toBeVisible();
  });

  test('7. Zero outbound non-localhost requests in session.webRequest', async () => {
    const egress = await page.evaluate(async () => {
      const api = (
        window as unknown as {
          sanctum: {
            getEgressStats: () => Promise<{ blockedCount: number; blockedUrls: unknown[] }>;
          };
        }
      ).sanctum;
      return api.getEgressStats();
    });
    expect(egress.blockedCount).toBe(0);
    expect(egress.blockedUrls).toEqual([]);
  });
});
