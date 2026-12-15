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

async function launchSanctumFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-ui-audit-'));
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
      },
    ],
  });
  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);
  const containerRuntime = new MockContainerRuntime();
  const mcpManager = new McpClientManager({ db });
  const connectorRegistry = new ConnectorRegistry({ db, secretsVault, mcpManager });
  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime,
    connectorRegistry,
  });

  // Mark onboarding complete and seed 2 bots with long instructions + preview text
  harness.repos.settings.set('onboarding_completed', 'true');
  const botA = harness.createBot({
    name: 'Avi',
    job: 'Personal desktop assistant',
    instructions: 'You are Avi. Your role: personal desktop assistant with very long instructions that must truncate cleanly.',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_safe',
  });
  harness.createBot({
    name: 'sru',
    job: 'General assistant',
    instructions: 'General assistant.',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_safe',
  });
  const threadA = harness.createThread({
    title: 'Layout check',
    primaryBotId: botA.id,
    kind: 'direct',
    workspaceSlot: 1,
    isActiveTab: true,
  });
  const { runHandle } = await harness.sendUserMessage(threadA.id, 'The search tool did not find any issues in this layout check');
  await runHandle.done;

  const routineEngine = new RoutineEngine({ db, harness, auditLog });
  const daemon = new DaemonServer({
    harness,
    containerRuntime,
    secretsVault,
    routineEngine,
    mcpManager,
    connectorRegistry,
    dataDir,
  });
  const started = await daemon.start();

  const userDataDir = path.join(tmpDir, 'electron-profile');
  fs.mkdirSync(userDataDir, { recursive: true });
  const app: ElectronApplication = await electron.launch({
    args: [electronMainEntry, `--user-data-dir=${userDataDir}`],
    env: {
      ...process.env,
      SANCTUM_TEST_MODE: '1',
      SANCTUM_DAEMON_URL: started.httpUrl,
      SANCTUM_DAEMON_PIPE: started.pipePath,
      SANCTUM_DAEMON_TOKEN: started.bearerToken,
    },
  });
  const page: Page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForSelector('[data-testid="sidebar-brand"]', { timeout: 15_000 });

  const cleanup = async () => {
    await app.close().catch(() => undefined);
    await daemon.stop().catch(() => undefined);
    mcpManager.closeAll();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { app, page, botA, cleanup };
}

test('Full-app UI consistency audit: alignment, zero text overlap, zero overflow, tools cleanup, file upload & MCP JSON import', async () => {
  const { page, botA, cleanup } = await launchSanctumFixture();
  try {
    // 1. Sidebar footer centered & Connect apps removed from sidebar
    await expect(page.locator('[data-testid="connect-apps-btn"]')).toHaveCount(0);
    const footerCentered = await page.evaluate(() => {
      const footer = document.querySelector('.sidebar-footer');
      if (!footer) return false;
      const btns = Array.from(footer.querySelectorAll('button'));
      if (btns.length !== 3) return false;
      const fRect = footer.getBoundingClientRect();
      const first = btns[0]!.getBoundingClientRect();
      const last = btns[btns.length - 1]!.getBoundingClientRect();
      const groupCenter = (first.left + last.right) / 2;
      const footerCenter = (fRect.left + fRect.right) / 2;
      return Math.abs(groupCenter - footerCenter) <= 3;
    });
    expect(footerCentered).toBe(true);

    // 2. Sidebar Bots vs Rooms alignment + empty rooms hint sits right below Rooms
    const roomsAlignment = await page.evaluate(() => {
      const labels = Array.from(document.querySelectorAll('.sidebar-list .group-label'));
      const botsLabel = labels.find((el) => el.textContent?.trim() === 'Bots');
      const roomsLabel = labels.find((el) => el.textContent?.trim() === 'Rooms');
      const hint = document.querySelector('.sidebar-empty-hint');
      if (!botsLabel || !roomsLabel || !hint) return null;
      const bRect = botsLabel.getBoundingClientRect();
      const rRect = roomsLabel.getBoundingClientRect();
      const hRect = hint.getBoundingClientRect();
      const bTextLeft = bRect.left + parseFloat(window.getComputedStyle(botsLabel).paddingLeft);
      const rTextLeft = rRect.left + parseFloat(window.getComputedStyle(roomsLabel).paddingLeft);
      const hTextLeft = hRect.left + parseFloat(window.getComputedStyle(hint).paddingLeft);
      return {
        xDiff: Math.abs(bTextLeft - rTextLeft),
        hintXDiff: Math.abs(bTextLeft - hTextLeft),
        hintGap: hRect.top - rRect.bottom,
      };
    });
    expect(roomsAlignment).not.toBeNull();
    expect(roomsAlignment!.xDiff).toBeLessThanOrEqual(2);
    expect(roomsAlignment!.hintXDiff).toBeLessThanOrEqual(2);
    expect(roomsAlignment!.hintGap).toBeGreaterThanOrEqual(0);
    expect(roomsAlignment!.hintGap).toBeLessThan(30);

    // 3. Contact row hover: preview text does NOT overlap edit/delete buttons
    const contactRow = page.locator(`[data-testid="contact-row-${botA.id}"]`);
    await contactRow.hover();
    await page.waitForTimeout(180);
    const contactOverlap = await page.evaluate((botId) => {
      const row = document.querySelector(`[data-testid="contact-row-${botId}"]`);
      const wrap = row?.closest('.contact-row-wrap');
      const preview = row?.querySelector('.contact-preview');
      const actions = wrap?.querySelector('.contact-row-actions');
      if (!preview || !actions) return true;
      const pRect = preview.getBoundingClientRect();
      const aRect = actions.getBoundingClientRect();
      return pRect.right > aRect.left + 1;
    }, botA.id);
    expect(contactOverlap).toBe(false);

    // 4. Composer has file attach button inside .composer & slash command palette works
    await expect(page.locator('[data-testid="composer-attach-btn"]')).toBeVisible();
    const composerInput = page.locator('[data-testid="composer-input"]');
    await composerInput.fill('/s');
    await expect(page.locator('[data-testid="slash-menu"]')).toBeVisible();
    await expect(page.locator('[data-testid="slash-option-search"]')).toBeVisible();
    const slashAboveComposer = await page.evaluate(() => {
      const menu = document.querySelector('[data-testid="slash-menu"]');
      const comp = document.querySelector('.composer');
      if (!menu || !comp) return false;
      return menu.getBoundingClientRect().bottom <= comp.getBoundingClientRect().top + 1;
    });
    expect(slashAboveComposer).toBe(true);
    await composerInput.press('Enter');
    await expect(composerInput).toHaveValue('/search ');
    await composerInput.fill('');

    // 5. Right Panel: Computer tab removed (only Overview & Settings), Settings tab has ZERO overlap
    await page.locator('[data-testid="chat-header-pill"]').click();
    await expect(page.locator('[data-testid="panel-tab-computer"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="panel-tab-overview"]')).toBeVisible();
    await page.locator('[data-testid="panel-tab-settings"]').click();
    await page.waitForSelector('[data-testid="panel-settings"]');
    const panelRowOverlaps = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('[data-testid="panel-settings"] .panel-row'));
      const issues: string[] = [];
      for (const row of rows) {
        const title = row.querySelector('.row-title');
        const trailing = row.querySelector('.row-trailing');
        if (!title || !trailing) continue;
        const tRect = title.getBoundingClientRect();
        const rRect = trailing.getBoundingClientRect();
        if (tRect.right > rRect.left + 1) {
          issues.push(`${title.textContent?.trim()} overlaps trailing (${tRect.right} > ${rRect.left})`);
        }
      }
      return issues;
    });
    expect(panelRowOverlaps).toEqual([]);

    // 6. Right Panel Tools view: Built-in tools & Local services are NOT shown
    await page.locator('[data-testid="settings-tools-row"]').click();
    await page.waitForSelector('[data-testid="panel-tools"]');
    await expect(page.locator('[data-testid="tools-builtin-card"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="tools-local-services-card"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="tools-integrations-card"]')).toBeVisible();

    // 7. New multi-bot room modal: .field-input styled & no overlap with label
    await page.locator('[data-testid="new-room-btn"]').click();
    await page.waitForSelector('[data-testid="create-room-modal"]');
    const roomInputCheck = await page.evaluate(() => {
      const input = document.querySelector('[data-testid="room-title-input"]');
      const labelSpan = input?.closest('.field-label')?.querySelector('span');
      if (!input || !labelSpan) return null;
      const iRect = input.getBoundingClientRect();
      const lRect = labelSpan.getBoundingClientRect();
      const cs = window.getComputedStyle(input);
      return {
        height: iRect.height,
        borderWidth: parseFloat(cs.borderTopWidth),
        stackedBelow: iRect.top >= lRect.bottom - 1,
      };
    });
    expect(roomInputCheck).not.toBeNull();
    expect(roomInputCheck!.height).toBeGreaterThanOrEqual(34);
    expect(roomInputCheck!.borderWidth).toBeGreaterThan(0);
    expect(roomInputCheck!.stackedBelow).toBe(true);
    await page.keyboard.press('Escape');

    // 8. Settings modal: check ALL tabs for zero horizontal overflow & styled inputs
    await page.locator('[data-testid="open-settings-btn"]').click();
    await page.waitForSelector('[data-testid="settings-modal"]');

    const navButtons = page.locator('.settings-nav-item');
    const navCount = await navButtons.count();
    expect(navCount).toBe(8);
    // Remote & Pairing is merged into Runtimes & Remote
    await expect(page.locator('[data-testid="settings-nav-remote"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="settings-nav-runtimes"]')).toContainText('Runtimes & Remote');

    for (let i = 0; i < navCount; i += 1) {
      await navButtons.nth(i).click();
      await page.waitForTimeout(80);
      const overflowCheck = await page.evaluate(() => {
        const body = document.querySelector('.settings-main-body') ?? document.querySelector('.settings-main');
        if (!body) return { overflow: 0, label: 'missing' };
        return {
          overflow: body.scrollWidth - body.clientWidth,
          label: document.querySelector('.settings-main-title')?.textContent?.trim() ?? '',
        };
      });
      expect(overflowCheck.overflow, `Horizontal overflow in Settings > ${overflowCheck.label}`).toBeLessThanOrEqual(2);
    }

    // 9. Connect apps tab: Paste JSON (Claude Code / Antigravity format) imports MCP server
    await page.locator('[data-testid="settings-nav-apps"]').click();
    await page.locator('[data-testid="mcp-mode-json"]').click();
    await page.locator('[data-testid="mcp-json-input"]').fill(
      JSON.stringify({
        mcpServers: {
          'open-websearch': {
            command: 'npx',
            args: ['-y', 'open-websearch@latest'],
            env: { MODE: 'stdio', DEFAULT_SEARCH_ENGINE: 'duckduckgo' },
          },
        },
      }),
    );
    await page.locator('[data-testid="mcp-submit-btn"]').click();
    await expect(page.locator('[data-testid="integrations-list"]')).toContainText('open-websearch');
    await expect(page.locator('[data-testid^="test-integration-"]').first()).toBeVisible();
  } finally {
    await cleanup();
  }
});
