import fs from 'node:fs';
import path from 'node:path';
import type { ActionResult, BrowserAction, ComputerSession } from '@sanctum/contracts';

export interface LocalBrowserRuntimeOptions {
  readonly dataDir: string;
  readonly headless?: boolean;
}

interface PlaywrightPageLike {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  click(selector: string, opts?: { timeout?: number }): Promise<void>;
  fill(selector: string, text: string, opts?: { timeout?: number }): Promise<void>;
  mouse?: { wheel(dx: number, dy: number): Promise<void> };
  keyboard?: { press(key: string): Promise<void> };
  title(): Promise<string>;
  url(): string;
  content(): Promise<string>;
  screenshot(opts?: { type?: 'png'; fullPage?: boolean }): Promise<Buffer>;
}

interface PlaywrightContextLike {
  pages(): PlaywrightPageLike[];
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

interface LocalBotBrowserState {
  readonly botId: string;
  readonly profileDir: string;
  context: PlaywrightContextLike;
  page: PlaywrightPageLike;
  status: 'running' | 'paused_for_human';
  startedAt: string;
  lastActivityAt: string;
  latestFramePng: Buffer | null;
}

async function loadPlaywrightChromium(): Promise<{
  launchPersistentContext(
    userDataDir: string,
    options: { headless: boolean; args: string[] },
  ): Promise<PlaywrightContextLike>;
} | null> {
  try {
    const mod = (await import('playwright-core')) as {
      chromium?: {
        launchPersistentContext(
          dir: string,
          opts: { headless: boolean; args: string[] },
        ): Promise<PlaywrightContextLike>;
      };
    };
    if (mod.chromium) return mod.chromium;
  } catch {
    // Fallback below
  }
  try {
    const mod = (await import('playwright')) as {
      chromium?: {
        launchPersistentContext(
          dir: string,
          opts: { headless: boolean; args: string[] },
        ): Promise<PlaywrightContextLike>;
      };
    };
    if (mod.chromium) return mod.chromium;
  } catch {
    // Not installed
  }
  return null;
}

/**
 * Isolated per-bot local Playwright Chromium browser runtime.
 * Stores each bot's cookies/profile strictly in `<dataDir>/bots/<botId>/browser-profile`
 * and captures live PNG frames for the Computer Tab.
 */
export class LocalBrowserRuntime {
  private readonly dataDir: string;
  private readonly headless: boolean;
  private readonly sessions = new Map<string, LocalBotBrowserState>();

  constructor(options: LocalBrowserRuntimeOptions) {
    this.dataDir = options.dataDir;
    this.headless = options.headless ?? true;
  }

  public getProfileDir(botId: string): string {
    const safeBotId = botId.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.dataDir, 'bots', safeBotId, 'browser-profile');
  }

  public getSessionInfo(botId: string): ComputerSession | null {
    const state = this.sessions.get(botId);
    if (!state) return null;
    return {
      botId,
      containerId: `local-browser-${botId}`,
      novncWsUrl: '',
      playwrightEndpoint: 'local-persistent',
      status: state.status,
      startedAt: state.startedAt,
      lastActivityAt: state.lastActivityAt,
    };
  }

  public getLatestFrame(botId: string): Buffer | null {
    return this.sessions.get(botId)?.latestFramePng ?? null;
  }

  public async ensureStarted(botId: string): Promise<ComputerSession> {
    const existing = this.sessions.get(botId);
    if (existing) {
      return this.getSessionInfo(botId)!;
    }

    const chromium = await loadPlaywrightChromium();
    if (!chromium) {
      throw new Error(
        'Playwright Chromium is not installed. Run "npx playwright install chromium" to enable local per-bot browsers.',
      );
    }

    const profileDir = this.getProfileDir(botId);
    fs.mkdirSync(profileDir, { recursive: true });

    const context = await chromium.launchPersistentContext(profileDir, {
      headless: this.headless,
      args: ['--no-first-run', '--disable-dev-shm-usage'],
    });
    const page = context.pages()[0] ?? (await context.newPage());
    const now = new Date().toISOString();
    const state: LocalBotBrowserState = {
      botId,
      profileDir,
      context,
      page,
      status: 'running',
      startedAt: now,
      lastActivityAt: now,
      latestFramePng: null,
    };
    try {
      state.latestFramePng = await page.screenshot({ type: 'png' });
    } catch {
      // Initial blank screenshot optional
    }
    this.sessions.set(botId, state);
    return this.getSessionInfo(botId)!;
  }

  public pauseForHuman(botId: string): ComputerSession | null {
    const state = this.sessions.get(botId);
    if (!state) return null;
    state.status = 'paused_for_human';
    state.lastActivityAt = new Date().toISOString();
    return this.getSessionInfo(botId);
  }

  public resumeFromHuman(botId: string): ComputerSession | null {
    const state = this.sessions.get(botId);
    if (!state) return null;
    state.status = 'running';
    state.lastActivityAt = new Date().toISOString();
    return this.getSessionInfo(botId);
  }

  public async executeAction(botId: string, action: BrowserAction): Promise<ActionResult> {
    await this.ensureStarted(botId);
    const state = this.sessions.get(botId)!;
    if (state.status === 'paused_for_human') {
      return {
        ok: false,
        url: state.page.url(),
        error: 'Browser is paused for human takeover.',
      };
    }

    state.lastActivityAt = new Date().toISOString();
    try {
      switch (action.type) {
        case 'navigate':
          await state.page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          break;
        case 'click':
          await state.page.click(action.selector, { timeout: 10_000 });
          break;
        case 'type':
          await state.page.fill(action.selector, action.text, { timeout: 10_000 });
          break;
        case 'fill_secret':
          await state.page.fill(action.selector, action.resolvedValue ?? '', { timeout: 10_000 });
          break;
        case 'scroll':
          await state.page.mouse?.wheel(0, action.deltaY);
          break;
        case 'press_key':
          await state.page.keyboard?.press(action.key);
          break;
        case 'snapshot_dom':
        case 'screenshot':
          break;
      }

      const png = await state.page.screenshot({ type: 'png' });
      state.latestFramePng = png;
      const title = await state.page.title().catch(() => '');
      const domSnapshot =
        action.type === 'snapshot_dom'
          ? await state.page.content().catch(() => '')
          : undefined;

      return {
        ok: true,
        url: state.page.url(),
        title,
        ...(domSnapshot !== undefined ? { domSnapshot } : {}),
        screenshotBase64: png.toString('base64'),
      };
    } catch (err) {
      return {
        ok: false,
        url: state.page.url(),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async close(botId: string): Promise<void> {
    const state = this.sessions.get(botId);
    if (!state) return;
    this.sessions.delete(botId);
    await state.context.close().catch(() => undefined);
  }

  public async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
}
