import crypto from 'node:crypto';
import type { PairedSession, PairingCodeInfo } from '@sanctum/contracts';
import type { StorageRepositories } from '../storage/index.js';

const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_MAX_FAILED_ATTEMPTS = 5;
const DEFAULT_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

export interface PairingManagerOptions {
  readonly repos: StorageRepositories;
  readonly codeTtlMs?: number;
  readonly sessionTtlMs?: number;
  readonly maxFailedAttempts?: number;
  readonly lockoutMs?: number;
  readonly nowFn?: () => number;
}

export type ExchangeCodeResult =
  | {
      readonly ok: true;
      readonly token: string;
      readonly session: PairedSession;
    }
  | {
      readonly ok: false;
      readonly code: 'pairing_rate_limited' | 'unauthorized' | 'validation_error';
      readonly message: string;
    };

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function normalizePairingCode(raw: string): string {
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

export function formatPairingCode(raw6: string): string {
  return `${raw6.slice(0, 3)}-${raw6.slice(3, 6)}`;
}

/**
 * Manages 5-minute single-use pairing codes and 30-day paired bearer sessions
 * with brute-force lockout protection.
 */
export class PairingManager {
  private readonly repos: StorageRepositories;
  private readonly codeTtlMs: number;
  private readonly sessionTtlMs: number;
  private readonly maxFailedAttempts: number;
  private readonly lockoutMs: number;
  private readonly nowFn: () => number;
  private readonly failures = new Map<string, { count: number; lockedUntil: number }>();

  constructor(options: PairingManagerOptions) {
    this.repos = options.repos;
    this.codeTtlMs = options.codeTtlMs ?? DEFAULT_CODE_TTL_MS;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.maxFailedAttempts = options.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS;
    this.lockoutMs = options.lockoutMs ?? DEFAULT_LOCKOUT_MS;
    this.nowFn = options.nowFn ?? Date.now;
  }

  public generateCode(label = 'Paired client'): PairingCodeInfo {
    const cleanLabel = label.trim().slice(0, 80) || 'Paired client';
    const bytes = crypto.randomBytes(6);
    let raw = '';
    for (let i = 0; i < 6; i += 1) {
      raw += PAIRING_ALPHABET[bytes[i]! % PAIRING_ALPHABET.length]!;
    }
    const nowMs = this.nowFn();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.codeTtlMs).toISOString();
    this.repos.pairing.purgeExpired(createdAt);
    this.repos.pairing.createCode({
      codeHash: sha256Hex(raw),
      label: cleanLabel,
      expiresAt,
    });
    return {
      code: formatPairingCode(raw),
      label: cleanLabel,
      expiresAt,
      createdAt,
    };
  }

  public exchangeCode(
    rawCode: string,
    overrideLabel?: string,
    clientKey = 'loopback',
  ): ExchangeCodeResult {
    const nowMs = this.nowFn();
    const record = this.failures.get(clientKey);
    if (record && record.lockedUntil > nowMs) {
      return {
        ok: false,
        code: 'pairing_rate_limited',
        message: 'Too many invalid pairing attempts. Try again later.',
      };
    }

    const normalized = normalizePairingCode(rawCode);
    if (normalized.length !== 6) {
      this.recordFailure(clientKey, nowMs);
      return {
        ok: false,
        code: 'validation_error',
        message: 'Pairing code must be 6 characters.',
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    const consumed = this.repos.pairing.consumeCodeAtomic(sha256Hex(normalized), nowIso);
    if (!consumed) {
      const locked = this.recordFailure(clientKey, nowMs);
      if (locked) {
        return {
          ok: false,
          code: 'pairing_rate_limited',
          message: 'Too many invalid pairing attempts. Try again later.',
        };
      }
      return {
        ok: false,
        code: 'unauthorized',
        message: 'Invalid, used, or expired pairing code.',
      };
    }

    this.failures.delete(clientKey);
    const token = `sanctum_sess_${crypto.randomBytes(24).toString('hex')}`;
    const label = overrideLabel?.trim().slice(0, 80) || consumed.label;
    const expiresAt = new Date(nowMs + this.sessionTtlMs).toISOString();
    const session = this.repos.pairing.createSession({
      tokenHash: sha256Hex(token),
      label,
      expiresAt,
    });
    return { ok: true, token, session };
  }

  public validateToken(token: string): PairedSession | null {
    if (!token || !token.startsWith('sanctum_sess_')) return null;
    const nowIso = new Date(this.nowFn()).toISOString();
    const session = this.repos.pairing.findActiveSessionByTokenHash(sha256Hex(token), nowIso);
    if (!session) return null;
    this.repos.pairing.touchSession(session.id, nowIso);
    return { ...session, lastUsedAt: nowIso };
  }

  public listSessions(): PairedSession[] {
    return this.repos.pairing.listSessions();
  }

  public revokeSession(sessionId: string): boolean {
    return this.repos.pairing.revokeSession(sessionId);
  }

  private recordFailure(clientKey: string, nowMs: number): boolean {
    const prev = this.failures.get(clientKey);
    const count = (prev && prev.lockedUntil <= nowMs ? prev.count : prev ? prev.count : 0) + 1;
    if (count >= this.maxFailedAttempts) {
      this.failures.set(clientKey, { count, lockedUntil: nowMs + this.lockoutMs });
      return true;
    }
    this.failures.set(clientKey, { count, lockedUntil: 0 });
    return false;
  }
}
