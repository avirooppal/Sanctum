import os from 'node:os';

export class LoopbackValidationError extends Error {
  public readonly code = 'non_loopback_provider_rejected' as const;
  public readonly attemptedUrl: string;

  constructor(attemptedUrl: string, reason: string) {
    super(`Non-loopback provider URL rejected (${reason}): ${attemptedUrl}`);
    this.name = 'LoopbackValidationError';
    this.attemptedUrl = attemptedUrl;
  }
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Strictly validate that a model provider base URL targets loopback only
 * (`127.0.0.1`, `localhost`, or `[::1]`) over `http:` or `https:` with no userinfo.
 * Throws `LoopbackValidationError` (`non_loopback_provider_rejected`) otherwise.
 */
export function assertLoopbackUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new LoopbackValidationError(rawUrl, 'empty URL');
  }

  // Reject backslashes that can confuse authority parsing across parsers
  if (trimmed.includes('\\')) {
    throw new LoopbackValidationError(rawUrl, 'backslash not permitted');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LoopbackValidationError(rawUrl, 'invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LoopbackValidationError(rawUrl, `disallowed scheme "${parsed.protocol}"`);
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new LoopbackValidationError(rawUrl, 'URL credentials/userinfo are not permitted');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new LoopbackValidationError(rawUrl, `host "${parsed.hostname}" is not loopback`);
  }

  // Reject non-canonical IP encodings (e.g., 0x7f000001, 2130706433, 127.1) by verifying
  // the raw authority segment starts with an explicitly allowed literal host.
  const afterScheme = trimmed.slice(parsed.protocol.length + 2);
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? '';
  if (authority.includes('@')) {
    throw new LoopbackValidationError(rawUrl, 'userinfo delimiter "@" not permitted');
  }

  const rawHost = authority.startsWith('[')
    ? authority.slice(0, authority.indexOf(']') + 1).toLowerCase()
    : (authority.split(':', 1)[0] ?? '').toLowerCase();

  if (!ALLOWED_LOOPBACK_HOSTS.has(rawHost)) {
    throw new LoopbackValidationError(rawUrl, `non-canonical host "${rawHost}" rejected`);
  }

  return parsed;
}

export function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up') ||
    msg.includes('network')
  );
}

/**
 * RAM-aware `num_ctx` sizing (ported from Sanctum's ContextEngine.cs).
 * Keeps 16 GB CPU-only machines from OOMing on 32k/128k KV caches.
 */
export function computeRamAwareNumCtx(
  modelContextLength: number,
  totalRamBytes: number = os.totalmem(),
): number {
  const GiB = 1024 ** 3;
  const ramGiB = totalRamBytes / GiB;

  let ramCap: number;
  if (ramGiB <= 16.5) {
    ramCap = 8192;
  } else if (ramGiB <= 32.5) {
    ramCap = 16384;
  } else {
    ramCap = 32768;
  }

  const boundedModelCtx = Number.isFinite(modelContextLength) && modelContextLength > 0
    ? Math.floor(modelContextLength)
    : 8192;

  return Math.max(2048, Math.min(boundedModelCtx, ramCap));
}

export function getHostRamUsageRatio(): number {
  const total = os.totalmem();
  if (total <= 0) return 0;
  const free = os.freemem();
  return Math.max(0, Math.min(1, 1 - free / total));
}
