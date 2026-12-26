import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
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

async function startFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-uninstall-ui-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const db = openDatabase({ filename: path.join(dataDir, 'sanctum.db') });
  const auditLog = new AuditLog({
    auditPath: path.join(dataDir, 'audit.jsonl'),
    headPath: path.join(dataDir, 'audit_head.json'),
    hmacKey: crypto.randomBytes(32),
  });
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
  harness.repos.bots.create({
    name: 'Nova',
    job: 'Assistant',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    instructions: 'Test bot for uninstall UI.',
    autonomyLevel: 'ask_first',
    allowSendAsUser: false,
  });

  const routineEngine = new RoutineEngine({ db, harness, auditLog });
  const mcpManager = new McpClientManager({ db });
  const connectorRegistry = new ConnectorRegistry({ db, secretsVault, mcpManager });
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
    addr,
    cleanup: async () => {
      mcpManager.closeAll();
      await daemon.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('user can open Uninstall Sanctum in Settings, review preview, cancel, and confirm safely', async () => {
  test.setTimeout(90_000);
  const fixture = await startFixture();
  let app: ElectronApplication | null = null;
  const pageErrors: string[] = [];

  try {
    app = await electron.launch({
      args: [electronMainEntry],
      env: {
        ...process.env,
        SANCTUM_TEST_MODE: '1',
        SANCTUM_DAEMON_URL: fixture.addr.httpUrl,
        SANCTUM_DAEMON_PIPE: fixture.addr.pipePath,
        SANCTUM_DAEMON_TOKEN: fixture.addr.bearerToken,
      },
    });
    const page: Page = await app.firstWindow();
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.waitForSelector('[data-testid="open-settings-btn"]');
    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-privacy').click();
    await page.getByTestId('tab-privacy').waitFor();

    // Button visible inside Danger zone
    const openBtn = page.getByTestId('uninstall-open-btn');
    await openBtn.scrollIntoViewIfNeeded();
    await expect(openBtn).toBeVisible();
    await openBtn.click();

    // Confirmation box opens and loads live preview over Named Pipe
    const confirmBox = page.getByTestId('uninstall-confirm-box');
    await expect(confirmBox).toBeVisible();
    const previewList = page.getByTestId('uninstall-preview-list');
    await expect(previewList).toBeVisible({ timeout: 60_000 });
    await expect(previewList).toContainText('Sanctum app');
    await expect(previewList).toContainText('Your bots, chats, memory & vault');
    await expect(confirmBox).toContainText('not a secure wipe');

    // Confirm button disabled until exact UNINSTALL typed
    const confirmBtn = page.getByTestId('uninstall-confirm-btn');
    const input = page.getByTestId('uninstall-confirm-input');
    await expect(confirmBtn).toBeDisabled();
    await input.fill('NOPE');
    await expect(confirmBtn).toBeDisabled();

    // Cancel closes the confirmation box cleanly
    await page.getByTestId('uninstall-cancel-btn').click();
    await expect(confirmBox).toBeHidden();
    await expect(openBtn).toBeVisible();

    // Re-open, type UNINSTALL, verify dev build refuses to wipe host machine
    await openBtn.click();
    await expect(confirmBox).toBeVisible();
    await input.fill('UNINSTALL');
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    const errorBanner = page.getByTestId('uninstall-error');
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText('only available in the installed Sanctum Desktop app');
    expect(pageErrors).toEqual([]);
  } finally {
    await app?.close();
    await fixture.cleanup();
  }
});
