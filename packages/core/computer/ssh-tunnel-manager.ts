import { spawn, type ChildProcess } from 'node:child_process';
import type { SshTunnelConfig, SshTunnelStatus } from '@sanctum/contracts';

export type SshSpawnFn = (
  command: string,
  args: readonly string[],
  options: { shell: false; windowsHide: true; stdio: ['ignore', 'pipe', 'pipe'] },
) => ChildProcess;

export interface SshTunnelManagerOptions {
  readonly sshBinary?: string;
  readonly spawnFn?: SshSpawnFn;
  readonly fetchFn?: typeof fetch;
  readonly probeTimeoutMs?: number;
}

const VALID_HOST_RE = /^[A-Za-z0-9._:-]+$/;
const VALID_USER_RE = /^[A-Za-z0-9._-]+$/;

export function validateSshTunnelInput(input: {
  sshHost: string;
  sshPort: number;
  sshUser: string;
  identityFile?: string | null;
  remotePort: number;
  localPort: number;
}): void {
  const host = input.sshHost.trim();
  const user = input.sshUser.trim();
  if (!host || host.startsWith('-') || !VALID_HOST_RE.test(host)) {
    throw new Error('Invalid SSH host.');
  }
  if (!user || user.startsWith('-') || !VALID_USER_RE.test(user)) {
    throw new Error('Invalid SSH username.');
  }
  if (!Number.isInteger(input.sshPort) || input.sshPort < 1 || input.sshPort > 65535) {
    throw new Error('SSH port must be between 1 and 65535.');
  }
  if (!Number.isInteger(input.remotePort) || input.remotePort < 1 || input.remotePort > 65535) {
    throw new Error('Remote port must be between 1 and 65535.');
  }
  if (!Number.isInteger(input.localPort) || input.localPort < 1024 || input.localPort > 65535) {
    throw new Error('Local forwarded port must be between 1024 and 65535.');
  }
  if (input.identityFile !== undefined && input.identityFile !== null && input.identityFile.length > 0) {
    if (/[\0\r\n]/.test(input.identityFile) || input.identityFile.trim().startsWith('-')) {
      throw new Error('Invalid SSH identity file path.');
    }
  }
}

export function buildSshForwardArgs(config: SshTunnelConfig): string[] {
  validateSshTunnelInput(config);
  const args: string[] = [
    '-N',
    '-L',
    `127.0.0.1:${config.localPort}:127.0.0.1:${config.remotePort}`,
    '-p',
    String(config.sshPort),
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'BatchMode=yes',
  ];
  if (config.identityFile && config.identityFile.trim().length > 0) {
    args.push('-i', config.identityFile.trim());
  }
  args.push(`${config.sshUser.trim()}@${config.sshHost.trim()}`);
  return args;
}

export function formatSshCliCommand(config: SshTunnelConfig): string {
  const args = buildSshForwardArgs(config).map((a) =>
    /\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a,
  );
  return `ssh ${args.join(' ')}`;
}

interface ActiveTunnelEntry {
  readonly config: SshTunnelConfig;
  readonly child: ChildProcess;
  status: SshTunnelStatus;
}

/**
 * Manages SSH-only remote server port forwarding (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`).
 * Zero cloud relay or third-party tunnel binaries are ever used.
 */
export class SshTunnelManager {
  private readonly sshBinary: string;
  private readonly spawnFn: SshSpawnFn;
  private readonly fetchFn: typeof fetch;
  private readonly probeTimeoutMs: number;
  private readonly active = new Map<string, ActiveTunnelEntry>();
  private readonly lastStatus = new Map<string, SshTunnelStatus>();

  constructor(options: SshTunnelManagerOptions = {}) {
    this.sshBinary = options.sshBinary ?? (process.platform === 'win32' ? 'ssh.exe' : 'ssh');
    this.spawnFn =
      options.spawnFn ??
      ((cmd, args, opts) => spawn(cmd, [...args], opts));
    this.fetchFn = options.fetchFn ?? fetch;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 1000;
  }

  public getStatus(config: SshTunnelConfig): SshTunnelStatus {
    const existing = this.active.get(config.id) ?? this.lastStatus.get(config.id);
    if (existing) {
      return 'status' in existing ? existing.status : existing;
    }
    return {
      id: config.id,
      state: 'disconnected',
      pid: null,
      localUrl: `http://127.0.0.1:${config.localPort}`,
      remoteHealthy: false,
      error: null,
      updatedAt: new Date().toISOString(),
    };
  }

  public listStatuses(configs: readonly SshTunnelConfig[]): SshTunnelStatus[] {
    return configs.map((c) => this.getStatus(c));
  }

  public async probeRemoteHealth(localPort: number): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs);
    try {
      const res = await this.fetchFn(`http://127.0.0.1:${localPort}/v1/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public async connect(config: SshTunnelConfig): Promise<SshTunnelStatus> {
    const current = this.active.get(config.id);
    if (current && current.status.state === 'connected') {
      const remoteHealthy = await this.probeRemoteHealth(config.localPort);
      current.status = {
        ...current.status,
        remoteHealthy,
        updatedAt: new Date().toISOString(),
      };
      this.lastStatus.set(config.id, current.status);
      return current.status;
    }

    const args = buildSshForwardArgs(config);
    const localUrl = `http://127.0.0.1:${config.localPort}`;
    const child = this.spawnFn(this.sshBinary, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const entry: ActiveTunnelEntry = {
      config,
      child,
      status: {
        id: config.id,
        state: 'connecting',
        pid: child.pid ?? null,
        localUrl,
        remoteHealthy: false,
        error: null,
        updatedAt: new Date().toISOString(),
      },
    };
    this.active.set(config.id, entry);
    this.lastStatus.set(config.id, entry.status);

    let stderrText = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrText = `${stderrText}${String(chunk)}`.slice(-500);
    });

    child.once('error', (err) => {
      const failed: SshTunnelStatus = {
        id: config.id,
        state: 'error',
        pid: null,
        localUrl,
        remoteHealthy: false,
        error: err.message,
        updatedAt: new Date().toISOString(),
      };
      this.active.delete(config.id);
      this.lastStatus.set(config.id, failed);
    });

    child.once('exit', (code) => {
      const activeEntry = this.active.get(config.id);
      if (activeEntry && activeEntry.child === child) {
        this.active.delete(config.id);
        const exited: SshTunnelStatus = {
          id: config.id,
          state: code === 0 || code === null ? 'disconnected' : 'error',
          pid: null,
          localUrl,
          remoteHealthy: false,
          error:
            code !== 0 && code !== null
              ? stderrText.trim() || `ssh exited with code ${code}`
              : null,
          updatedAt: new Date().toISOString(),
        };
        this.lastStatus.set(config.id, exited);
      }
    });

    // Brief settle window so immediate SSH auth/port errors surface cleanly
    await new Promise((r) => setTimeout(r, 150));
    const afterEntry = this.active.get(config.id);
    if (!afterEntry || afterEntry.child !== child) {
      return this.lastStatus.get(config.id) ?? entry.status;
    }

    const remoteHealthy = await this.probeRemoteHealth(config.localPort);
    afterEntry.status = {
      id: config.id,
      state: 'connected',
      pid: child.pid ?? null,
      localUrl,
      remoteHealthy,
      error: null,
      updatedAt: new Date().toISOString(),
    };
    this.lastStatus.set(config.id, afterEntry.status);
    return afterEntry.status;
  }

  public disconnect(id: string): SshTunnelStatus {
    const entry = this.active.get(id);
    const localUrl = entry?.status.localUrl ?? this.lastStatus.get(id)?.localUrl ?? 'http://127.0.0.1:18799';
    if (entry) {
      this.active.delete(id);
      try {
        entry.child.kill();
      } catch {
        // Ignore already-exited process
      }
    }
    const status: SshTunnelStatus = {
      id,
      state: 'disconnected',
      pid: null,
      localUrl,
      remoteHealthy: false,
      error: null,
      updatedAt: new Date().toISOString(),
    };
    this.lastStatus.set(id, status);
    return status;
  }

  public disconnectAll(): void {
    for (const id of [...this.active.keys()]) {
      this.disconnect(id);
    }
  }
}
