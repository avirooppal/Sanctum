import crypto from 'node:crypto';
import type {
  AppLockConfigureRequest,
  AppLockStatus,
  AppLockUnlockRequest,
} from '@sanctum/contracts';
import type { V24Repository } from '../storage/index.js';

export class AppLockError extends Error {
  public readonly statusCode: number;
  public readonly code: 'validation_error' | 'unauthorized' | 'forbidden' | 'app_locked';

  constructor(
    statusCode: number,
    code: 'validation_error' | 'unauthorized' | 'forbidden' | 'app_locked',
    message: string,
  ) {
    super(message);
    this.name = 'AppLockError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface AppLockServiceOptions {
  readonly v24: V24Repository;
  readonly windowsHelloAvailable?: boolean;
  readonly onLockStateChanged?: (
    locked: boolean,
    reason: 'manual' | 'idle' | 'startup' | 'unlock',
  ) => void;
}

const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_PASSPHRASE_LENGTH = 6;

function hashPassphrase(passphrase: string, saltHex: string): string {
  const derived = crypto.scryptSync(passphrase, Buffer.from(saltHex, 'hex'), 64, SCRYPT_PARAMS);
  return derived.toString('hex');
}

function verifyPassphraseHash(passphrase: string, saltHex: string, expectedHashHex: string): boolean {
  const actual = Buffer.from(hashPassphrase(passphrase, saltHex), 'hex');
  const expected = Buffer.from(expectedHashHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * Daemon-enforced App Lock service (REQ-060).
 * Uses Node native `scrypt` (zero external native crypto deps) + optional
 * Windows Hello one-time challenge token + idle auto-lock + brute-force backoff.
 */
export class AppLockService {
  private readonly v24: V24Repository;
  private readonly windowsHelloAvailable: boolean;
  private readonly onLockStateChanged?: (
    locked: boolean,
    reason: 'manual' | 'idle' | 'startup' | 'unlock',
  ) => void;

  private locked: boolean;
  private lastActivityMs = Date.now();
  private activeHelloChallenge: { token: string; expiresAt: number } | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: AppLockServiceOptions) {
    this.v24 = options.v24;
    this.windowsHelloAvailable = options.windowsHelloAvailable ?? process.platform === 'win32';
    this.onLockStateChanged = options.onLockStateChanged;

    const cfg = this.v24.getAppLockConfig();
    this.locked = cfg.enabled;
    this.startIdleMonitor();
  }

  public isLocked(): boolean {
    return this.locked;
  }

  public touchActivity(): void {
    if (!this.locked) {
      this.lastActivityMs = Date.now();
    }
  }

  public getStatus(): AppLockStatus {
    const cfg = this.v24.getAppLockConfig();
    return {
      enabled: cfg.enabled,
      locked: this.locked,
      mode: cfg.mode,
      idleTimeoutMinutes: cfg.idleTimeoutMinutes,
      failedAttempts: cfg.failedAttempts,
      lockoutUntil: cfg.lockoutUntil,
      windowsHelloAvailable: this.windowsHelloAvailable,
    };
  }

  public configure(req: AppLockConfigureRequest): AppLockStatus {
    const cfg = this.v24.getAppLockConfig();
    const nextMode = req.mode ?? cfg.mode;
    const nextIdle = req.idleTimeoutMinutes ?? cfg.idleTimeoutMinutes;

    // If disabling or changing passphrase while already enabled with passphrase, require currentPassphrase
    if (cfg.enabled && cfg.passphraseHash && cfg.passphraseSalt) {
      const disabling = !req.enabled;
      const rotatingPassphrase = Boolean(req.passphrase);
      if (disabling || rotatingPassphrase) {
        if (
          !req.currentPassphrase ||
          !verifyPassphraseHash(req.currentPassphrase, cfg.passphraseSalt, cfg.passphraseHash)
        ) {
          throw new AppLockError(401, 'unauthorized', 'Current passphrase is incorrect.');
        }
      }
    }

    let nextHash = cfg.passphraseHash;
    let nextSalt = cfg.passphraseSalt;

    if (req.passphrase !== undefined) {
      if (req.passphrase.length < MIN_PASSPHRASE_LENGTH) {
        throw new AppLockError(
          400,
          'validation_error',
          `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`,
        );
      }
      nextSalt = crypto.randomBytes(16).toString('hex');
      nextHash = hashPassphrase(req.passphrase, nextSalt);
    }

    if (req.enabled && (nextMode === 'passphrase' || nextMode === 'both') && !nextHash) {
      throw new AppLockError(
        400,
        'validation_error',
        'A passphrase of at least 6 characters is required to enable App Lock.',
      );
    }

    this.v24.saveAppLockConfig({
      enabled: req.enabled,
      mode: nextMode,
      passphraseHash: req.enabled ? nextHash : null,
      passphraseSalt: req.enabled ? nextSalt : null,
      idleTimeoutMinutes: nextIdle,
      failedAttempts: 0,
      lockoutUntil: null,
    });

    if (!req.enabled && this.locked) {
      this.locked = false;
      this.onLockStateChanged?.(false, 'unlock');
    }

    return this.getStatus();
  }

  public lock(reason: 'manual' | 'idle' | 'startup' = 'manual'): AppLockStatus {
    const cfg = this.v24.getAppLockConfig();
    if (!cfg.enabled) {
      throw new AppLockError(400, 'validation_error', 'App Lock is not enabled.');
    }
    if (!this.locked) {
      this.locked = true;
      this.activeHelloChallenge = null;
      this.onLockStateChanged?.(true, reason);
    }
    return this.getStatus();
  }

  public issueWindowsHelloChallenge(): { challengeToken: string; expiresAt: string } {
    const cfg = this.v24.getAppLockConfig();
    if (!cfg.enabled || (cfg.mode !== 'windows_hello' && cfg.mode !== 'both')) {
      throw new AppLockError(400, 'validation_error', 'Windows Hello unlock is not enabled.');
    }
    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 60_000;
    this.activeHelloChallenge = { token, expiresAt };
    return { challengeToken: token, expiresAt: new Date(expiresAt).toISOString() };
  }

  public unlock(req: AppLockUnlockRequest): AppLockStatus {
    const cfg = this.v24.getAppLockConfig();
    if (!cfg.enabled || !this.locked) {
      this.locked = false;
      return this.getStatus();
    }

    if (cfg.lockoutUntil && Date.now() < Date.parse(cfg.lockoutUntil)) {
      throw new AppLockError(
        403,
        'forbidden',
        `Too many failed attempts. Try again after ${cfg.lockoutUntil}.`,
      );
    }

    if (req.method === 'windows_hello') {
      if (cfg.mode !== 'windows_hello' && cfg.mode !== 'both') {
        throw new AppLockError(403, 'forbidden', 'Windows Hello unlock is not enabled.');
      }
      const ch = this.activeHelloChallenge;
      this.activeHelloChallenge = null;
      if (!ch || Date.now() > ch.expiresAt) {
        throw new AppLockError(401, 'unauthorized', 'Windows Hello challenge expired.');
      }
      const a = Buffer.from(req.challengeToken);
      const b = Buffer.from(ch.token);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new AppLockError(401, 'unauthorized', 'Invalid Windows Hello challenge token.');
      }
    } else {
      if (!cfg.passphraseHash || !cfg.passphraseSalt) {
        throw new AppLockError(400, 'validation_error', 'Passphrase unlock is not configured.');
      }
      const ok = verifyPassphraseHash(req.passphrase, cfg.passphraseSalt, cfg.passphraseHash);
      if (!ok) {
        const nextFailed = cfg.failedAttempts + 1;
        let lockoutUntil: string | null = null;
        if (nextFailed >= 5) {
          const backoffSeconds = nextFailed === 5 ? 30 : nextFailed === 6 ? 60 : 300;
          lockoutUntil = new Date(Date.now() + backoffSeconds * 1000).toISOString();
        }
        this.v24.saveAppLockConfig({
          ...cfg,
          failedAttempts: nextFailed,
          lockoutUntil,
        });
        throw new AppLockError(401, 'unauthorized', 'Incorrect passphrase.');
      }
    }

    this.v24.saveAppLockConfig({
      ...cfg,
      failedAttempts: 0,
      lockoutUntil: null,
    });
    this.locked = false;
    this.lastActivityMs = Date.now();
    this.onLockStateChanged?.(false, 'unlock');
    return this.getStatus();
  }

  public dispose(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private startIdleMonitor(): void {
    this.idleTimer = setInterval(() => {
      if (this.locked) return;
      const cfg = this.v24.getAppLockConfig();
      if (!cfg.enabled || cfg.idleTimeoutMinutes <= 0) return;
      const idleMs = Date.now() - this.lastActivityMs;
      if (idleMs >= cfg.idleTimeoutMinutes * 60_000) {
        this.locked = true;
        this.activeHelloChallenge = null;
        this.onLockStateChanged?.(true, 'idle');
      }
    }, 15_000);
    this.idleTimer.unref?.();
  }
}
