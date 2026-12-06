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
