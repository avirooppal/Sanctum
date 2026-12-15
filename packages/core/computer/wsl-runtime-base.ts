import { execFile } from 'node:child_process';
import net from 'node:net';
import type {
  ActionResult,
  BrowserAction,
  ComputerSession,
  IContainerRuntime,
  OwnershipRecorder,
  SandboxExecRequest,
  SandboxExecResult,
} from '@sanctum/contracts';
import {
  resolveProcessInstallId,
  sanctumContainerLabelArgs,
  sanctumContainerLabels,
} from '@sanctum/contracts';

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ExecFn = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<ExecResult>;

export type BridgeRequestFn = (
  endpoint: string,
  action: BrowserAction,
) => Promise<ActionResult>;

export type ExecBridgeRequestFn = (
  endpoint: string,
  req: SandboxExecRequest,
) => Promise<SandboxExecResult>;

export type PortAllocatorFn = () => Promise<number>;

export interface WslRuntimeOptions {
  /** Container image name. Defaults to 'sanctum-bot:latest'. */
  image?: string;
  /** Host EgressProxy URL (e.g. 'http://127.0.0.1:18080'). */
  proxyUrl?: string;
  /** Hostname used inside the container to reach the host proxy. */
  containerProxyHost?: string;
  /** Idle timeout in milliseconds before auto-stopping container. Defaults to 10 minutes (600,000 ms). */
  idleTimeoutMs?: number;
  /** Container memory limit (default '2g'). */
  memoryLimit?: string;
  /** Container CPU limit (default '2'). */
  cpuLimit?: string;
  /** Container PID limit (default 128). */
  pidsLimit?: number;
  /** Whether to wrap CLI invocations with `wsl.exe --`. */
  useWslWrapper?: boolean;
  /** Optional WSL2 distro name (`wsl.exe -d <distro>`). */
  wslDistro?: string;
  /** Injectable command runner for offline unit tests. */
  exec?: ExecFn;
  /** Injectable Playwright bridge requester for offline unit tests. */
  bridgeRequest?: BridgeRequestFn;
  /** Injectable container /exec bridge requester for offline unit tests. */
  execBridgeRequest?: ExecBridgeRequestFn;
  /** Injectable loopback port allocator. */
  allocatePort?: PortAllocatorFn;
  /** Injectable clock. */
  now?: () => number;
  /** Milliseconds to wait for bridge /health on start. Set 0 to skip (e.g. unit tests). */
  readinessTimeoutMs?: number;
  /** Optional hook called before starting a container to ensure the engine (e.g. Docker Desktop) is running. */
  ensureEngineReady?: () => Promise<void>;
  /** Optional hook called before starting a container to ensure the bot sandbox image is built. */
  ensureImageReady?: (image: string) => Promise<void>;
  /** Optional install-ledger recorder for container/volume ownership. */
  ownership?: OwnershipRecorder;
}

export const DEFAULT_BOT_IMAGE = 'sanctum-bot:latest';
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_MEMORY_LIMIT = '2g';
export const DEFAULT_CPU_LIMIT = '2';
export const DEFAULT_PIDS_LIMIT = 128;

export function defaultExec(
  command: string,
  args: string[],
  options?: { timeoutMs?: number },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: options?.timeoutMs ?? 60_000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
          return;
        }
        const code =
          typeof (error as { code?: unknown }).code === 'number'
            ? ((error as { code: number }).code)
            : 1;
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr || error.message),
          exitCode: code,
        });
      },
    );
  });
}

export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

export async function defaultBridgeRequest(
  endpoint: string,
  action: BrowserAction,
): Promise<ActionResult> {
  const response = await fetch(`${endpoint.replace(/\/$/, '')}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action),
  });
  if (!response.ok) {
    return {
      ok: false,
      url: 'about:blank',
      error: `Bridge HTTP error ${response.status}`,
    };
  }
  return (await response.json()) as ActionResult;
}

export async function defaultExecBridgeRequest(
  endpoint: string,
  req: SandboxExecRequest,
): Promise<SandboxExecResult> {
  const rawTimeout =
    typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs)
      ? req.timeoutMs
      : 15_000;
  const timeoutMs = Math.min(60_000, Math.max(100, Math.floor(rawTimeout)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs + 2_000);
  try {
    const response = await fetch(`${endpoint.replace(/\/$/, '')}/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: req.command, timeoutMs }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      try {
        const parsed = JSON.parse(text) as Partial<SandboxExecResult>;
        return {
          ok: false,
          exitCode: parsed.exitCode ?? null,
          stdout: parsed.stdout ?? '',
          stderr: parsed.stderr ?? '',
          timedOut: Boolean(parsed.timedOut),
          error: parsed.error ?? `Bridge HTTP error ${response.status}`,
        };
      } catch {
        return {
          ok: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          error: `Bridge HTTP error ${response.status}`,
        };
      }
    }
    return JSON.parse(text) as SandboxExecResult;
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: isAbort,
      error: isAbort
        ? `Container exec bridge timed out after ${timeoutMs}ms.`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function sanitizeBotContainerId(botId: string): string {
  const cleaned = botId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  if (!cleaned) {
    throw new Error(`Invalid botId for container naming: "${botId}"`);
  }
  return cleaned;
}

export function buildContainerProxyUrl(
  proxyUrl: string,
  containerProxyHost: string,
  botId: string,
): string {
  const parsed = new URL(proxyUrl);
  const host = parsed.hostname.toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
    parsed.hostname = containerProxyHost;
  }
  parsed.username = encodeURIComponent(botId);
  parsed.password = '';
  return parsed.toString().replace(/\/$/, '');
}

interface ActiveContainerRecord {
  botId: string;
  containerName: string;
  volumeName: string;
  novncPort: number;
  bridgePort: number;
  session: ComputerSession;
  lastUrl: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Shared hardened lifecycle implementation for per-bot rootless WSL2 containers
 * (Podman preferred, Docker fallback).
 */
export abstract class WslContainerRuntimeBase implements IContainerRuntime {
  public abstract readonly engineName: 'podman' | 'docker';

  protected readonly image: string;
  protected readonly proxyUrl?: string;
  protected readonly containerProxyHost: string;
  protected readonly idleTimeoutMs: number;
  protected readonly memoryLimit: string;
  protected readonly cpuLimit: string;
  protected readonly pidsLimit: number;
  protected readonly useWslWrapper: boolean;
  protected readonly wslDistro?: string;
  protected readonly execFn: ExecFn;
  protected readonly bridgeRequestFn: BridgeRequestFn;
  protected readonly execBridgeRequestFn: ExecBridgeRequestFn;
  protected readonly allocatePortFn: PortAllocatorFn;
  protected readonly now: () => number;
  protected readonly readinessTimeoutMs: number;
  protected readonly ensureEngineReady?: () => Promise<void>;
  protected readonly ensureImageReady?: (image: string) => Promise<void>;
  protected readonly ownership?: OwnershipRecorder;

  private readonly containers = new Map<string, ActiveContainerRecord>();

  constructor(
    options: WslRuntimeOptions,
    defaults: { containerProxyHost: string; useWslWrapper: boolean },
  ) {
    this.image = options.image ?? DEFAULT_BOT_IMAGE;
    this.proxyUrl = options.proxyUrl;
    this.containerProxyHost = options.containerProxyHost ?? defaults.containerProxyHost;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.memoryLimit = options.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
    this.cpuLimit = options.cpuLimit ?? DEFAULT_CPU_LIMIT;
    this.pidsLimit = options.pidsLimit ?? DEFAULT_PIDS_LIMIT;
    this.useWslWrapper = options.useWslWrapper ?? defaults.useWslWrapper;
    this.wslDistro = options.wslDistro;
    this.execFn = options.exec ?? defaultExec;
    this.bridgeRequestFn = options.bridgeRequest ?? defaultBridgeRequest;
    this.execBridgeRequestFn = options.execBridgeRequest ?? defaultExecBridgeRequest;
    this.allocatePortFn = options.allocatePort ?? allocateLoopbackPort;
    this.now = options.now ?? (() => Date.now());
    this.readinessTimeoutMs =
      options.readinessTimeoutMs ?? (options.bridgeRequest ? 0 : 15_000);
    this.ensureEngineReady = options.ensureEngineReady;
    this.ensureImageReady = options.ensureImageReady;
    this.ownership = options.ownership;
  }

  protected abstract buildEngineCommand(engineArgs: string[]): {
    command: string;
    args: string[];
  };

  protected getExtraRunArgs(): string[] {
    return [];
  }

  protected async runEngine(
    engineArgs: string[],
    timeoutMs?: number,
  ): Promise<ExecResult> {
    const { command, args } = this.buildEngineCommand(engineArgs);
    return this.execFn(command, args, { timeoutMs });
  }

  /**
   * Builds hardened container run arguments:
   * - Non-root UID/GID 1000:1000
   * - --cap-drop=ALL, --security-opt=no-new-privileges, --read-only
   * - Writable /tmp and /run tmpfs + named persistent volume for /home/bot
   * - ZERO host filesystem bind mounts
   * - --pids-limit=128, --memory=2g, --cpus=2
   * - Loopback-only (127.0.0.1) port mappings for noVNC & Playwright bridge
   * - HTTP_PROXY / HTTPS_PROXY injected pointing to host EgressProxy
   */
  public buildRunArgs(
    botId: string,
    novncPort: number,
    bridgePort: number,
  ): string[] {
    const safeId = sanitizeBotContainerId(botId);
    const containerName = `sanctum-bot-${safeId}`;
    const volumeName = `sanctum-bot-${safeId}`;

    const args: string[] = [
      'run',
      '-d',
      '--rm',
      '--name',
      containerName,
      ...sanctumContainerLabelArgs(
        this.ownership?.installId ?? resolveProcessInstallId(),
        'bot',
      ),
      '--user',
      '1000:1000',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=256m',
      '--tmpfs',
      '/run:rw,noexec,nosuid,size=64m',
      `--pids-limit=${this.pidsLimit}`,
      `--memory=${this.memoryLimit}`,
      `--cpus=${this.cpuLimit}`,
      '-v',
      `${volumeName}:/home/bot`,
      '-p',
      `127.0.0.1:${novncPort}:6080`,
      '-p',
      `127.0.0.1:${bridgePort}:9223`,
      '-e',
      `SANCTUM_BOT_ID=${botId}`,
      '-e',
      'NO_PROXY=localhost,127.0.0.1',
      '-e',
      'no_proxy=localhost,127.0.0.1',
    ];

    if (this.proxyUrl) {
      const containerProxy = buildContainerProxyUrl(
        this.proxyUrl,
        this.containerProxyHost,
        botId,
      );
      args.push(
        '-e',
        `HTTP_PROXY=${containerProxy}`,
        '-e',
        `HTTPS_PROXY=${containerProxy}`,
        '-e',
        `http_proxy=${containerProxy}`,
        '-e',
        `https_proxy=${containerProxy}`,
      );
    }

    args.push(...this.getExtraRunArgs());
    args.push(this.image);
    return args;
  }

  public getSession(botId: string): ComputerSession | undefined {
    const rec = this.containers.get(botId);
    return rec ? { ...rec.session } : undefined;
  }

  public async ensureRunning(botId: string): Promise<ComputerSession> {
    const existing = this.containers.get(botId);
    const nowIso = new Date(this.now()).toISOString();

    if (existing && existing.session.status !== 'stopped') {
      existing.session = {
        ...existing.session,
        lastActivityAt: nowIso,
      };
      this.resetIdleTimer(existing);
      return { ...existing.session };
    }

    const safeId = sanitizeBotContainerId(botId);
    const containerName = `sanctum-bot-${safeId}`;
    const volumeName = `sanctum-bot-${safeId}`;

    if (this.ensureEngineReady) {
      await this.ensureEngineReady();
    }
    if (this.ensureImageReady) {
      await this.ensureImageReady(this.image);
    }

    // Best-effort cleanup of any stale container with the same name
    await this.runEngine(['rm', '-f', containerName], 10_000).catch(() => undefined);

    const novncPort = await this.allocatePortFn();
    const bridgePort = await this.allocatePortFn();
    const runArgs = this.buildRunArgs(botId, novncPort, bridgePort);
    const res = await this.runEngine(runArgs, 60_000);

    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to start ${this.engineName} container for bot "${botId}": ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }

    const containerId = res.stdout.trim() || containerName;
    const bridgeEndpoint = `http://127.0.0.1:${bridgePort}`;

    if (this.readinessTimeoutMs > 0) {
      await this.waitForBridgeReady(bridgeEndpoint, this.readinessTimeoutMs);
    }

    const session: ComputerSession = {
      botId,
      containerId,
      novncWsUrl: `ws://127.0.0.1:${novncPort}/websockify`,
      novncUrl: `http://127.0.0.1:${novncPort}/vnc.html?autoconnect=true&resize=scale`,
      playwrightEndpoint: bridgeEndpoint,
      status: 'running',
      startedAt: nowIso,
      lastActivityAt: nowIso,
    };

    const record: ActiveContainerRecord = {
      botId,
      containerName,
      volumeName,
      novncPort,
      bridgePort,
      session,
      lastUrl: 'about:blank',
      idleTimer: null,
    };

    this.containers.set(botId, record);
    this.recordBotOwnership(containerId, containerName, volumeName);
    this.resetIdleTimer(record);

    return { ...session };
  }

  private recordBotOwnership(
    containerId: string,
    containerName: string,
    volumeName: string,
  ): void {
    if (!this.ownership) return;
    const labels = sanctumContainerLabels(this.ownership.installId, 'bot');
    try {
      this.ownership.recordOwnership({
        installId: this.ownership.installId,
        action: 'create',
        kind: 'container',
        owner: 'sanctum',
        container: {
          engine: this.engineName,
          name: containerName,
          id: containerId,
          image: this.image,
          labels,
        },
        verified: true,
      });
      this.ownership.recordOwnership({
        installId: this.ownership.installId,
        action: 'create',
        kind: 'volume',
        owner: 'sanctum',
        container: { engine: this.engineName, name: volumeName, volume: volumeName, labels },
        verified: true,
      });
    } catch {
      // Ownership bookkeeping must never block starting a bot container.
    }
  }

  public async execBrowserAction(
    botId: string,
    action: BrowserAction,
  ): Promise<ActionResult> {
    const record = this.containers.get(botId);
    if (!record || record.session.status === 'stopped') {
      return {
        ok: false,
        url: 'about:blank',
        error: `Container for bot "${botId}" is not running.`,
      };
    }

    if (record.session.status === 'paused_for_human') {
      return {
        ok: false,
        url: record.lastUrl,
        error: `Container for bot "${botId}" is paused for human takeover.`,
      };
    }

    record.session = {
      ...record.session,
      lastActivityAt: new Date(this.now()).toISOString(),
    };
    this.resetIdleTimer(record);

    const result = await this.bridgeRequestFn(record.session.playwrightEndpoint, action);
    if (result.url) {
      record.lastUrl = result.url;
    }
    return result;
  }

  public async execCommand(
    botId: string,
    command: string,
    timeoutMs = 15_000,
  ): Promise<SandboxExecResult> {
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

    const record = this.containers.get(botId);
    if (!record || record.session.status === 'stopped') {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: `Container for bot "${botId}" is not running.`,
      };
    }

    if (record.session.status === 'paused_for_human') {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: `Container for bot "${botId}" is paused for human takeover.`,
      };
    }

    const rawTimeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : 15_000;
    const clampedTimeoutMs = Math.min(60_000, Math.max(100, Math.floor(rawTimeout)));
    record.session = {
      ...record.session,
      lastActivityAt: new Date(this.now()).toISOString(),
    };
    this.resetIdleTimer(record);

    return this.execBridgeRequestFn(record.session.playwrightEndpoint, {
      command,
      timeoutMs: clampedTimeoutMs,
    });
  }

  public async pauseForHuman(botId: string): Promise<void> {
    const record = this.containers.get(botId);
    if (!record || record.session.status === 'stopped') return;
    record.session = {
      ...record.session,
      status: 'paused_for_human',
    };
    this.resetIdleTimer(record);
  }

  public async resumeFromHuman(botId: string): Promise<void> {
    const record = this.containers.get(botId);
    if (!record || record.session.status === 'stopped') return;
    record.session = {
      ...record.session,
      status: 'running',
      lastActivityAt: new Date(this.now()).toISOString(),
    };
    this.resetIdleTimer(record);
  }

  public async stop(botId: string): Promise<void> {
    const record = this.containers.get(botId);
    if (!record) return;

    this.clearIdleTimer(record);
    if (record.session.status === 'stopped') return;

    record.session = {
      ...record.session,
      status: 'stopped',
    };

    await this.runEngine(['stop', '-t', '2', record.containerName], 15_000).catch(
      () => undefined,
    );
  }

  public async freezeAll(): Promise<void> {
    const active = Array.from(this.containers.values()).filter(
      (r) => r.session.status !== 'stopped',
    );
    await Promise.all(
      active.map(async (record) => {
        this.clearIdleTimer(record);
        record.session = {
          ...record.session,
          status: 'stopped',
        };
        await this.runEngine(['stop', '-t', '1', record.containerName], 10_000).catch(
          () => undefined,
        );
      }),
    );
  }

  public dispose(): void {
    for (const record of this.containers.values()) {
      this.clearIdleTimer(record);
    }
  }

  private clearIdleTimer(record: ActiveContainerRecord): void {
    if (record.idleTimer !== null) {
      clearTimeout(record.idleTimer);
      record.idleTimer = null;
    }
  }

  private resetIdleTimer(record: ActiveContainerRecord): void {
    this.clearIdleTimer(record);
    if (this.idleTimeoutMs <= 0) return;
    const timer = setTimeout(() => {
      void this.stop(record.botId);
    }, this.idleTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    record.idleTimer = timer;
  }

  private async waitForBridgeReady(
    endpoint: string,
    timeoutMs: number,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${endpoint}/health`);
        if (res.ok) return;
      } catch {
        // Not ready yet
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Container Playwright bridge at ${endpoint} did not become ready within ${timeoutMs}ms.`);
  }
}
