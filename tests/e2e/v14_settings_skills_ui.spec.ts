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
import type {
  CompanionName,
  CompanionStatus,
  IModelProvider,
  ProviderId,
} from '@sanctum/contracts';
import { SkillInstaller } from '@sanctum/core/capabilities';
import type { CompanionManager } from '@sanctum/core/computer';
import { AgentHarness } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

interface V14Fixture {
  tmpDir: string;
  harness: AgentHarness;
  daemon: DaemonServer;
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  botId: string;
  cleanup: () => Promise<void>;
}

function makeMockSkillFetch(): typeof fetch {
  const commitSha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.includes('skills.sh/api/search')) {
      return new Response(
        JSON.stringify({
          skills: [
            {
              slug: 'acme-custom-skill',
              name: 'Acme Custom Skill',
              description: 'Custom workflow skill from skills.sh',
              source: 'acme/custom-skill',
              installs: 42,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url === 'https://api.github.com/repos/acme/custom-skill') {
      return new Response(
        JSON.stringify({
          default_branch: 'main',
          description: 'Custom workflow skill from skills.sh',
          license: { spdx_id: 'NOASSERTION' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('api.github.com/repos/acme/custom-skill/commits')) {
      return new Response(JSON.stringify({ sha: commitSha }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('api.github.com/repos/acme/custom-skill/license')) {
      return new Response(
        JSON.stringify({ license: { spdx_id: 'NOASSERTION' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('api.github.com/repos/acme/custom-skill/git/trees')) {
      return new Response(
        JSON.stringify({
          tree: [
            { path: 'SKILL.md', type: 'blob' },
            { path: 'scripts/helper.py', type: 'blob' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.includes('raw.githubusercontent.com/acme/custom-skill') && url.endsWith('SKILL.md')) {
      return new Response('# Acme Custom Skill\n\nHelps with custom workflows.', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    if (url.includes('raw.githubusercontent.com/acme/custom-skill') && url.endsWith('scripts/helper.py')) {
      return new Response('print("hello from skill script")', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    return new Response(JSON.stringify({ message: `Unmocked URL: ${url}` }), { status: 404 });
  }) as typeof fetch;
}

async function startV14Daemon(): Promise<V14Fixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-v14-e2e-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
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
        sizeBytes: 8_900_000_000,
        parameterSize: '14B',
        quantization: 'Q4_K_M',
        family: 'qwen2',
      },
    ],
  });
  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);

  const companionStates: CompanionStatus[] = [
    { name: 'docker', status: 'running', detail: 'Docker Engine is ready.' },
    { name: 'searxng', status: 'stopped', detail: 'Local SearXNG is stopped.' },
    { name: 'firecrawl', status: 'unavailable', detail: 'Firecrawl Local is not running.' },
    { name: 'bot_image', status: 'running', detail: 'Sandbox image is ready.' },
  ];

  const mockCompanionManager = {
    getStatuses: async () => companionStates,
    startCompanion: async (name: CompanionName): Promise<CompanionStatus> => {
      const idx = companionStates.findIndex((c) => c.name === name);
      const updated: CompanionStatus = { name, status: 'running', detail: `${name} is ready.` };
      if (idx >= 0) companionStates[idx] = updated;
      return updated;
    },
  } as unknown as CompanionManager;

  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    tools: [],
  });

  const nova = harness.createBot({
    name: 'Nova',
    job: 'Research analyst',
    instructions: 'Summarize findings clearly.',
    avatar: 'cobalt:cat-playing',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'ask_first',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  // Create 2 threads for Nova (1 in slot 1, 1 in history)
  harness.repos.threads.create({
    kind: 'direct',
    title: 'Q3 Market Notes',
    primaryBotId: nova.id,
    workspaceSlot: 1,
    isActiveTab: true,
  });

  harness.repos.threads.create({
    kind: 'direct',
    title: 'Archived Research',
    primaryBotId: nova.id,
    workspaceSlot: null,
    isActiveTab: false,
  });

  // Add 1 connected integration
  harness.repos.integrations.create({
    kind: 'mcp_stdio',
    provider: 'mcp',
    name: 'Local Notes MCP',
    configJson: JSON.stringify({ command: 'echo', args: ['ok'] }),
    enabled: true,
  });

  // Pre-install 5 skills so we can verify the 5-skill cap after installing a 6th
  for (let i = 1; i <= 5; i += 1) {
    const installed = harness.repos.installedSkills.upsert({
      slug: `preinstalled-skill-${i}`,
      name: `Preinstalled Skill ${i}`,
      description: `Skill ${i}`,
      sourceRepo: `org/skill-${i}`,
      sourceCommit: `${i}`.repeat(40),
      licenseSpdx: 'MIT',
      osiApproved: true,
      skillMd: `# Skill ${i}`,
      scriptsJson: '[]',
    });
    harness.repos.botSkills.upsert({
      botId: nova.id,
      skillId: installed.id,
      enabled: true,
    });
  }

  const skillInstaller = new SkillInstaller({
    repos: harness.repos,
    isOfflineMode: () => harness.isOfflineMode(),
    fetchImpl: makeMockSkillFetch(),
  });

  const daemon = new DaemonServer({
    harness,
    companionManager: mockCompanionManager,
    skillInstaller,
    dataDir: tmpDir,
  });
  const addr = await daemon.start();

  return {
    tmpDir,
    harness,
    daemon,
    httpUrl: addr.httpUrl,
    pipePath: addr.pipePath,
    bearerToken: addr.bearerToken,
    botId: nova.id,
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

test.describe('T-26 v1.4 Grouped Settings, Working Folder, Tools, Sessions, Backup Model & Skills UI', () => {
  let fixture: V14Fixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startV14Daemon();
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
    await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible({ timeout: 15_000 });
  });

  test.afterAll(async () => {
    if (electronApp) await electronApp.close();
    if (fixture) await fixture.cleanup();
  });

  test('1. Zero Superpowers UI anywhere & exact 3-group SettingsTab order', async () => {
    // CreateBotModal has zero Superpowers section
    await page.getByTestId('new-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();
    await expect(page.getByTestId('create-bot-superpowers-toggle')).toHaveCount(0);
    await expect(page.getByText('Superpowers')).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel' }).click();

    // Right panel Overview has zero Superpowers row
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    await expect(page.getByTestId('overview-superpowers-row')).toHaveCount(0);

    // Settings tab has exact 3 groups and exact row order
    await page.getByTestId('panel-tab-settings').click();
    await expect(page.getByTestId('panel-settings')).toBeVisible();
    await expect(page.getByTestId('settings-superpowers-row')).toHaveCount(0);

    const thisBotRows = await page
      .getByTestId('settings-group-this-bot')
      .locator('.row-title')
      .allInnerTexts();
    expect(thisBotRows).toEqual([
      'Name and role',
      'Instructions',
      'What it remembers',
      'Skills',
      'Sessions',
      'Chat background',
    ]);

    const accessRows = await page
      .getByTestId('settings-group-access')
      .locator('.row-title')
      .allInnerTexts();
    expect(accessRows).toEqual([
      'Tools',
      'Permissions',
      'Working folder',
      'Backup model',
    ]);

    const actionRows = await page
      .getByTestId('settings-group-actions')
      .locator('.row-title')
      .allInnerTexts();
    expect(actionRows).toEqual([
      'Duplicate bot',
      'Delete all conversations',
      'Delete bot',
    ]);
    // Remove chief of staff is hidden when bot.isChiefOfStaff === false
    await expect(page.getByTestId('settings-remove-chief-row')).toHaveCount(0);
  });

  test('2. SessionsView, WorkingFolderView, BackupModelView, and ToolsView work cleanly', async () => {
    // SessionsView
    await page.getByTestId('settings-sessions-row').click();
    await expect(page.getByTestId('panel-sessions')).toBeVisible();
    await expect(page.getByTestId('session-slot-1')).toContainText('Q3 Market Notes');
    await expect(page.getByTestId('panel-sessions')).toContainText('Archived Research');
    await page.getByTestId('panel-back-btn').click();

    // WorkingFolderView
    await page.getByTestId('settings-working-folder-row').click();
    await expect(page.getByTestId('panel-working-folder')).toBeVisible();
    await expect(page.getByTestId('working-folder-private-option')).toBeVisible();
    await expect(page.getByTestId('working-folder-choose-btn')).toBeVisible();
    await page.getByTestId('panel-back-btn').click();

    // BackupModelView
    await page.getByTestId('settings-backup-model-row').click();
    await expect(page.getByTestId('panel-backup-model')).toBeVisible();
    await page.getByTestId('backup-model-option-mock-qwen2.5:14b').click();
    await expect(
      page.getByTestId('backup-model-option-mock-qwen2.5:14b').locator('svg'),
    ).toBeVisible();
    await page.getByTestId('panel-back-btn').click();
    await expect(page.getByTestId('settings-backup-model-row')).toContainText('mock-qwen2.5:14b');

    // ToolsView (Built-in tools + Connected apps/MCP + Local Services)
    await page.getByTestId('settings-tools-row').click();
    await expect(page.getByTestId('panel-tools')).toBeVisible();
    await expect(page.getByTestId('tools-builtin-card')).toBeVisible();
    // Built-in tools and local services are ON by default (no stored row yet).
    for (const id of ['rag_vault', 'ocr', 'stt', 'plan_mode']) {
      await expect(page.getByTestId(`tool-toggle-${id}`)).toHaveAttribute('aria-checked', 'true');
    }
    for (const id of ['web_search', 'web_reading', 'sandbox']) {
      await expect(page.getByTestId(`local-service-toggle-${id}`)).toHaveAttribute(
        'aria-checked',
        'true',
      );
    }
    // Turning a local service off is per-bot and hides its Start affordance.
    await page.getByTestId('local-service-toggle-sandbox').click();
    await expect(page.getByTestId('local-service-status-sandbox')).toHaveText('Off');
    await expect(page.getByTestId('local-service-start-sandbox')).toHaveCount(0);
    await page.getByTestId('local-service-toggle-sandbox').click();
    await expect(page.getByTestId('local-service-status-sandbox')).toHaveText('Ready');
    await expect(page.getByTestId('tools-integrations-card')).toContainText('Local Notes MCP');
    await expect(page.getByTestId('local-service-status-web_search')).toHaveText('Unavailable');
    await page.screenshot({
      path: path.join(repoRoot, 'test-results', 'v15-tools-panel.png'),
    });
    await page.getByTestId('panel-back-btn').click();
  });

  test('3. SkillsView: Added (skills.sh) preview, OSI warning, install, 5-cap & Offline block', async () => {
    await page.getByTestId('settings-skills-row').click();
    await expect(page.getByTestId('panel-skills')).toBeVisible();
    // Built-in tools moved to Tools — Skills shows only skills.sh content.
    await expect(page.getByTestId('skills-builtin-card')).toHaveCount(0);
    await expect(page.getByTestId('panel-skills')).not.toContainText('RAG Document Vault');
    await expect(page.getByTestId('skills-uses-internet-badge')).toContainText('Uses internet');
    await expect(page.getByTestId('skills-added-cap-label')).toHaveText('5 / 5 enabled');

    // Preview non-OSI skill -> shows amber warning -> Install
    await page.getByTestId('skills-search-input').fill('acme/custom-skill');
    await page.getByTestId('skills-preview-btn').click();
    await expect(page.getByTestId('skill-preview-modal')).toBeVisible();
    await expect(page.getByTestId('skill-preview-osi-warning')).toBeVisible();
    await expect(page.getByTestId('skill-preview-md')).toContainText('Acme Custom Skill');
    await expect(page.getByTestId('skill-preview-commit')).toBeVisible();
    await page.getByTestId('skill-preview-install-btn').click();
    await expect(page.getByTestId('skill-preview-modal')).toHaveCount(0);

    // 6th installed skill toggle is disabled because 5 / 5 are already enabled
    const sixthToggle = page.getByTestId('installed-skill-toggle-acme/custom-skill');
    await expect(sixthToggle).toBeVisible();
    await expect(sixthToggle).toBeDisabled();

    // Turn on Offline Mode -> Search & Preview buttons disabled with notice
    await page.evaluate(async () => {
      await window.sanctum.setOfflineMode(true);
    });
    await page.reload();
    await expect(page.locator('[data-bot-name="Nova"]')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('chat-header-pill').click();
    await page.getByTestId('panel-tab-settings').click();
    await page.getByTestId('settings-skills-row').click();
    await expect(page.getByTestId('skills-offline-notice')).toBeVisible();
    await expect(page.getByTestId('skills-search-btn')).toBeDisabled();
    await expect(page.getByTestId('skills-preview-btn')).toBeDisabled();

    // Restore online mode
    await page.evaluate(async () => {
      await window.sanctum.setOfflineMode(false);
    });
    await page.getByTestId('panel-back-btn').click();
  });

  test('4. Duplicate bot and Delete all conversations actions work', async () => {
    // Delete all conversations on Nova
    await page.getByTestId('settings-delete-all-conversations-row').click();
    await expect(page.getByTestId('confirm-delete-all-conversations-modal')).toBeVisible();
    await expect(page.getByTestId('confirm-delete-all-conversations-modal')).toContainText('2 conversations');
    await page.getByTestId('confirm-delete-all-conversations-btn').click();
    await expect(page.getByTestId('confirm-delete-all-conversations-modal')).toHaveCount(0);
    await expect(page.getByTestId('settings-sessions-row')).toContainText('0 active');

    // Duplicate bot
    await page.getByTestId('settings-duplicate-bot-row').click();
    await expect(page.locator('[data-bot-name="Nova (Copy)"]')).toBeVisible({ timeout: 10_000 });
  });

  test('5. Custom dropdowns replace native selects and stay in sync with the UI', async () => {
    await page.getByTestId('settings-memory-row').click();
    await expect(page.getByTestId('panel-memory')).toBeVisible();
    // No native <select> anywhere in the app anymore.
    await expect(page.locator('select')).toHaveCount(0);

    await page.getByTestId('add-memory-btn').click();
    await page.getByTestId('memory-category-select').click();
    await expect(page.getByTestId('memory-category-select-menu')).toBeVisible();
    await expect(page.getByTestId('memory-category-select-option-fact')).toBeVisible();
    await page.screenshot({
      path: path.join(repoRoot, 'test-results', 'v15-dropdown-open.png'),
    });
    // Outside click closes without changing the value. (Escape is reserved
    // by the app shell to close the panel, so it is not used here.)
    await page.getByTestId('panel-drill-title').click();
    await expect(page.getByTestId('memory-category-select-menu')).toHaveCount(0);
    await expect(page.getByTestId('memory-category-select')).toContainText('Preference');

    // Keyboard: ArrowDown from Preference -> Person, Enter selects.
    await page.getByTestId('memory-category-select').click();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('memory-category-select')).toContainText('Person');

    // Pick Fact via the menu, then save the note.
    await page.getByTestId('memory-category-select').click();
    await page.getByTestId('memory-category-select-option-fact').click();
    await expect(page.getByTestId('memory-category-select')).toContainText('Fact');
    await page.getByTestId('memory-content-input').fill('Prefers morning standups at 9 AM');
    await page.getByTestId('memory-save-btn').click();
    await expect(page.getByTestId('panel-memory')).toContainText(
      'Prefers morning standups at 9 AM',
    );

    // Light-theme parity: same dropdown, token-synced surfaces.
    await page.getByRole('button', { name: /Switch to light mode/i }).click();
    await page.getByTestId('add-memory-btn').click();
    await page.getByTestId('memory-category-select').click();
    await expect(page.getByTestId('memory-category-select-menu')).toBeVisible();
    await page.screenshot({
      path: path.join(repoRoot, 'test-results', 'v15-dropdown-light.png'),
    });
    await page.getByTestId('panel-back-btn').click();
  });
});
