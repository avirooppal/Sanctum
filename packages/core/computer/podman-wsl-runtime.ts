import {
  WslContainerRuntimeBase,
  type WslRuntimeOptions,
} from './wsl-runtime-base.js';

/**
 * Preferred per-bot container runtime using rootless Podman inside WSL2.
 * Uses `--userns=keep-id` so the persistent `/home/bot` volume stays owned by UID 1000 (`bot`).
 */
export class PodmanWslRuntime extends WslContainerRuntimeBase {
  public override readonly engineName = 'podman' as const;

  constructor(options: WslRuntimeOptions = {}) {
    super(options, {
      containerProxyHost: 'host.containers.internal',
      useWslWrapper: process.platform === 'win32',
    });
  }

  protected override buildEngineCommand(engineArgs: string[]): {
    command: string;
    args: string[];
  } {
    if (this.useWslWrapper) {
      const wslArgs: string[] = [];
      if (this.wslDistro) {
        wslArgs.push('-d', this.wslDistro);
      }
      wslArgs.push('--', 'podman', ...engineArgs);
      return { command: 'wsl.exe', args: wslArgs };
    }
    return { command: 'podman', args: engineArgs };
  }

  protected override getExtraRunArgs(): string[] {
    return ['--userns=keep-id'];
  }
}
