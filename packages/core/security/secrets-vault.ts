import { execFile } from 'node:child_process';
import type Database from 'better-sqlite3';
import type { ErrorCode, SecretKind, SecretMetadata } from '@sanctum/contracts';
import { generateId } from '../storage/index.js';
import { type IDpapiCipher, TestDpapiCipher, WindowsDpapiCipher } from './dpapi.js';

export class SecretVaultError extends Error {
  public readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'SecretVaultError';
    this.code = code;
  }
}

export interface BotSecretHandle {
  readonly secretId: string;
  readonly label: string;
  readonly kind: SecretKind;
  readonly originDomain: string;
  readonly username: string | null;
}

export interface CreateSecretInput {
  readonly label: string;
  readonly kind: SecretKind;
  readonly originDomain: string;
  readonly username?: string | null;
  /** Plaintext secret value (or `op://vault/item/field` reference when `kind === 'onepassword_ref'`). */
  readonly value: string;
}

export interface ResolvedSecret {
  readonly value: string;
  readonly metadata: SecretMetadata;
}

/**
 * Optional 1Password integration adapter (`05-security-privacy.md` §3).
 * Reads via user-approved local `op` CLI on demand and NEVER caches plaintext to disk.
 */
export interface IOnePasswordAdapter {
  readReference(reference: string): Promise<string>;
}

export interface OpCliOnePasswordAdapterOptions {
  readonly enabled: boolean;
  /** Must return true before invoking local `op` CLI. */
  readonly confirmApproval?: (reference: string) => boolean | Promise<boolean>;
  readonly opBinary?: string;
  readonly timeoutMs?: number;
}

const OP_REFERENCE_PATTERN = /^op:\/\/[A-Za-z0-9._\- ]+\/[A-Za-z0-9._\- ]+(?:\/[A-Za-z0-9._\- ]+)+$/;

export class OpCliOnePasswordAdapter implements IOnePasswordAdapter {
  private readonly enabled: boolean;
  private readonly confirmApproval?: (reference: string) => boolean | Promise<boolean>;
  private readonly opBinary: string;
  private readonly timeoutMs: number;

  constructor(options: OpCliOnePasswordAdapterOptions) {
    this.enabled = options.enabled;
    this.confirmApproval = options.confirmApproval;
    this.opBinary = options.opBinary ?? 'op';
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  public async readReference(reference: string): Promise<string> {
    if (!this.enabled) {
      throw new SecretVaultError('forbidden', '1Password integration is disabled.');
    }
    const trimmed = reference.trim();
    if (!OP_REFERENCE_PATTERN.test(trimmed)) {
      throw new SecretVaultError(
        'validation_error',
        'Invalid 1Password reference format (expected op://vault/item/field).',
      );
    }

    if (!this.confirmApproval) {
      throw new SecretVaultError(
        'forbidden',
        '1Password CLI execution requires an explicit user approval callback.',
      );
    }
    const approved = await this.confirmApproval(trimmed);
    if (!approved) {
      throw new SecretVaultError('forbidden', '1Password CLI execution was not approved by user.');
    }

    return new Promise<string>((resolve, reject) => {
      execFile(
        this.opBinary,
        ['read', trimmed],
        {
          windowsHide: true,
          timeout: this.timeoutMs,
          maxBuffer: 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(
              new SecretVaultError(
                'internal_error',
                `1Password CLI read failed: ${String(stderr || error.message).trim()}`,
              ),
            );
            return;
          }
          const value = String(stdout).replace(/\r?\n$/, '');
          if (!value) {
            reject(new SecretVaultError('not_found', '1Password CLI returned an empty value.'));
            return;
          }
          resolve(value);
        },
      );
    });
  }
}

const APP_IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

/**
 * Normalizes a pinned origin or app identifier for `secrets.origin_domain`:
 * - Web origin (`http://` or `https://`): exact normalized `scheme://host[:port]` (rejects credentials, non-http(s), opaque origins).
 * - App identifier (no `://`): lowercased identifier such as `github`, `linear`, `gmail`, `mcp:server`.
 */
export function normalizePinnedOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  if (!trimmed) {
    throw new SecretVaultError('validation_error', 'originDomain cannot be empty.');
  }

  if (trimmed.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new SecretVaultError('validation_error', `Invalid origin URL: "${rawOrigin}".`);
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new SecretVaultError(
        'validation_error',
        `Unsupported origin scheme "${parsed.protocol}". Only http: and https: are allowed.`,
      );
    }

    if (parsed.username || parsed.password) {
      throw new SecretVaultError(
        'validation_error',
        'Pinned origin must not contain embedded URL credentials.',
      );
    }

    if (!parsed.origin || parsed.origin === 'null') {
      throw new SecretVaultError('validation_error', `Opaque origin is not allowed: "${rawOrigin}".`);
    }

    return parsed.origin.toLowerCase();
  }

  const lower = trimmed.toLowerCase();
  if (!APP_IDENTIFIER_PATTERN.test(lower)) {
    throw new SecretVaultError(
      'validation_error',
      `Invalid app identifier "${rawOrigin}". Use an exact origin URL (https://...) or app id (github, linear, gmail).`,
    );
  }
  return lower;
}

/**
 * Extracts exact origin from a full browser URL or app identifier.
 * Returns `null` if the URL is invalid or uses a non-http(s) scheme (e.g. `about:blank`, `data:`, `javascript:`).
 */
export function extractExactOrigin(urlOrOrigin: string): string | null {
  const trimmed = urlOrOrigin.trim();
  if (!trimmed) return null;

  if (trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return null;
      }
      if (!parsed.origin || parsed.origin === 'null') {
        return null;
      }
      return parsed.origin.toLowerCase();
    } catch {
      return null;
    }
  }

  // Reject schemes like `about:blank`, `javascript:alert(1)`, `data:...` when treated as browser URLs
  if (/^(about|javascript|data|blob|file|chrome|edge):/i.test(trimmed)) {
    return null;
  }

  const lower = trimmed.toLowerCase();
  return APP_IDENTIFIER_PATTERN.test(lower) ? lower : null;
}

/**
 * Strict exact origin comparison (scheme + host + port).
 * Rejects subdomain spoofing, scheme downgrades (http vs https), wrong host, and wrong port.
 */
export function originsMatchExact(pinnedOrigin: string, actualUrlOrOrigin: string): boolean {
  let normalizedPinned: string;
  try {
    normalizedPinned = normalizePinnedOrigin(pinnedOrigin);
  } catch {
    return false;
  }
  const actual = extractExactOrigin(actualUrlOrOrigin);
  if (!actual) return false;
  return normalizedPinned === actual;
}

interface SecretRow {
  id: string;
  label: string;
  kind: SecretKind;
  origin_domain: string;
  username: string | null;
  dpapi_blob: Buffer;
  created_at: string;
  updated_at: string;
}

function mapSecretMetadata(row: Omit<SecretRow, 'dpapi_blob'>): SecretMetadata {
  return {
    id: row.id,
    label: row.label,
    kind: row.kind,
    originDomain: row.origin_domain,
    username: row.username,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface SecretsVaultOptions {
  readonly db: Database.Database;
  readonly cipher?: IDpapiCipher;
  readonly onePassword?: IOnePasswordAdapter;
  readonly onActiveSecretsChanged?: (values: string[]) => void;
}

/**
 * DPAPI-backed Secrets Vault (`04-data-model.md`, `05-security-privacy.md` §3).
 *
 * - Persists ONLY metadata + opaque DPAPI ciphertext (`dpapi_blob`) in SQLite `secrets`.
 * - Enforces explicit per-bot grants (`bot_secret_grants`) and strict exact origin pinning.
 * - Keeps active decrypted values strictly in memory for `SecretScrubber` redaction.
 */
export class SecretsVault {
  private readonly db: Database.Database;
  private readonly cipher: IDpapiCipher;
  private readonly onePassword?: IOnePasswordAdapter;
  private readonly onActiveSecretsChanged?: (values: string[]) => void;
  private readonly activeSecrets = new Map<string, string>();

  constructor(options: SecretsVaultOptions) {
    this.db = options.db;
    this.cipher =
      options.cipher ??
      (process.platform === 'win32' ? new WindowsDpapiCipher() : new TestDpapiCipher());
    this.onePassword = options.onePassword;
    this.onActiveSecretsChanged = options.onActiveSecretsChanged;

    this.hydrateActiveSecrets();
  }

  private hydrateActiveSecrets(): void {
    const rows = this.db
      .prepare('SELECT id, kind, dpapi_blob FROM secrets')
      .all() as Array<{ id: string; kind: SecretKind; dpapi_blob: Buffer }>;

    for (const row of rows) {
      if (row.kind === 'onepassword_ref') continue;
      try {
        const decrypted = this.cipher.unprotect(Buffer.from(row.dpapi_blob)).toString('utf8');
        if (decrypted.length > 0) {
          this.activeSecrets.set(row.id, decrypted);
        }
      } catch {
        // Ignore blobs encrypted under a different cipher/user context during hydration
      }
    }
  }

  private notifyActiveSecrets(): void {
    if (this.onActiveSecretsChanged) {
      this.onActiveSecretsChanged(this.getActiveSecretValues());
    }
  }

  public createSecret(input: CreateSecretInput): SecretMetadata {
    const label = input.label.trim();
    if (!label) {
      throw new SecretVaultError('validation_error', 'Secret label cannot be empty.');
    }
    if (!input.value || input.value.length === 0) {
      throw new SecretVaultError('validation_error', 'Secret value cannot be empty.');
    }

    const normalizedOrigin = normalizePinnedOrigin(input.originDomain);

    if (input.kind === 'onepassword_ref' && !OP_REFERENCE_PATTERN.test(input.value.trim())) {
      throw new SecretVaultError(
        'validation_error',
        'onepassword_ref secrets must use a valid op://vault/item/field reference.',
      );
    }

    const id = generateId('sec');
    const now = new Date().toISOString();
    const blob = this.cipher.protect(Buffer.from(input.value, 'utf8'));

    this.db
      .prepare(
        `INSERT INTO secrets (id, label, kind, origin_domain, username, dpapi_blob, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, label, input.kind, normalizedOrigin, input.username ?? null, blob, now, now);

    if (input.kind !== 'onepassword_ref') {
      this.activeSecrets.set(id, input.value);
      this.notifyActiveSecrets();
    }

    return {
      id,
      label,
      kind: input.kind,
      originDomain: normalizedOrigin,
      username: input.username ?? null,
      createdAt: now,
      updatedAt: now,
    };
  }

  public getSecretMetadata(secretId: string): SecretMetadata | null {
    const row = this.db
      .prepare(
        'SELECT id, label, kind, origin_domain, username, created_at, updated_at FROM secrets WHERE id = ?',
      )
      .get(secretId) as Omit<SecretRow, 'dpapi_blob'> | undefined;
    return row ? mapSecretMetadata(row) : null;
  }

  /**
   * Lists all secrets for the user UI — metadata ONLY, never plaintext or `dpapi_blob`.
   */
  public listSecretsForUser(): SecretMetadata[] {
    const rows = this.db
      .prepare(
        'SELECT id, label, kind, origin_domain, username, created_at, updated_at FROM secrets ORDER BY created_at DESC',
      )
      .all() as Array<Omit<SecretRow, 'dpapi_blob'>>;
    return rows.map(mapSecretMetadata);
  }

  /**
   * Lists ONLY opaque handles for secrets explicitly granted to `botId`.
   * Safe to expose to the LLM — never includes plaintext or ciphertext.
   */
  public listHandlesForBot(botId: string): BotSecretHandle[] {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.label, s.kind, s.origin_domain, s.username
         FROM secrets s
         INNER JOIN bot_secret_grants g ON g.secret_id = s.id
         WHERE g.bot_id = ?
         ORDER BY s.label ASC`,
      )
      .all(botId) as Array<{
      id: string;
      label: string;
      kind: SecretKind;
      origin_domain: string;
      username: string | null;
    }>;

    return rows.map((row) => ({
      secretId: row.id,
      label: row.label,
      kind: row.kind,
      originDomain: row.origin_domain,
      username: row.username,
    }));
  }

  public grantToBot(botId: string, secretId: string): void {
    const secret = this.getSecretMetadata(secretId);
    if (!secret) {
      throw new SecretVaultError('not_found', `Secret "${secretId}" not found.`);
    }
    this.db
      .prepare(
        `INSERT INTO bot_secret_grants (bot_id, secret_id)
         VALUES (?, ?)
         ON CONFLICT (bot_id, secret_id) DO NOTHING`,
      )
      .run(botId, secretId);
  }

  public revokeFromBot(botId: string, secretId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM bot_secret_grants WHERE bot_id = ? AND secret_id = ?')
      .run(botId, secretId);
    return res.changes > 0;
  }

  public hasGrant(botId: string, secretId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM bot_secret_grants WHERE bot_id = ? AND secret_id = ?')
      .get(botId, secretId) as { ok: number } | undefined;
    return Boolean(row?.ok);
  }

  public deleteSecret(secretId: string): boolean {
    const res = this.db.prepare('DELETE FROM secrets WHERE id = ?').run(secretId);
    const removed = res.changes > 0;
    if (this.activeSecrets.delete(secretId)) {
      this.notifyActiveSecrets();
    }
    return removed;
  }

  /**
   * Internal-only resolution for blind injection or curated connectors.
   * Verifies:
   *  1. Secret exists
   *  2. Explicit `bot_secret_grants` entry exists for `(botId, secretId)`
   *  3. Exact origin match (`scheme + host + port` or exact app identifier)
   *
   * Decrypts strictly in memory; never caches 1Password values to disk.
   */
  public async resolveForInternalUse(
    botId: string,
    secretId: string,
    expectedOrigin: string,
  ): Promise<ResolvedSecret> {
    const row = this.db
      .prepare(
        'SELECT id, label, kind, origin_domain, username, dpapi_blob, created_at, updated_at FROM secrets WHERE id = ?',
      )
      .get(secretId) as SecretRow | undefined;

    if (!row) {
      throw new SecretVaultError('not_found', `Secret "${secretId}" not found.`);
    }

    if (!this.hasGrant(botId, secretId)) {
      throw new SecretVaultError(
        'secret_grant_required',
        `Bot "${botId}" does not have an explicit grant for secret "${secretId}".`,
      );
    }

    if (!originsMatchExact(row.origin_domain, expectedOrigin)) {
      const actualOrigin = extractExactOrigin(expectedOrigin) ?? 'invalid-origin';
      throw new SecretVaultError(
        'secret_origin_mismatch',
        `Origin mismatch for secret "${secretId}": pinned to "${row.origin_domain}", but target origin is "${actualOrigin}".`,
      );
    }

    const decrypted = this.cipher.unprotect(Buffer.from(row.dpapi_blob)).toString('utf8');
    let value = decrypted;

    if (row.kind === 'onepassword_ref') {
      if (!this.onePassword) {
        throw new SecretVaultError(
          'forbidden',
          '1Password adapter is not configured for onepassword_ref secret.',
        );
      }
      value = await this.onePassword.readReference(decrypted);
    }

    if (value.length > 0) {
      this.activeSecrets.set(row.id, value);
      this.notifyActiveSecrets();
    }

    return {
      value,
      metadata: mapSecretMetadata(row),
    };
  }

  /**
   * Returns all active decrypted secret strings currently in memory for `SecretScrubber`.
   */
  public getActiveSecretValues(): string[] {
    const seen = new Set<string>();
    for (const val of this.activeSecrets.values()) {
      if (val.length > 0) {
        seen.add(val);
      }
    }
    return [...seen];
  }

  /**
   * Clears all in-memory decrypted secret values.
   */
  public destroy(): void {
    this.activeSecrets.clear();
    this.notifyActiveSecrets();
  }
}
