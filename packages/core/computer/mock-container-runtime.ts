import type {
  ActionResult,
  BrowserAction,
  ComputerSession,
  IContainerRuntime,
  SandboxExecResult,
} from '@sanctum/contracts';

export type MockExecHandler =
  | Partial<SandboxExecResult>
  | ((command: string, timeoutMs?: number) => SandboxExecResult | Promise<SandboxExecResult>);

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
  readonly execHandlers?: Array<{ pattern: string | RegExp; handler: MockExecHandler }>;
}

interface InternalBotState {
  session: ComputerSession;
  lastActivityMs: number;
  currentUrl: string;
  currentTitle: string;
  currentDom: string;
  inputs: Map<string, string>;
  secretFilledSelectors: Set<string>;
  secretFilledValues: Set<string>;
  lastScreenshotMaskSelectors: string[];
}

const DEFAULT_BLANK_PAGE: MockPageFixture = {
  url: 'about:blank',
  title: 'New Tab',
  dom: '<html><body><main>Blank Page</main></body></html>',
  screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};

// Solid black 1x1 PNG representing a DOM-masked screenshot when password/secret inputs are masked
const MASKED_SCREENSHOT_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export class MockContainerRuntime implements IContainerRuntime {
  private readonly now: () => number;
  private readonly pages = new Map<string, MockPageFixture>();
  private readonly containers = new Map<string, InternalBotState>();
  private readonly execHandlers: Array<{ pattern: string | RegExp; handler: MockExecHandler }> = [];
  private nextPort = 6080;

  public readonly recordedActions: Array<{ botId: string; action: BrowserAction }> = [];
  public readonly recordedExecs: Array<{ botId: string; command: string; timeoutMs?: number }> = [];
  public freezeCount = 0;

  constructor(options: MockContainerRuntimeOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.pages.set(DEFAULT_BLANK_PAGE.url, DEFAULT_BLANK_PAGE);
    for (const page of options.pages ?? []) {
      this.pages.set(page.url, page);
    }
    for (const entry of options.execHandlers ?? []) {
      this.execHandlers.push(entry);
    }
  }

  public setExecHandler(pattern: string | RegExp, handler: MockExecHandler): void {
    this.execHandlers.unshift({ pattern, handler });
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

  public getCurrentOrigin(botId: string): string | undefined {
    const state = this.containers.get(botId);
    if (!state || state.session.status === 'stopped') return undefined;
    try {
      const parsed = new URL(state.currentUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin.toLowerCase();
      }
    } catch {
      // Fall through to raw URL (e.g. about:blank)
    }
    return state.currentUrl;
  }

  public getMaskedSelectors(botId: string): string[] {
    const state = this.containers.get(botId);
    if (!state) return ['input[type="password"]', '[data-sanctum-secret-filled="true"]'];
    return [
      ...new Set([
        'input[type="password"]',
        '[data-sanctum-secret-filled="true"]',
        ...state.secretFilledSelectors,
      ]),
    ];
  }

  public getLastScreenshotMaskSelectors(botId: string): string[] {
    const state = this.containers.get(botId);
    return state ? [...state.lastScreenshotMaskSelectors] : [];
  }

  public getInputValue(botId: string, selector: string): string | undefined {
    return this.containers.get(botId)?.inputs.get(selector);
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
      novncUrl: `http://127.0.0.1:${novncPort}/vnc.html?autoconnect=true&resize=scale`,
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
      secretFilledSelectors: new Set(),
      secretFilledValues: new Set(),
      lastScreenshotMaskSelectors: [],
    });

    return { ...session };
  }

  public async execBrowserAction(botId: string, action: BrowserAction): Promise<ActionResult> {
    // Never store plaintext resolvedValue in recordedActions
    const recordedAction: BrowserAction =
      action.type === 'fill_secret'
        ? { type: 'fill_secret', selector: action.selector, secretId: action.secretId }
        : action;
    this.recordedActions.push({ botId, action: recordedAction });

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
        state.inputs.clear();
        state.secretFilledSelectors.clear();
        state.secretFilledValues.clear();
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
        const appliedMasks = [
          ...new Set([
            'input[type="password"]',
            '[data-sanctum-secret-filled="true"]',
            ...state.secretFilledSelectors,
            ...(action.maskSelectors ?? []),
          ]),
        ];
        state.lastScreenshotMaskSelectors = appliedMasks;

        let screenshotBase64 = fixture?.screenshotBase64 ?? DEFAULT_BLANK_PAGE.screenshotBase64!;
        // If any secret-filled inputs exist on the page, return masked PNG so secret pixels never appear
        if (state.secretFilledSelectors.size > 0) {
          screenshotBase64 = MASKED_SCREENSHOT_PNG_BASE64;
        } else if (state.secretFilledValues.size > 0) {
          const decoded = Buffer.from(screenshotBase64, 'base64').toString('utf8');
          for (const val of state.secretFilledValues) {
            if (screenshotBase64.includes(val) || decoded.includes(val)) {
              screenshotBase64 = MASKED_SCREENSHOT_PNG_BASE64;
              break;
            }
          }
        }

        return {
          ok: true,
          url: state.currentUrl,
          title: state.currentTitle,
          screenshotBase64,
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
        // Store masked marker only; never echo plaintext in ActionResult or inputs
        state.inputs.set(action.selector, '[MASKED_SECRET]');
        state.secretFilledSelectors.add(action.selector);
        if (typeof action.resolvedValue === 'string' && action.resolvedValue.length > 0) {
          state.secretFilledValues.add(action.resolvedValue);
        }
        return {
          ok: true,
          url: state.currentUrl,
          title: state.currentTitle,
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

  public async execCommand(
    botId: string,
    command: string,
    timeoutMs = 15_000,
  ): Promise<SandboxExecResult> {
    this.recordedExecs.push({ botId, command, timeoutMs });

    if (typeof command !== 'string' || command.trim().length === 0) {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: 'Command must be a non-empty string.',
      };
    }
    if (command.length > 8192) {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: 'Command exceeds 8192 character limit.',
      };
    }

    const state = this.containers.get(botId);
    if (!state || state.session.status === 'stopped') {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: `Container for bot "${botId}" is not running.`,
      };
    }

    if (state.session.status === 'paused_for_human') {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: `Container for bot "${botId}" is paused for human takeover.`,
      };
    }

    const nowMs = this.now();
    state.lastActivityMs = nowMs;
    state.session = {
      ...state.session,
      lastActivityAt: new Date(nowMs).toISOString(),
    };

    const rawTimeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : 15_000;
    const clampedTimeout = Math.min(60_000, Math.max(100, Math.floor(rawTimeout)));
    let rawResult: SandboxExecResult = {
      ok: true,
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
    };

    for (const entry of this.execHandlers) {
      const matched =
        typeof entry.pattern === 'string'
          ? command.includes(entry.pattern)
          : entry.pattern.test(command);
      if (!matched) continue;
      if (typeof entry.handler === 'function') {
        rawResult = await entry.handler(command, clampedTimeout);
      } else {
        rawResult = {
          ok: entry.handler.ok ?? (entry.handler.timedOut ? false : (entry.handler.exitCode ?? 0) === 0),
          exitCode: entry.handler.exitCode ?? (entry.handler.timedOut ? null : 0),
          stdout: entry.handler.stdout ?? '',
          stderr: entry.handler.stderr ?? '',
          timedOut: entry.handler.timedOut ?? false,
          ...(entry.handler.error ? { error: entry.handler.error } : {}),
        };
      }
      break;
    }

    const cap16KiB = (text: string) => {
      const buf = Buffer.from(text, 'utf8');
      return buf.length > 16 * 1024 ? buf.subarray(0, 16 * 1024).toString('utf8') : text;
    };

    return {
      ...rawResult,
      stdout: cap16KiB(rawResult.stdout ?? ''),
      stderr: cap16KiB(rawResult.stderr ?? ''),
    };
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
