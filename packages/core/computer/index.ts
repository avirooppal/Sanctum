export {
  MockContainerRuntime,
  type MockContainerRuntimeOptions,
  type MockExecHandler,
  type MockPageFixture,
} from './mock-container-runtime.js';

export {
  allocateLoopbackPort,
  buildContainerProxyUrl,
  DEFAULT_BOT_IMAGE,
  DEFAULT_CPU_LIMIT,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MEMORY_LIMIT,
  DEFAULT_PIDS_LIMIT,
  defaultBridgeRequest,
  defaultExecBridgeRequest,
  defaultExec,
  sanitizeBotContainerId,
  WslContainerRuntimeBase,
  type BridgeRequestFn,
  type ExecBridgeRequestFn,
  type ExecFn,
  type ExecResult,
  type PortAllocatorFn,
  type WslRuntimeOptions,
} from './wsl-runtime-base.js';

export { PodmanWslRuntime } from './podman-wsl-runtime.js';
export { DockerWslRuntime } from './docker-wsl-runtime.js';

export {
  detectContainerRuntime,
  type ContainerRuntimeDetection,
  type DetectedRuntimeEngine,
  type DetectRuntimeOptions,
} from './detect-runtime.js';

export {
  CompanionManager,
  DEFAULT_DOCKER_DESKTOP_EXE,
  DEFAULT_FIRECRAWL_IMAGE,
  DEFAULT_SEARXNG_IMAGE,
  FIRECRAWL_CONTAINER_NAME,
  SEARXNG_CONTAINER_NAME,
  type CompanionManagerOptions,
} from './companion-manager.js';

export {
  SshTunnelManager,
  validateSshTunnelInput,
  buildSshForwardArgs,
  formatSshCliCommand,
  type SshSpawnFn,
  type SshTunnelManagerOptions,
} from './ssh-tunnel-manager.js';

export {
  LocalBrowserRuntime,
  type LocalBrowserRuntimeOptions,
} from './local-browser-runtime.js';

export {
  LocalDesktopDriver,
  type LocalDesktopCaptureResult,
} from './windows-desktop-driver.js';
