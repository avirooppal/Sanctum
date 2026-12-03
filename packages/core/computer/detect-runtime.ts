import { defaultExec, type ExecFn } from './wsl-runtime-base.js';

export type DetectedRuntimeEngine = 'podman' | 'docker' | 'none';

export interface ContainerRuntimeDetection {
  preferred: DetectedRuntimeEngine;
  wslAvailable: boolean;
  podmanAvailable: boolean;
  dockerAvailable: boolean;
  podmanViaWsl: boolean;
  dockerViaWsl: boolean;
  podmanVersion?: string;
  dockerVersion?: string;
  details: string;
}

export interface DetectRuntimeOptions {
  exec?: ExecFn;
  platform?: NodeJS.Platform;
  wslDistro?: string;
}

function buildWslPrefix(wslDistro?: string): string[] {
  return wslDistro ? ['-d', wslDistro, '--'] : ['--'];
}

/**
 * Probes WSL2 + Podman (preferred) -> Docker (fallback) availability.
 * Never throws; returns a structured diagnostic result suitable for onboarding & verification scripts.
 */
export async function detectContainerRuntime(
  options: DetectRuntimeOptions = {},
): Promise<ContainerRuntimeDetection> {
  const execFn = options.exec ?? defaultExec;
  const platform = options.platform ?? process.platform;
  const wslPrefix = buildWslPrefix(options.wslDistro);

  let wslAvailable = platform !== 'win32';
  if (platform === 'win32') {
    const wslStatus = await execFn('wsl.exe', ['--status'], { timeoutMs: 8_000 }).catch(() => ({
      stdout: '',
      stderr: 'wsl.exe not found',
      exitCode: 1,
    }));
    wslAvailable = wslStatus.exitCode === 0;
  }

  // 1. Probe Podman (preferred)
  let podmanAvailable = false;
  let podmanViaWsl = false;
  let podmanVersion: string | undefined;

  if (platform === 'win32' && wslAvailable) {
    const res = await execFn('wsl.exe', [...wslPrefix, 'podman', '--version'], {
      timeoutMs: 8_000,
    }).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
    if (res.exitCode === 0 && res.stdout.trim()) {
      podmanAvailable = true;
      podmanViaWsl = true;
      podmanVersion = res.stdout.trim().split('\n')[0];
    }
  }

  if (!podmanAvailable) {
    const res = await execFn('podman', ['--version'], { timeoutMs: 8_000 }).catch(() => ({
      stdout: '',
      stderr: '',
      exitCode: 1,
    }));
    if (res.exitCode === 0 && res.stdout.trim()) {
      podmanAvailable = true;
      podmanViaWsl = false;
      podmanVersion = res.stdout.trim().split('\n')[0];
    }
  }

  // 2. Probe Docker (fallback)
  let dockerAvailable = false;
  let dockerViaWsl = false;
  let dockerVersion: string | undefined;

  const directDocker = await execFn('docker', ['--version'], { timeoutMs: 8_000 }).catch(() => ({
    stdout: '',
    stderr: '',
    exitCode: 1,
  }));
  if (directDocker.exitCode === 0 && directDocker.stdout.trim()) {
    dockerAvailable = true;
    dockerViaWsl = false;
    dockerVersion = directDocker.stdout.trim().split('\n')[0];
  } else if (platform === 'win32' && wslAvailable) {
    const wslDocker = await execFn('wsl.exe', [...wslPrefix, 'docker', '--version'], {
      timeoutMs: 8_000,
    }).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
    if (wslDocker.exitCode === 0 && wslDocker.stdout.trim()) {
      dockerAvailable = true;
      dockerViaWsl = true;
      dockerVersion = wslDocker.stdout.trim().split('\n')[0];
    }
  }

  const preferred: DetectedRuntimeEngine = podmanAvailable
    ? 'podman'
    : dockerAvailable
      ? 'docker'
      : 'none';

  const details =
    preferred === 'podman'
      ? `Using rootless Podman (${podmanVersion ?? 'detected'}${podmanViaWsl ? ' via WSL2' : ''}).`
      : preferred === 'docker'
        ? `Using Docker fallback (${dockerVersion ?? 'detected'}${dockerViaWsl ? ' via WSL2' : ''}).`
        : wslAvailable
          ? 'WSL2 detected, but neither Podman nor Docker is installed.'
          : 'WSL2 is not available; install WSL2 with Podman (preferred) or Docker.';

  return {
    preferred,
    wslAvailable,
    podmanAvailable,
    dockerAvailable,
    podmanViaWsl,
    dockerViaWsl,
    podmanVersion,
    dockerVersion,
    details,
  };
}
