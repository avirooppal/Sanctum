import type {
  ActionResult,
  BrowserAction,
  ComputerSession,
  IContainerRuntime,
} from '@sanctum/contracts';

export interface MockPageFixture {
  readonly url: string;
  readonly title: string;
  readonly dom: string;
  readonly loginGate?: boolean;
  readonly loginGateReason?: string;
  readonly screenshotBase64?: string;
}

export interface MockContainerRuntimeOptions {
  readonly now?: () => number;
  readonly pages?: MockPageFixture[];
}

interface InternalBotState {
  session: ComputerSession;
  lastActivityMs: number;
  currentUrl: string;
  currentTitle: string;
  currentDom: string;
  inputs: Map<string, string>;
}

const DEFAULT_BLANK_PAGE: MockPageFixture = {
  url: 'about:blank',
  title: 'New Tab',
  dom: '<html><body><main>Blank Page</main></body></html>',
  screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};

export class MockContainerRuntime implements IContainerRuntime {
  private readonly now: () => number;
  private readonly pages = new Map<string, MockPageFixture>();
  private readonly containers = new Map<string, InternalBotState>();
  private nextPort = 6080;

  public readonly recordedActions: Array<{ botId: string; action: BrowserAction }> = [];
  public freezeCount = 0;

  constructor(options: MockContainerRuntimeOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.pages.set(DEFAULT_BLANK_PAGE.url, DEFAULT_BLANK_PAGE);
    for (const page of options.pages ?? []) {
      this.pages.set(page.url, page);
    }
  }

  public setPage(fixture: MockPageFixture): void {
    this.pages.set(fixture.url, fixture);
  }

  public getSession(botId: string): ComputerSession | undefined {
    const state = this.containers.get(botId);
    return state ? { ...state.session } : undefined;
  }

  public getIdleMs(botId: string): number | undefined {
    const state = this.containers.get(botId);
    if (!state || state.session.status === 'stopped') return undefined;
    return Math.max(0, this.now() - state.lastActivityMs);
  }

  public async ensureRunning(botId: string): Promise<ComputerSession> {
    const existing = this.containers.get(botId);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    if (existing && existing.session.status !== 'stopped') {
      existing.lastActivityMs = nowMs;
      existing.session = {
        ...existing.session,
        lastActivityAt: nowIso,
      };
      return { ...existing.session };
    }

    const novncPort = this.nextPort++;
    const pwPort = novncPort + 1000;
    const session: ComputerSession = {
      botId,
      containerId: `mock-ctr-${botId}`,
      novncWsUrl: `ws://127.0.0.1:${novncPort}/websockify`,
      playwrightEndpoint: `ws://127.0.0.1:${pwPort}/playwright`,
      status: 'running',
      startedAt: nowIso,
      lastActivityAt: nowIso,
    };

    this.containers.set(botId, {
      session,
      lastActivityMs: nowMs,
      currentUrl: DEFAULT_BLANK_PAGE.url,
      currentTitle: DEFAULT_BLANK_PAGE.title,
      currentDom: DEFAULT_BLANK_PAGE.dom,
      inputs: new Map(),
    });

    return { ...session };
  }

  public async execBrowserAction(botId: string, action: BrowserAction): Promise<ActionResult> {
    this.recordedActions.push({ botId, action });

    const state = this.containers.get(botId);
    if (!state || state.session.status === 'stopped') {
      return {
        ok: false,
        url: 'about:blank',
        error: `Container for bot "${botId}" is not running.`,
      };
    }

    if (state.session.status === 'paused_for_human') {
      return {
        ok: false,
        url: state.currentUrl,
        title: state.currentTitle,
        error: `Container for bot "${botId}" is paused for human takeover.`,
      };
    }

    const nowMs = this.now();
    state.lastActivityMs = nowMs;
    state.session = {
      ...state.session,
      lastActivityAt: new Date(nowMs).toISOString(),
    };

    switch (action.type) {
      case 'navigate': {
        const fixture = this.pages.get(action.url) ?? {
          url: action.url,
          title: `Page ${action.url}`,
          dom: `<html><body><h1>${action.url}</h1></body></html>`,
          screenshotBase64: DEFAULT_BLANK_PAGE.screenshotBase64,
        };
        state.currentUrl = fixture.url;
        state.currentTitle = fixture.title;
        state.currentDom = fixture.dom;
        return {
          ok: true,
          url: state.currentUrl,
          title: state.currentTitle,
          domSnapshot: state.currentDom,
          loginGateDetected: fixture.loginGate ?? false,
          loginGateReason: fixture.loginGateReason,
        };
      }

      case 'snapshot_dom': {
        const fixture = this.pages.get(state.currentUrl);
        return {
          ok: true,
          url: state.currentUrl,
          title: state.currentTitle,
          domSnapshot: state.currentDom,
          loginGateDetected: fixture?.loginGate ?? false,
          loginGateReason: fixture?.loginGateReason,
        };
      }

      case 'screenshot': {
        const fixture = this.pages.get(state.currentUrl);
        return {
          ok: true,
          url: state.currentUrl,
          title: state.currentTitle,
          screenshotBase64: fixture?.screenshotBase64 ?? DEFAULT_BLANK_PAGE.screenshotBase64,
        };
      }

      case 'type': {
        state.inputs.set(action.selector, action.text);
        return {
          ok: true,
          url: state.currentUrl,
          title: state.currentTitle,
          domSnapshot: state.currentDom,
        };
      }

      case 'fill_secret': {
        state.inputs.set(action.selector, action.resolvedValue ?? `[secret:${action.secretId}]`);
        return {
          ok: true,
          url: state.currentUrl,
          title: state.currentTitle,
          domSnapshot: state.currentDom,
        };
      }

      case 'click':
      case 'scroll':
      case 'press_key': {
        return {
          ok: true,
          url: state.currentUrl,
          title: state.currentTitle,
          domSnapshot: state.currentDom,
        };
      }
    }
  }

  public async pauseForHuman(botId: string): Promise<void> {
    const state = this.containers.get(botId);
    if (!state || state.session.status === 'stopped') return;
    state.session = {
      ...state.session,
      status: 'paused_for_human',
    };
  }

  public async resumeFromHuman(botId: string): Promise<void> {
    const state = this.containers.get(botId);
    if (!state || state.session.status === 'stopped') return;
    const nowMs = this.now();
    state.lastActivityMs = nowMs;
    state.session = {
      ...state.session,
      status: 'running',
      lastActivityAt: new Date(nowMs).toISOString(),
    };
  }

  public async stop(botId: string): Promise<void> {
    const state = this.containers.get(botId);
    if (!state) return;
    state.session = {
      ...state.session,
      status: 'stopped',
    };
  }

  public async freezeAll(): Promise<void> {
    this.freezeCount += 1;
    for (const state of this.containers.values()) {
      if (state.session.status === 'running') {
        state.session = {
          ...state.session,
          status: 'paused_for_human',
        };
      }
    }
  }
}
