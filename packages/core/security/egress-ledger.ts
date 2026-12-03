import fs from 'node:fs';
import path from 'node:path';

export type EgressAction = 'http' | 'https_connect' | 'redirect';

export interface EgressLedgerEntry {
  ts: string;
  botId: string;
  domain: string;
  action: EgressAction;
  allowed: boolean;
  reason?: string;
}

export interface EgressLedgerOptions {
  now?: () => number;
}

/**
 * Extracts ONLY a safe, lowercase hostname/domain for ledger logging.
 * Never retains schemes, userinfo/credentials, paths, query strings, or fragments.
 */
export function sanitizeDomainForLedger(rawHostOrUrl: string): string {
  const trimmed = String(rawHostOrUrl || '').trim();
  if (!trimmed) return 'unknown';

  // Try full URL parse first
  if (trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
      if (host) return host;
      return parsed.protocol.replace(/:$/, '') || 'unknown';
    } catch {
      // Fall through to manual stripping
    }
  }

  // Handle non-http schemes like javascript:..., data:..., file:...
  const schemeOnly = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
  if (schemeOnly && schemeOnly[1] && !trimmed.startsWith('[')) {
    // Check if it looks like host:port (e.g. example.com:443) vs scheme:payload
    const afterColon = trimmed.slice(schemeOnly[0].length);
    if (!/^\d+(?:\/|$)/.test(afterColon)) {
      return schemeOnly[1].toLowerCase();
    }
  }

  // Strip userinfo@, path/, query?, fragment#
  let candidate = trimmed;
  const atIdx = candidate.lastIndexOf('@');
  if (atIdx !== -1) {
    candidate = candidate.slice(atIdx + 1);
  }
  candidate = candidate.split(/[/?#\s]/, 1)[0] ?? '';

  // Handle bracketed IPv6 [::1]:8080
  if (candidate.startsWith('[')) {
    const closeBracket = candidate.indexOf(']');
    if (closeBracket !== -1) {
      return candidate.slice(1, closeBracket).toLowerCase() || 'unknown';
    }
  }

  // Strip :port for IPv4 or hostname (not bare IPv6 which has multiple colons)
  const firstColon = candidate.indexOf(':');
  const lastColon = candidate.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    candidate = candidate.slice(0, firstColon);
  }

  return candidate.toLowerCase().replace(/\.$/, '') || 'unknown';
}

/**
 * Strips query strings, credentials, and auth tokens from any reason string
 * so the append-only ledger can never leak secrets.
 */
export function sanitizeReasonForLedger(reason?: string): string | undefined {
  if (!reason) return undefined;
  const cleaned = reason
    .replace(/(?:Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, '[REDACTED_AUTH]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/\?[^\s"'<>]+/g, '?[REDACTED_QUERY]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return cleaned || undefined;
}

/**
 * Append-only redacted egress ledger (`egress_ledger.jsonl`).
 * Records `{ ts, botId, domain, action, allowed, reason? }` with zero query strings,
 * paths, credentials, or auth headers.
 */
export class EgressLedger {
  private readonly filePath: string;
  private readonly now: () => number;

  constructor(filePath: string, options: EgressLedgerOptions = {}) {
    this.filePath = filePath;
    this.now = options.now ?? (() => Date.now());
  }

  public get path(): string {
    return this.filePath;
  }

  public record(
    input: Omit<EgressLedgerEntry, 'ts'> & { ts?: string },
  ): EgressLedgerEntry {
    const entry: EgressLedgerEntry = {
      ts: input.ts ?? new Date(this.now()).toISOString(),
      botId: String(input.botId || 'unknown').replace(/[\r\n\t]/g, '').slice(0, 128),
      domain: sanitizeDomainForLedger(input.domain),
      action: input.action,
      allowed: Boolean(input.allowed),
    };

    const safeReason = sanitizeReasonForLedger(input.reason);
    if (safeReason) {
      entry.reason = safeReason;
    }

    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  public readAll(): EgressLedgerEntry[] {
    if (!fs.existsSync(this.filePath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const entries: EgressLedgerEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      entries.push(JSON.parse(trimmed) as EgressLedgerEntry);
    }
    return entries;
  }
}
