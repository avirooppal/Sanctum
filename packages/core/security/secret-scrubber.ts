export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]' as const;

export interface SecretScrubberOptions {
  /** Dynamic secret provider (e.g. `() => vault.getActiveSecretValues()`). */
  readonly getSecrets?: () => readonly string[];
  /** Initial static secrets to scrub. */
  readonly secrets?: readonly string[];
  /** Replacement token (defaults to `[REDACTED_SECRET]`). */
  readonly placeholder?: string;
}

function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function lowercasePercentHex(encoded: string): string {
  return encoded.replace(/%[0-9A-F]{2}/g, (match) => match.toLowerCase());
}

function uppercasePercentHex(encoded: string): string {
  return encoded.replace(/%[0-9a-f]{2}/g, (match) => match.toUpperCase());
}

/**
 * Generates all leak variants for a secret value:
 * - Raw
 * - URL-encoded (`encodeURIComponent`, RFC 3986, uppercase & lowercase `%XX`, form `+` spaces)
 * - Base64 (standard & URL-safe, with & without `=` padding)
 * - JSON-escaped
 */
export function buildSecretVariants(secret: string): string[] {
  if (!secret || secret.length === 0) return [];

  const variants = new Set<string>();
  const add = (candidate: string) => {
    if (candidate.length > 0) {
      variants.add(candidate);
    }
  };

  // 1. Raw
  add(secret);

  // 2. URL-encoded variants
  const uriComp = encodeURIComponent(secret);
  add(uriComp);
  add(uppercasePercentHex(uriComp));
  add(lowercasePercentHex(uriComp));

  const rfc3986 = rfc3986Encode(secret);
  add(rfc3986);
  add(uppercasePercentHex(rfc3986));
  add(lowercasePercentHex(rfc3986));

  if (uriComp.includes('%20')) {
    const formEncoded = uriComp.replace(/%20/g, '+');
    add(formEncoded);
    add(lowercasePercentHex(formEncoded));
  }
  if (rfc3986.includes('%20')) {
    const formRfc = rfc3986.replace(/%20/g, '+');
    add(formRfc);
    add(lowercasePercentHex(formRfc));
  }

  // 3. Base64 variants (standard + URL-safe, padded + unpadded)
  const rawBuf = Buffer.from(secret, 'utf8');
  const b64Std = rawBuf.toString('base64');
  const b64StdNoPad = b64Std.replace(/=+$/, '');
  const b64Url = rawBuf.toString('base64url');
  const padLen = (4 - (b64Url.length % 4)) % 4;
  const b64UrlPadded = padLen > 0 ? `${b64Url}${'='.repeat(padLen)}` : b64Url;

  add(b64Std);
  add(b64StdNoPad);
  add(b64Url);
  add(b64UrlPadded);

  // 4. JSON-escaped form
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  add(jsonEscaped);

  return [...variants].sort((a, b) => b.length - a.length);
}

/**
 * Scrubs active secret values in raw, URL-encoded, Base64, and JSON-escaped forms
 * from DOM dumps, tool outputs, prompts, chat messages, and audit logs (`05-security-privacy.md` §3).
 */
export class SecretScrubber {
  private readonly getSecrets?: () => readonly string[];
  private readonly manualSecrets = new Set<string>();
  private readonly placeholder: string;

  constructor(options: SecretScrubberOptions = {}) {
    this.getSecrets = options.getSecrets;
    this.placeholder = options.placeholder ?? REDACTED_SECRET_PLACEHOLDER;
    for (const secret of options.secrets ?? []) {
      if (secret.length > 0) {
        this.manualSecrets.add(secret);
      }
    }
  }

  public registerSecret(value: string): void {
    if (value && value.length > 0) {
      this.manualSecrets.add(value);
    }
  }

  public unregisterSecret(value: string): void {
    this.manualSecrets.delete(value);
  }

  public setSecrets(values: readonly string[]): void {
    this.manualSecrets.clear();
    for (const value of values) {
      if (value && value.length > 0) {
        this.manualSecrets.add(value);
      }
    }
  }

  public clear(): void {
    this.manualSecrets.clear();
  }

  private collectAllPatterns(): string[] {
    const secrets = new Set<string>(this.manualSecrets);
    if (this.getSecrets) {
      for (const s of this.getSecrets()) {
        if (s && s.length > 0) {
          secrets.add(s);
        }
      }
    }
    if (secrets.size === 0) return [];

    const patterns = new Set<string>();
    for (const secret of secrets) {
      for (const variant of buildSecretVariants(secret)) {
        patterns.add(variant);
      }
    }
    return [...patterns].sort((a, b) => b.length - a.length);
  }

  public scrubText(text: string): string {
    if (!text || text.length === 0) return text;
    const patterns = this.collectAllPatterns();
    if (patterns.length === 0) return text;

    let result = text;
    for (const pattern of patterns) {
      if (result.includes(pattern)) {
        result = result.split(pattern).join(this.placeholder);
      }
    }
    return result;
  }

  public containsAnySecret(text: string): boolean {
    if (!text || text.length === 0) return false;
    const patterns = this.collectAllPatterns();
    for (const pattern of patterns) {
      if (text.includes(pattern)) return true;
    }
    return false;
  }

  public scrubObject<T>(value: T): T {
    const patterns = this.collectAllPatterns();
    if (patterns.length === 0) return value;
    const seen = new WeakMap<object, unknown>();
    return this.scrubRecursive(value, patterns, seen) as T;
  }

  private scrubWithPatterns(text: string, patterns: readonly string[]): string {
    let result = text;
    for (const pattern of patterns) {
      if (result.includes(pattern)) {
        result = result.split(pattern).join(this.placeholder);
      }
    }
    return result;
  }

  private scrubRecursive(
    value: unknown,
    patterns: readonly string[],
    seen: WeakMap<object, unknown>,
  ): unknown {
    if (typeof value === 'string') {
      return this.scrubWithPatterns(value, patterns);
    }
    if (value === null || value === undefined || typeof value !== 'object') {
      return value;
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof Date) {
      return value;
    }
    if (seen.has(value)) {
      return seen.get(value);
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      seen.set(value, out);
      for (const item of value) {
        out.push(this.scrubRecursive(item, patterns, seen));
      }
      return out;
    }
    if (value instanceof Error) {
      const copy = new Error(this.scrubWithPatterns(value.message, patterns));
      copy.name = value.name;
      return copy;
    }

    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleanKey = this.scrubWithPatterns(k, patterns);
      out[cleanKey] = this.scrubRecursive(v, patterns, seen);
    }
    return out;
  }

  /**
   * Returns a string redactor function compatible with `AuditLog` (`redactor` option).
   */
  public createRedactor(): (text: string) => string {
    return (text: string) => this.scrubText(text);
  }
}
