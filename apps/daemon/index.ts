import { PROTOCOL_VERSION } from '@sanctum/contracts';
import { HARNESS_MODULE } from '@sanctum/core/harness';

export const DAEMON_INFO = {
  protocolVersion: PROTOCOL_VERSION,
  harness: HARNESS_MODULE,
} as const;

export {
  DaemonServer,
  type DaemonServerOptions,
  type DaemonServerAddress,
  type RequestChannel,
} from './server.js';

export {
  SanctumMcpServer,
  DEFAULT_MCP_DISCOVERY_PORTS,
  type SanctumMcpServerOptions,
} from './mcp-server.js';
