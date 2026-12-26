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

function writeMinimalGguf(filePath: string): void {
  const chunks: Buffer[] = [];
  const pushU32 = (v: number) => {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(v, 0);
    chunks.push(b);
  };
  const pushU64 = (v: bigint) => {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(v, 0);
    chunks.push(b);
  };
  const pushStr = (s: string) => {
    const bytes = Buffer.from(s, 'utf8');
    pushU64(BigInt(bytes.length));
    chunks.push(bytes);
  };
  chunks.push(Buffer.from('GGUF', 'ascii'));
  pushU32(3);
  pushU64(1n);
  pushU64(3n);
  pushStr('general.architecture');
  pushU32(8);
  pushStr('qwen2');
  pushStr('general.file_type');
  pushU32(4);
  pushU32(15); // Q4_K_M
  pushStr('qwen2.block_count');
  pushU32(4);
  pushU32(24);
  fs.writeFileSync(filePath, Buffer.concat(chunks));
}

async function startFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-cortex-ui-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const userGguf = path.join(tmpDir, 'my-local-slm.gguf');
  writeMinimalGguf(userGguf);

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
    name: 'Sage',
    job: 'Assistant',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    instructions: 'Helpful assistant.',
    autonomyLevel: 'read_only',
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
    userGguf,
    addr,
    cleanup: async () => {
      mcpManager.closeAll();
      await daemon.stop();
      db.close();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore handle cleanup race
      }
    },
  };
}

test('user can inspect, link, and unlink any local .gguf model in Settings > Runtimes without deleting their file', async () => {
  test.setTimeout(60_000);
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
    await app.firstWindow();
    const page: Page =
      app.windows().find((w) => !w.url().includes('#overlay')) ?? (await app.firstWindow());
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.waitForSelector('[data-testid="open-settings-btn"]');
    await page.getByTestId('open-settings-btn').click();
    await page.getByTestId('settings-nav-runtimes').click();

    // Sanctum Cortex card & hardware topology render
    await expect(page.getByTestId('cortex-engine-card')).toBeVisible();
    await expect(page.getByTestId('cortex-topology-summary')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('cortex-tier-badge')).toBeVisible();

    // Inspect any local .gguf file
    await page.getByTestId('cortex-gguf-input').fill(fixture.userGguf);
    await page.getByTestId('cortex-inspect-gguf-btn').click();

    const preview = page.getByTestId('cortex-gguf-preview');
    await expect(preview).toBeVisible({ timeout: 10_000 });
    await expect(preview).toContainText('qwen2');
    await expect(preview).toContainText('Q4_K_M');
    await expect(page.getByTestId('cortex-gguf-fit-pill')).toContainText('Fits');

    // Link user model (owner='user')
    await page.getByTestId('cortex-link-gguf-btn').click();
    const row = page.getByTestId('cortex-model-my-local-slm');
    await expect(row).toBeVisible({ timeout: 10_000 });
    await expect(row).toContainText('Yours (kept on uninstall)');

    // Unlink leaves user's file untouched on disk
    await page.getByTestId('cortex-remove-model-my-local-slm').click();
    await expect(row).toBeHidden();
    expect(fs.existsSync(fixture.userGguf)).toBe(true);
    expect(pageErrors).toEqual([]);
  } finally {
    await app?.close();
    await fixture.cleanup();
  }
});
