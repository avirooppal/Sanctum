import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CompanionName,
  CompanionStatus,
  OwnershipRecorder,
} from '@sanctum/contracts';
import {
  resolveProcessInstallId,
  sanctumContainerLabelArgs,
  sanctumContainerLabels,
} from '@sanctum/contracts';
import { DEFAULT_BOT_IMAGE, defaultExec, type ExecFn } from './wsl-runtime-base.js';

export const DEFAULT_DOCKER_DESKTOP_EXE =
  'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';
export const DEFAULT_SEARXNG_IMAGE = 'searxng/searxng:latest';
export const DEFAULT_FIRECRAWL_IMAGE = 'sanctum-firecrawl:latest';
export const SEARXNG_CONTAINER_NAME = 'sanctum-searxng';
export const FIRECRAWL_CONTAINER_NAME = 'sanctum-firecrawl';

export interface CompanionManagerOptions {
  readonly dataDir: string;
  readonly repoRoot?: string;
  readonly dockerDesktopExePath?: string;
  readonly searxngPort?: number;
  readonly firecrawlPort?: number;
  readonly botImageName?: string;
  readonly searxngImage?: string;
  readonly firecrawlImage?: string;
  readonly dockerStartTimeoutMs?: number;
  readonly exec?: ExecFn;
  readonly spawnDetached?: (exePath: string) => void;
  readonly fileExists?: (p: string) => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly ownership?: OwnershipRecorder;
}

function defaultSpawnDetached(exePath: string): void {
  const child = spawn(exePath, [], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findRepoRoot(startDir: string): string {
  let current = path.resolve(startDir);
  for (let i = 0; i < 8; i += 1) {
    if (fs.existsSync(path.join(current, 'container', 'bot-image', 'Dockerfile'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(startDir);
}

/**
 * Auto-manages local Docker Engine and loopback-bound companion containers
 * (SearXNG, Firecrawl Local, and the per-bot sandbox image `sanctum-bot:latest`).
 */
export class CompanionManager {
  private readonly dataDir: string;
  private readonly repoRoot: string;
  private readonly dockerDesktopExePath: string;
  private readonly searxngPort: number;
  private readonly firecrawlPort: number;
  private readonly botImageName: string;
  private readonly searxngImage: string;
  private readonly firecrawlImage: string;
  private readonly dockerStartTimeoutMs: number;
  private readonly execFn: ExecFn;
  private readonly spawnDetached: (exePath: string) => void;
  private readonly fileExists: (p: string) => boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly platform: NodeJS.Platform;
  private readonly ownership?: OwnershipRecorder;

  private readonly inFlightStarts = new Map<CompanionName, Promise<CompanionStatus>>();

  constructor(options: CompanionManagerOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.repoRoot = options.repoRoot
      ? path.resolve(options.repoRoot)
      : findRepoRoot(process.cwd());
    this.dockerDesktopExePath = options.dockerDesktopExePath ?? DEFAULT_DOCKER_DESKTOP_EXE;
    this.searxngPort = options.searxngPort ?? 8080;
    this.firecrawlPort = options.firecrawlPort ?? 3002;
    this.botImageName = options.botImageName ?? DEFAULT_BOT_IMAGE;
    this.searxngImage = options.searxngImage ?? DEFAULT_SEARXNG_IMAGE;
    this.firecrawlImage = options.firecrawlImage ?? DEFAULT_FIRECRAWL_IMAGE;
    this.dockerStartTimeoutMs = options.dockerStartTimeoutMs ?? 90_000;
    this.execFn = options.exec ?? defaultExec;
    this.spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
    this.fileExists = options.fileExists ?? ((p) => fs.existsSync(p));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.platform = options.platform ?? process.platform;
    this.ownership = options.ownership;
  }

  public getSearxngUrl(): string {
    return `http://127.0.0.1:${this.searxngPort}`;
  }

  public getFirecrawlUrl(): string {
    return `http://127.0.0.1:${this.firecrawlPort}`;
  }

  public hasDockerDesktopInstalled(): boolean {
    return this.platform === 'win32' && this.fileExists(this.dockerDesktopExePath);
  }

  public getFirecrawlToken(): string {
    const tokenPath = path.join(this.dataDir, 'firecrawl.token');
    if (fs.existsSync(tokenPath)) {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim();
      if (existing.length >= 16) return existing;
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(tokenPath, token, { mode: 0o600 });
    return token;
  }

  public ensureSearxngSettingsFile(): string {
    const dir = path.join(this.dataDir, 'searxng');
    fs.mkdirSync(dir, { recursive: true });
    const settingsPath = path.join(dir, 'settings.yml');
    if (fs.existsSync(settingsPath)) {
      const existing = fs.readFileSync(settingsPath, 'utf8');
      if (existing.includes('json') && existing.includes('limiter: false')) {
        return settingsPath;
      }
    }
    const secretKey = crypto.randomBytes(32).toString('hex');
    const content = [
      'use_default_settings: true',
      'server:',
      `  secret_key: "${secretKey}"`,
      '  limiter: false',
      '  image_proxy: false',
      'search:',
      '  formats:',
      '    - html',
      '    - json',
      '',
    ].join('\n');
    fs.writeFileSync(settingsPath, content, { encoding: 'utf8', mode: 0o600 });
    return settingsPath;
  }

  private async isDockerRunning(timeoutMs = 3_000): Promise<{ ok: boolean; version?: string; error?: string }> {
    const res = await this.execFn('docker', ['info', '--format', '{{.ServerVersion}}'], {
      timeoutMs,
    }).catch((err) => ({
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: 1,
    }));
    if (res.exitCode === 0 && res.stdout.trim()) {
      return { ok: true, version: res.stdout.trim().split(/\r?\n/)[0] };
    }
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() || 'Docker daemon not responding.' };
  }

  private async isSearxngHealthy(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await this.fetchImpl(
        `${this.getSearxngUrl()}/search?q=test&format=json`,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        },
      );
      if (!res.ok) return false;
      const ct = res.headers.get('content-type') ?? '';
      return ct.includes('json') || res.status === 200;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async isFirecrawlHealthy(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    try {
      const base = this.getFirecrawlUrl();
      for (const ep of ['/v2/health', '/health', '/v0/health/liveness', '/']) {
        const res = await this.fetchImpl(`${base}${ep}`, {
          method: 'GET',
          headers: { 'x-firecrawl-cloud': 'off' },
          signal: controller.signal,
        });
        if (res.ok) return true;
        if (res.status !== 404) break;
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Ensures Docker Engine is running. On Windows, if `docker info` fails and
   * Docker Desktop is installed, launches it as a normal user process and polls up to 90s.
   */
  public async ensureDockerEngine(): Promise<{ ok: boolean; detail: string }> {
    const first = await this.isDockerRunning();
    if (first.ok) {
      return { ok: true, detail: `Docker Engine ${first.version ?? ''} running.`.trim() };
    }

    if (this.platform === 'win32' && this.fileExists(this.dockerDesktopExePath)) {
      try {
        this.spawnDetached(this.dockerDesktopExePath);
      } catch (err) {
        return {
          ok: false,
          detail: `Failed to launch Docker Desktop: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const deadline = Date.now() + this.dockerStartTimeoutMs;
      while (Date.now() < deadline) {
        await this.sleep(2_000);
        const check = await this.isDockerRunning();
        if (check.ok) {
          return {
            ok: true,
            detail: `Docker Desktop started (Engine ${check.version ?? 'ready'}).`,
          };
        }
      }
      return {
        ok: false,
        detail: `Docker Desktop was launched but did not become ready within ${Math.round(this.dockerStartTimeoutMs / 1000)}s.`,
      };
    }

    return {
      ok: false,
      detail: first.error || 'Docker Engine is not running and Docker Desktop was not found.',
    };
  }

  private labelArgs(component: string): string[] {
    return sanctumContainerLabelArgs(
      this.ownership?.installId ?? resolveProcessInstallId(),
      component,
    );
  }

  private async imagePresent(image: string): Promise<boolean> {
    const inspect = await this.execFn('docker', ['image', 'inspect', image], { timeoutMs: 10_000 });
    return inspect.exitCode === 0;
  }

  private recordImage(image: string, owner: 'sanctum' | 'preexisting', details?: Record<string, unknown>): void {
    if (!this.ownership) return;
    try {
      this.ownership.recordOwnership({
        installId: this.ownership.installId,
        action: owner === 'sanctum' ? 'create' : 'adopt',
        kind: 'image',
        owner,
        container: {
          engine: 'docker',
          name: image,
          image,
          labels: sanctumContainerLabels(this.ownership.installId, image),
        },
        verified: true,
        details,
      });
    } catch {
      // Ownership bookkeeping must never block starting a companion.
    }
  }

  private recordContainer(
    component: 'searxng' | 'firecrawl',
    name: string,
    image: string,
    containerId?: string,
  ): void {
    if (!this.ownership) return;
    try {
      this.ownership.recordOwnership({
        installId: this.ownership.installId,
        action: 'create',
        kind: 'container',
        owner: 'sanctum',
        container: {
          engine: 'docker',
          name,
          ...(containerId ? { id: containerId } : {}),
          image,
          labels: sanctumContainerLabels(this.ownership.installId, component),
        },
        verified: true,
      });
    } catch {
      // Ownership bookkeeping must never block starting a companion.
    }
  }

  public async ensureSearxng(): Promise<CompanionStatus> {
    const url = this.getSearxngUrl();
    if (await this.isSearxngHealthy()) {
      return {
        name: 'searxng',
        status: 'running',
        url,
        detail: `Local SearXNG healthy on 127.0.0.1:${this.searxngPort}.`,
      };
    }

    const docker = await this.ensureDockerEngine();
    if (!docker.ok) {
      return {
        name: 'searxng',
        status: 'unavailable',
        url,
        detail: docker.detail,
      };
    }

    const settingsPath = this.ensureSearxngSettingsFile();
    const imageExisted = await this.imagePresent(this.searxngImage);
    await this.execFn('docker', ['rm', '-f', SEARXNG_CONTAINER_NAME], { timeoutMs: 10_000 }).catch(
      () => undefined,
    );

    const runRes = await this.execFn(
      'docker',
      [
        'run',
        '-d',
        '--name',
        SEARXNG_CONTAINER_NAME,
        '--restart',
        'unless-stopped',
        ...this.labelArgs('searxng'),
        '-p',
        `127.0.0.1:${this.searxngPort}:8080`,
        '-v',
        `${settingsPath}:/etc/searxng/settings.yml:ro`,
        this.searxngImage,
      ],
      { timeoutMs: 60_000 },
    );

    if (runRes.exitCode !== 0) {
      return {
        name: 'searxng',
        status: 'error',
        url,
        detail: `Failed to start ${SEARXNG_CONTAINER_NAME}: ${runRes.stderr.trim() || runRes.stdout.trim()}`,
      };
    }
    this.recordImage(this.searxngImage, imageExisted ? 'preexisting' : 'sanctum', {
      pulled: !imageExisted,
    });
    this.recordContainer(
      'searxng',
      SEARXNG_CONTAINER_NAME,
      this.searxngImage,
      runRes.stdout.trim().split(/\r?\n/)[0],
    );

    // Poll until SearXNG responds to JSON search
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (await this.isSearxngHealthy()) {
        return {
          name: 'searxng',
          status: 'running',
          url,
          detail: `Local SearXNG running on 127.0.0.1:${this.searxngPort}.`,
        };
      }
      await this.sleep(1_000);
    }

    return {
      name: 'searxng',
      status: 'error',
      url,
      detail: `Started ${SEARXNG_CONTAINER_NAME}, but JSON search health check did not pass within 25s.`,
    };
  }

  public async ensureFirecrawl(): Promise<CompanionStatus> {
    const url = this.getFirecrawlUrl();
    if (await this.isFirecrawlHealthy()) {
      return {
        name: 'firecrawl',
        status: 'running',
        url,
        detail: `Firecrawl Local running on 127.0.0.1:${this.firecrawlPort} (FIRECRAWL_CLOUD=off).`,
      };
    }

    const docker = await this.ensureDockerEngine();
    if (!docker.ok) {
      return {
        name: 'firecrawl',
        status: 'unavailable',
        url,
        detail: `${docker.detail} Built-in local reader remains available for web_read/web_crawl.`,
      };
    }

    const inspect = await this.execFn('docker', ['image', 'inspect', this.firecrawlImage], {
      timeoutMs: 10_000,
    });
    if (inspect.exitCode !== 0) {
      const dockerfileDir = path.join(this.repoRoot, 'container', 'firecrawl-local');
      if (!this.fileExists(path.join(dockerfileDir, 'Dockerfile'))) {
        return {
          name: 'firecrawl',
          status: 'unavailable',
          url,
          detail:
            'Firecrawl Local image not built (Dockerfile not found). Built-in local reader is active.',
        };
      }
      const buildRes = await this.execFn(
        'docker',
        ['build', ...this.labelArgs('firecrawl'), '-t', this.firecrawlImage, dockerfileDir],
        { timeoutMs: 600_000 },
      );
      if (buildRes.exitCode !== 0) {
        return {
          name: 'firecrawl',
          status: 'error',
          url,
          detail: `Firecrawl Local build failed (built-in local reader remains active): ${(buildRes.stderr || buildRes.stdout).trim().slice(0, 300)}`,
        };
      }
      this.recordImage(this.firecrawlImage, 'sanctum', { built: true });
    }

    const token = this.getFirecrawlToken();
    await this.execFn('docker', ['rm', '-f', FIRECRAWL_CONTAINER_NAME], { timeoutMs: 10_000 }).catch(
      () => undefined,
    );

    const runRes = await this.execFn(
      'docker',
      [
        'run',
        '-d',
        '--name',
        FIRECRAWL_CONTAINER_NAME,
        '--restart',
        'unless-stopped',
        ...this.labelArgs('firecrawl'),
        '-p',
        `127.0.0.1:${this.firecrawlPort}:3002`,
        '-e',
        'FIRECRAWL_CLOUD=off',
        '-e',
        `FIRECRAWL_LOCAL_TOKEN=${token}`,
        this.firecrawlImage,
      ],
      { timeoutMs: 60_000 },
    );

    if (runRes.exitCode !== 0) {
      return {
        name: 'firecrawl',
        status: 'error',
        url,
        detail: `Failed to start ${FIRECRAWL_CONTAINER_NAME}: ${runRes.stderr.trim() || runRes.stdout.trim()}`,
      };
    }
    this.recordContainer(
      'firecrawl',
      FIRECRAWL_CONTAINER_NAME,
      this.firecrawlImage,
      runRes.stdout.trim().split(/\r?\n/)[0],
    );

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await this.isFirecrawlHealthy()) {
        return {
          name: 'firecrawl',
          status: 'running',
          url,
          detail: `Firecrawl Local running on 127.0.0.1:${this.firecrawlPort} (FIRECRAWL_CLOUD=off).`,
        };
      }
      await this.sleep(1_000);
    }

    return {
      name: 'firecrawl',
      status: 'error',
      url,
      detail: `Started ${FIRECRAWL_CONTAINER_NAME}, but health check did not pass within 20s (built-in local reader remains active).`,
    };
  }

  public async ensureBotImage(): Promise<CompanionStatus> {
    const docker = await this.ensureDockerEngine();
    if (!docker.ok) {
      return {
        name: 'bot_image',
        status: 'unavailable',
        detail: docker.detail,
      };
    }

    const inspect = await this.execFn('docker', ['image', 'inspect', this.botImageName], {
      timeoutMs: 10_000,
    });
    if (inspect.exitCode === 0) {
      return {
        name: 'bot_image',
        status: 'running',
        detail: `Sandbox image ${this.botImageName} is ready.`,
      };
    }

    const imageDir = path.join(this.repoRoot, 'container', 'bot-image');
    if (!this.fileExists(path.join(imageDir, 'Dockerfile'))) {
      return {
        name: 'bot_image',
        status: 'error',
        detail: `Bot sandbox Dockerfile not found at ${imageDir}.`,
      };
    }

    const buildRes = await this.execFn(
      'docker',
      ['build', ...this.labelArgs('bot_image'), '-t', this.botImageName, imageDir],
      { timeoutMs: 600_000 },
    );
    if (buildRes.exitCode !== 0) {
      return {
        name: 'bot_image',
        status: 'error',
        detail: `Failed to build ${this.botImageName}: ${(buildRes.stderr || buildRes.stdout).trim().slice(0, 300)}`,
      };
    }
    this.recordImage(this.botImageName, 'sanctum', { built: true });

    return {
      name: 'bot_image',
      status: 'running',
      detail: `Built sandbox image ${this.botImageName}.`,
    };
  }

  public async getStatuses(): Promise<CompanionStatus[]> {
    const dockerCheck = await this.isDockerRunning();
    const dockerInstalled =
      dockerCheck.ok ||
      (this.platform === 'win32' && this.fileExists(this.dockerDesktopExePath));

    const dockerStatus: CompanionStatus = this.inFlightStarts.has('docker')
      ? { name: 'docker', status: 'starting', detail: 'Starting Docker Desktop...' }
      : dockerCheck.ok
        ? {
            name: 'docker',
            status: 'running',
            detail: `Docker Engine ${dockerCheck.version ?? ''} running.`.trim(),
          }
        : dockerInstalled
          ? {
              name: 'docker',
              status: 'stopped',
              detail: 'Docker Desktop is installed but stopped.',
            }
          : {
              name: 'docker',
              status: 'unavailable',
              detail: 'Docker Engine is not installed.',
            };

    const [searxHealthy, firecrawlHealthy, botImgInspect] =
      await Promise.all([
        this.isSearxngHealthy(),
        this.isFirecrawlHealthy(),
        dockerCheck.ok
          ? this.execFn('docker', ['image', 'inspect', this.botImageName], { timeoutMs: 5_000 }).catch(
              () => ({ stdout: '', stderr: '', exitCode: 1 }),
            )
          : Promise.resolve({ stdout: '', stderr: '', exitCode: 1 }),
      ]);

    const searxStatus: CompanionStatus = this.inFlightStarts.has('searxng')
      ? {
          name: 'searxng',
          status: 'starting',
          url: this.getSearxngUrl(),
          detail: 'Starting local SearXNG...',
        }
      : searxHealthy
        ? {
            name: 'searxng',
            status: 'running',
            url: this.getSearxngUrl(),
            detail: `Local SearXNG healthy on 127.0.0.1:${this.searxngPort}.`,
          }
        : {
            name: 'searxng',
            status: dockerInstalled ? 'stopped' : 'unavailable',
            url: this.getSearxngUrl(),
            detail: dockerInstalled
              ? 'Local SearXNG is stopped (auto-starts on web search or Start).'
              : 'Requires Docker to run local SearXNG.',
          };

    const firecrawlStatus: CompanionStatus = this.inFlightStarts.has('firecrawl')
      ? {
          name: 'firecrawl',
          status: 'starting',
          url: this.getFirecrawlUrl(),
          detail: 'Starting Firecrawl Local...',
        }
      : firecrawlHealthy
        ? {
            name: 'firecrawl',
            status: 'running',
            url: this.getFirecrawlUrl(),
            detail: `Firecrawl Local healthy on 127.0.0.1:${this.firecrawlPort}.`,
          }
        : {
            name: 'firecrawl',
            status: dockerInstalled ? 'stopped' : 'unavailable',
            url: this.getFirecrawlUrl(),
            detail: 'Stopped (built-in local reader is active for web_read/web_crawl).',
          };

    const botImageStatus: CompanionStatus = this.inFlightStarts.has('bot_image')
      ? {
          name: 'bot_image',
          status: 'starting',
          detail: `Building ${this.botImageName}...`,
        }
      : botImgInspect.exitCode === 0
        ? {
            name: 'bot_image',
            status: 'running',
            detail: `Sandbox image ${this.botImageName} is ready.`,
          }
        : {
            name: 'bot_image',
            status: dockerInstalled ? 'stopped' : 'unavailable',
            detail: dockerInstalled
              ? `Sandbox image ${this.botImageName} not built yet.`
              : 'Requires Docker to build bot sandbox image.',
          };

    return [dockerStatus, searxStatus, firecrawlStatus, botImageStatus];
  }

  public startCompanion(name: CompanionName): Promise<CompanionStatus> {
    const existing = this.inFlightStarts.get(name);
    if (existing) return existing;

    const task = (async (): Promise<CompanionStatus> => {
      switch (name) {
        case 'docker': {
          const res = await this.ensureDockerEngine();
          return {
            name: 'docker',
            status: res.ok ? 'running' : 'unavailable',
            detail: res.detail,
          };
        }
        case 'searxng':
          return this.ensureSearxng();
        case 'firecrawl':
          return this.ensureFirecrawl();
        case 'bot_image':
          return this.ensureBotImage();
      }
    })();

    this.inFlightStarts.set(name, task);
    void task.finally(() => {
      this.inFlightStarts.delete(name);
    });
    return task;
  }
}
