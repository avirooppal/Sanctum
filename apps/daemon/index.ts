import { PROTOCOL_VERSION } from '@sanctum/contracts';
import { HARNESS_MODULE } from '@sanctum/core/harness';

// Daemon entrypoint scaffold (Named Pipe + 127.0.0.1 HTTP/SSE implemented in T-02).
export const DAEMON_INFO = {
  protocolVersion: PROTOCOL_VERSION,
  harness: HARNESS_MODULE,
} as const;
