import {
  WslContainerRuntimeBase,
  type WslRuntimeOptions,
} from './wsl-runtime-base.js';

/**
 * Fallback per-bot container runtime using Docker on WSL2 (Docker Desktop / Docker Engine in WSL2).
 */
export class DockerWslRuntime extends WslContainerRuntimeBase {
  public override readonly engineName = 'docker' as const;

  constructor(options: WslRuntimeOptions = {}) {
    super(options, {
      containerProxyHost: 'host.docker.internal',
      useWslWrapper: false,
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
      wslArgs.push('--', 'docker', ...engineArgs);
      return { command: 'wsl.exe', args: wslArgs };
    }
    return { command: 'docker', args: engineArgs };
  }

  protected override getExtraRunArgs(): string[] {
    return ['--add-host=host.docker.internal:host-gateway'];
  }
}
