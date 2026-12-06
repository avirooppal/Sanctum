/**
 * Trusted, non-retryable infrastructure failure raised by tools when a local companion
 * (container engine, SearXNG, Firecrawl Local, bot image) is unavailable.
 * The harness never wraps these in `<untrusted_*>` delimiters and ends the run promptly
 * instead of letting the model retry until the run timeout (T-20).
 */
export class ToolInfrastructureError extends Error {
  public readonly retryable = false;
  public readonly component: string;

  constructor(component: string, message: string) {
    super(message);
    this.name = 'ToolInfrastructureError';
    this.component = component;
  }
}

const INFRA_PATTERNS: readonly RegExp[] = [
  /failed to connect to the docker API/i,
  /docker(Desktop)?LinuxEngine/i,
  /Cannot connect to the Docker daemon/i,
  /is the docker daemon running/i,
  /container runtime is unavailable/i,
  /Failed to start (?:docker|podman) container/i,
  /Container Playwright bridge .* did not become ready/i,
  /Unable to find image .* locally/i,
  /pull access denied/i,
  /\bECONNREFUSED\b.*127\.0\.0\.1/i,
  /Local SearXNG not running/i,
  /Docker Desktop .* not running/i,
];

/** Classifies raw engine/companion error text that should be treated as infrastructure failure. */
export function looksLikeInfrastructureError(message: string): boolean {
  return INFRA_PATTERNS.some((re) => re.test(message));
}

export function isToolInfrastructureError(err: unknown): err is ToolInfrastructureError {
  if (
    err instanceof ToolInfrastructureError ||
    (err instanceof Error && err.name === 'ToolInfrastructureError')
  ) {
    return true;
  }
  if (err instanceof Error && err.cause instanceof Error) {
    const causeMsg = err.cause.message || '';
    const causeCode = (err.cause as { code?: unknown }).code;
    if (causeCode === 'ECONNREFUSED' || looksLikeInfrastructureError(causeMsg)) {
      return true;
    }
  }
  return false;
}
