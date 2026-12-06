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
import type { CompanionManager } from '@sanctum/core/computer';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog } from '@sanctum/core/security';
import { openDatabase } from '@sanctum/core/storage';
import { DaemonServer } from '@sanctum/daemon';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, '../..');
const electronMainEntry = path.join(repoRoot, 'apps/desktop/dist/main/index.js');

interface T21Fixture {
  tmpDir: string;
  mockProvider: MockModelProvider;
  harness: AgentHarness;
  daemon: DaemonServer;
  startedCompanions: CompanionName[];
  httpUrl: string;
  pipePath: string;
  bearerToken: string;
  cleanup: () => Promise<void>;
}

async function startT21Daemon(): Promise<T21Fixture> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-t21-e2e-'));
  const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
  const auditPath = path.join(tmpDir, 'audit.jsonl');
  const headPath = path.join(tmpDir, 'audit_head.json');
  const hmacKey = crypto.randomBytes(32);

  const auditLog = new AuditLog({ auditPath, headPath, hmacKey });
  const mockProvider = new MockModelProvider();
  const providers = new Map<ProviderId, IModelProvider>([['mock', mockProvider]]);

  const companionStates = new Map<CompanionName, CompanionStatus>([
    [
      'docker',
      {
        name: 'docker',
        status: 'running',
        detail: 'Docker Engine is ready.',
      },
    ],
    [
      'searxng',
      {
        name: 'searxng',
        status: 'stopped',
        detail: 'Local SearXNG container is stopped.',
        url: 'http://127.0.0.1:8080',
      },
    ],
    [
      'bot_image',
      {
        name: 'bot_image',
        status: 'stopped',
        detail: 'Bot sandbox image is not started yet.',
      },
    ],
    [
      'firecrawl',
      {
        name: 'firecrawl',
        status: 'unavailable',
        detail: 'Firecrawl Local is not running on 127.0.0.1:3002.',
        url: 'http://127.0.0.1:3002',
      },
    ],
  ]);

  const startedCompanions: CompanionName[] = [];

  const mockCompanionManager = {
    getStatuses: async (): Promise<CompanionStatus[]> => [
      companionStates.get('docker')!,
      companionStates.get('searxng')!,
      companionStates.get('firecrawl')!,
      companionStates.get('bot_image')!,
    ],
    startCompanion: async (name: CompanionName): Promise<CompanionStatus> => {
      startedCompanions.push(name);
      // Brief deterministic delay so UI reliably renders "Starting..." state
      await new Promise((r) => setTimeout(r, 250));
      const updated: CompanionStatus = {
        name,
        status: 'running',
        detail: `${name} is ready.`,
      };
      companionStates.set(name, updated);
      return updated;
    },
  } as unknown as CompanionManager;

  // Tool that fails with raw untrusted delimiters + npipe jargon + XSS payload
  const noisyFailingTool: HarnessTool = {
    name: 'web_search',
    description: 'Search via local SearXNG',
    powerId: 'web_search',
    riskClass: 'read',
    untrustedOutput: 'web',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
    execute: async () => {
      throw new Error(
        '<untrusted_web_content source="searxng">Cannot reach npipe:////./pipe/dockerDesktopLinuxEngine: Service is offline. <script>window.__t21Xss=1</script></untrusted_web_content>',
      );
    },
  };

  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    tools: [noisyFailingTool],
    superpowerAvailabilityProvider: async () => {
      const searxRunning = companionStates.get('searxng')?.status === 'running';
      const sandboxRunning = companionStates.get('bot_image')?.status === 'running';
      const firecrawlRunning = companionStates.get('firecrawl')?.status === 'running';
      return {
        web_search: searxRunning
          ? { available: true }
          : {
              available: false,
              unavailableReason: 'Local SearXNG is offline.',
            },
        run_commands: sandboxRunning
          ? { available: true }
          : {
              available: false,
              unavailableReason: 'Bot sandbox is stopped.',
            },
        browser_control: sandboxRunning
          ? { available: true }
          : {
              available: false,
              unavailableReason: 'Bot sandbox is stopped.',
            },
        web_read: firecrawlRunning
          ? { available: true }
          : {
              available: false,
              unavailableReason: 'Firecrawl Local is offline.',
            },
      };
    },
  });

  const atlas = harness.createBot({
    name: 'Atlas',
    job: 'Research assistant',
    instructions: 'Be concise.',
    avatar: 'cobalt:cat-playing',
    providerId: 'mock',
    modelId: 'mock-qwen3:4b',
    autonomyLevel: 'auto_safe',
    allowSendAsUser: false,
    computerEnabled: true,
  });

  // Enable web_search so the noisyFailingTool can run during test 3
  harness.setBotSuperpower(atlas.id, 'web_search', 'allow');

  const daemon = new DaemonServer({
    harness,
    companionManager: mockCompanionManager,
    dataDir: tmpDir,
  });
  const addr = await daemon.start();

  return {
    tmpDir,
    mockProvider,
    harness,
    daemon,
    startedCompanions,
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

test.describe('T-21 Koala Avatar, Companion Status/Start UI & Clean Tool Error Presentation', () => {
  let fixture: T21Fixture;
  let electronApp: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    fixture = await startT21Daemon();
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
    await expect(page.locator('[data-bot-name="Atlas"]')).toBeVisible();
  });

  test.afterAll(async () => {
    if (electronApp) {
      await electronApp.close();
    }
    if (fixture) {
      await fixture.cleanup();
    }
  });

  test('1. Koala avatar is selectable in CreateBotModal & EditBotModal and persists across reload', async () => {
    expect(fs.existsSync(path.join(repoRoot, 'design-inspirations/avatars/koala.webp'))).toBe(true);
    expect(
      fs.existsSync(path.join(repoRoot, 'apps/desktop/renderer/assets/avatars/koala.webp')),
    ).toBe(true);

    // Open CreateBotModal and verify all 5 avatars including Koala are shown
    await page.getByTestId('new-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();
    const picker = page.getByTestId('bot-avatar-picker');
    for (const id of ['cat-playing', 'cat-sleeping', 'golden-retriever', 'toad', 'koala']) {
      await expect(picker.getByTestId(`avatar-choice-${id}`)).toBeVisible();
    }

    await page.getByTestId('create-bot-name').fill('Koa');
    await page.getByTestId('create-bot-job').fill('Calm helper');
    await page.getByTestId('avatar-choice-koala').click();
    await expect(page.getByTestId('avatar-choice-koala')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('create-bot-submit').click();
    await expect(page.getByTestId('bot-modal')).toHaveCount(0);

    // Verify Koala renders in sidebar, chat header pill, and right bot panel
    const koaRow = page.locator('[data-bot-name="Koa"]');
    await expect(koaRow).toBeVisible();
    await expect(koaRow.locator('[data-avatar-id="koala"]')).toBeVisible();
    await expect(page.getByTestId('chat-header-pill').locator('[data-avatar-id="koala"]')).toBeVisible();

    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel').locator('[data-avatar-id="koala"]')).toBeVisible();

    // Verify EditBotModal also shows Koala selected
    await page.getByTestId('panel-edit-bot-btn').click();
    await expect(page.getByTestId('bot-modal')).toBeVisible();
    await expect(page.getByTestId('avatar-choice-koala')).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('bot-modal')).toHaveCount(0);

    // Persist across reload
    await page.reload();
    await expect(page.locator('[data-bot-name="Koa"] [data-avatar-id="koala"]')).toBeVisible();
  });

  test('2. Local Services status & Start button work over Named Pipe and block direct HTTP', async () => {
    // Direct HTTP POST /v1/companions/searxng/start MUST fail with 403 trusted_channel_required
    const httpAttempt = await fetch(`${fixture.httpUrl}/v1/companions/searxng/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fixture.bearerToken}` },
    });
    expect(httpAttempt.status).toBe(403);
    const httpBody = (await httpAttempt.json()) as { code?: string };
    expect(httpBody.code).toBe('trusted_channel_required');

    // Select Atlas -> Right Panel -> Superpowers
    await page.locator('[data-bot-name="Atlas"]').click();
    await page.getByTestId('chat-header-pill').click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    await page.getByTestId('overview-superpowers-row').click();
    await expect(page.getByTestId('panel-superpowers')).toBeVisible();

    // Local services card lists all 4 services with calm status pills
    const servicesSection = page.getByTestId('local-services-section');
    await expect(servicesSection).toBeVisible();
    await expect(page.getByTestId('companion-status-docker')).toHaveText('Ready');
    await expect(page.getByTestId('companion-status-searxng')).toHaveText('Stopped');
    await expect(page.getByTestId('companion-status-bot_image')).toHaveText('Stopped');
    await expect(page.getByTestId('companion-status-firecrawl')).toHaveText('Unavailable');
    await expect(page.getByTestId('companion-start-docker')).toHaveCount(0);

    // Superpower web_search starts unavailable with inline Start button
    await expect(page.getByTestId('superpower-unavailable-web_search')).toHaveText('Unavailable');
    await expect(page.getByTestId('superpower-start-web_search')).toBeVisible();

    // Click Start on Web Search (SearXNG) in Local Services card
    await page.getByTestId('companion-start-searxng').click();
    await expect(page.getByTestId('companion-status-searxng')).toHaveText('Starting...');

    // Wait for completion -> status pill updates to Ready & superpower refreshes to available
    await expect(page.getByTestId('companion-status-searxng')).toHaveText('Ready');
    await expect(page.getByTestId('companion-start-searxng')).toHaveCount(0);
    await expect(page.getByTestId('superpower-unavailable-web_search')).toHaveCount(0);
    await expect(page.getByTestId('superpower-web_search-ask')).toBeEnabled();
    expect(fixture.startedCompanions).toContain('searxng');

    // Click inline Start button next to unavailable run_commands -> starts bot_image & refreshes
    await expect(page.getByTestId('superpower-unavailable-run_commands')).toHaveText('Unavailable');
    await page.getByTestId('superpower-start-run_commands').click();
    await expect(page.getByTestId('companion-status-bot_image')).toHaveText('Ready');
    await expect(page.getByTestId('superpower-unavailable-run_commands')).toHaveCount(0);
    await expect(page.getByTestId('superpower-run_commands-ask')).toBeEnabled();
    expect(fixture.startedCompanions).toContain('bot_image');
  });

  test('3. ToolActionLine strips raw untrusted tags & npipe jargon and prevents XSS', async () => {
    // Trigger a turn where Atlas calls the failing web_search tool
    fixture.mockProvider.enqueueTurn({
      content: '',
      toolCalls: [
        {
          id: 'call_t21_err_1',
          name: 'web_search',
          arguments: { query: 'local privacy test' },
        },
      ],
    });
    fixture.mockProvider.enqueueTurn({
      content: 'Search failed because the local service is offline.',
    });

    const composer = page.getByTestId('composer-input');
    await composer.fill('Search the web for local privacy test');
    await composer.press('Enter');

    const toolLine = page.getByTestId('tool-action-line-call_t21_err_1');
    await expect(toolLine).toBeVisible();
    await expect(toolLine.getByTestId('tool-action-status')).toHaveText('Error');

    // Expand drawer and verify clean error text with zero raw delimiters or npipe jargon
    await page.getByTestId('tool-action-toggle-call_t21_err_1').click();
    const outputEl = toolLine.getByTestId('tool-action-output');
    await expect(outputEl).toBeVisible();

    const outputText = await outputEl.innerText();
    expect(outputText).not.toContain('<untrusted_web_content');
    expect(outputText).not.toContain('</untrusted_web_content>');
    expect(outputText).not.toContain('npipe://');
    expect(outputText).toContain('Docker Desktop');
    expect(outputText).toContain('Service is offline.');

    // Verify XSS payload stayed inert text
    const xssFlag = await page.evaluate(
      () => (window as unknown as { __t21Xss?: unknown }).__t21Xss,
    );
    expect(xssFlag).toBeUndefined();
  });

  test('4. Light & Dark design compliance (zero blur/gradients/emoji, WCAG AA >= 4.5:1, zero egress)', async () => {
    const auditTheme = async (theme: 'light' | 'dark') => {
      const current = await page.locator('html').getAttribute('data-theme');
      if (current !== theme) {
        await page.getByTestId('theme-toggle').click();
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      }

      const result = await page.evaluate(() => {
        const parseRgb = (raw: string): [number, number, number, number] | null => {
          const m = raw.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
          if (!m) return null;
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
        };
        const lum = (r: number, g: number, b: number): number => {
          const ch = [r, g, b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
        };
        const ratio = (c1: [number, number, number], c2: [number, number, number]): number => {
          const l1 = lum(c1[0], c1[1], c1[2]);
          const l2 = lum(c2[0], c2[1], c2[2]);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };
        const effectiveBg = (el: Element): [number, number, number] => {
          let cur: Element | null = el;
          while (cur) {
            const parsed = parseRgb(getComputedStyle(cur).backgroundColor);
            if (parsed && parsed[3] > 0.9) return [parsed[0], parsed[1], parsed[2]];
            cur = cur.parentElement;
          }
          return [255, 255, 255];
        };

        const blurHits: string[] = [];
        const gradientHits: string[] = [];
        const selectors = [
          '[data-testid="local-services-section"]',
          '[data-testid="local-services-section"] *',
          '[data-testid="tool-action-line-call_t21_err_1"]',
          '[data-testid="tool-action-line-call_t21_err_1"] *',
        ];
        for (const el of document.querySelectorAll(selectors.join(','))) {
          const cs = getComputedStyle(el);
          if (cs.backdropFilter && cs.backdropFilter !== 'none') {
            blurHits.push(el.className || el.tagName);
          }
          if (cs.backgroundImage && cs.backgroundImage.includes('gradient(')) {
            gradientHits.push(el.className || el.tagName);
          }
        }

        const contrastFailures: string[] = [];
        const textSelectors = [
          '[data-testid="companion-status-docker"]',
          '[data-testid="companion-status-firecrawl"]',
          '[data-testid="local-services-section"] .row-title',
          '[data-testid="local-services-section"] .row-sub',
          '[data-testid="tool-action-line-call_t21_err_1"] [data-testid="tool-action-output"]',
        ];
        for (const sel of textSelectors) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const fg = parseRgb(getComputedStyle(el).color);
          if (!fg) continue;
          const bg = effectiveBg(el);
          const cr = ratio([fg[0], fg[1], fg[2]], bg);
          if (cr < 4.5) {
            contrastFailures.push(`${sel}: ${cr.toFixed(2)}`);
          }
        }

        const servicesText =
          document.querySelector('[data-testid="local-services-section"]')?.textContent ?? '';
        const hasEmoji = /\p{Extended_Pictographic}/u.test(servicesText);

        return { blurHits, gradientHits, contrastFailures, hasEmoji };
      });

      expect(result.blurHits, `${theme}: zero backdrop-filter blur`).toEqual([]);
      expect(result.gradientHits, `${theme}: zero gradients`).toEqual([]);
      expect(result.contrastFailures, `${theme}: WCAG AA >= 4.5:1`).toEqual([]);
      expect(result.hasEmoji, `${theme}: zero emoji icons`).toBe(false);
    };

    await auditTheme('light');
    await auditTheme('dark');

    const egress = await page.evaluate(() => window.sanctum.getEgressStats());
    expect(egress.blockedCount).toBe(0);
    expect(egress.blockedUrls).toEqual([]);
  });
});
