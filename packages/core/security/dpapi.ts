import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

/**
 * Platform-neutral DPAPI cipher contract.
 * `protect` encrypts plaintext into an opaque blob suitable for SQLite `secrets.dpapi_blob`.
 * `unprotect` decrypts the blob back to plaintext in memory only.
 */
export interface IDpapiCipher {
  protect(plaintext: Buffer): Buffer;
  unprotect(ciphertext: Buffer): Buffer;
}

/**
 * Optional Electron `safeStorage`-compatible bridge so `packages/core/security`
 * never imports `electron` directly (respecting layer boundaries).
 */
export interface SafeStorageBridge {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface WindowsDpapiCipherOptions {
  /** Optional Electron `safeStorage` bridge; when available, avoids spawning PowerShell. */
  readonly safeStorage?: SafeStorageBridge;
  /** Optional additional entropy bound into Windows DPAPI Protect/Unprotect. */
  readonly entropy?: Buffer;
  /** Timeout in ms for PowerShell DPAPI invocation (default 10_000). */
  readonly timeoutMs?: number;
}

const SAFE_STORAGE_MAGIC = Buffer.from('SS01', 'ascii');
const DPAPI_PS_MAGIC = Buffer.from('DP01', 'ascii');

/**
 * Encrypts/decrypts secrets using Windows DPAPI (`CurrentUser` scope) via
 * Electron `safeStorage` (when bridged) or `System.Security.Cryptography.ProtectedData`
 * in PowerShell (passing base64 over stdin/stdout so plaintext never appears
 * in process arguments or on disk).
 */
export class WindowsDpapiCipher implements IDpapiCipher {
  private readonly safeStorage?: SafeStorageBridge;
  private readonly entropy?: Buffer;
  private readonly timeoutMs: number;

  constructor(options: WindowsDpapiCipherOptions = {}) {
    this.safeStorage = options.safeStorage;
    this.entropy = options.entropy ? Buffer.from(options.entropy) : undefined;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  public protect(plaintext: Buffer): Buffer {
    if (this.safeStorage && this.safeStorage.isEncryptionAvailable()) {
      const encrypted = this.safeStorage.encryptString(plaintext.toString('base64'));
      return Buffer.concat([SAFE_STORAGE_MAGIC, encrypted]);
    }

    if (process.platform !== 'win32') {
      throw new Error(
        'WindowsDpapiCipher requires Windows (win32) or an available safeStorage bridge.',
      );
    }

    const entropyB64 = this.entropy ? this.entropy.toString('base64') : '';
    const script = [
      'Add-Type -AssemblyName System.Security',
      '$inB64 = [Console]::In.ReadToEnd().Trim()',
      '$plain = [Convert]::FromBase64String($inB64)',
      entropyB64
        ? `$entropy = [Convert]::FromBase64String('${entropyB64}')`
        : '$entropy = $null',
      '$enc = [System.Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Console]::Out.Write([Convert]::ToBase64String($enc))',
    ].join('; ');

    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        input: plaintext.toString('base64'),
        encoding: 'utf8',
        windowsHide: true,
        timeout: this.timeoutMs,
      },
    ).trim();

    if (!out) {
      throw new Error('Windows DPAPI Protect returned empty output.');
    }

    return Buffer.concat([DPAPI_PS_MAGIC, Buffer.from(out, 'base64')]);
  }

  public unprotect(ciphertext: Buffer): Buffer {
    if (ciphertext.length < 4) {
      throw new Error('Invalid DPAPI ciphertext blob.');
    }

    const magic = ciphertext.subarray(0, 4);
    const payload = ciphertext.subarray(4);

    if (magic.equals(SAFE_STORAGE_MAGIC)) {
      if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
        throw new Error('Ciphertext was encrypted with safeStorage, but safeStorage bridge is unavailable.');
      }
      const b64 = this.safeStorage.decryptString(payload);
      return Buffer.from(b64, 'base64');
    }

    if (magic.equals(DPAPI_PS_MAGIC)) {
      if (process.platform !== 'win32') {
        throw new Error('DPAPI PowerShell blob cannot be decrypted on non-Windows platforms.');
      }

      const entropyB64 = this.entropy ? this.entropy.toString('base64') : '';
      const script = [
        'Add-Type -AssemblyName System.Security',
        '$inB64 = [Console]::In.ReadToEnd().Trim()',
        '$enc = [Convert]::FromBase64String($inB64)',
        entropyB64
          ? `$entropy = [Convert]::FromBase64String('${entropyB64}')`
          : '$entropy = $null',
        '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.Write([Convert]::ToBase64String($plain))',
      ].join('; ');

      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          input: payload.toString('base64'),
          encoding: 'utf8',
          windowsHide: true,
          timeout: this.timeoutMs,
        },
      ).trim();

      return Buffer.from(out, 'base64');
    }

    throw new Error('Unrecognized DPAPI ciphertext header.');
  }
}

const TEST_CIPHER_MAGIC = Buffer.from('TDPA', 'ascii');
const AES_GCM_IV_LEN = 12;
const AES_GCM_TAG_LEN = 16;

export interface TestDpapiCipherOptions {
  /** Optional 32-byte key or string seed for deterministic offline testing. */
  readonly key?: Buffer | string;
}

/**
 * Fast offline in-memory AES-256-GCM cipher for unit & integration CI tests.
 * Never stores plaintext in SQLite `dpapi_blob`.
 */
export class TestDpapiCipher implements IDpapiCipher {
  private readonly key: Buffer;
  private counter = 0;

  constructor(options: TestDpapiCipherOptions = {}) {
    if (options.key instanceof Buffer) {
      if (options.key.length !== 32) {
        throw new Error('TestDpapiCipher Buffer key must be 32 bytes.');
      }
      this.key = Buffer.from(options.key);
    } else if (typeof options.key === 'string') {
      this.key = crypto.createHash('sha256').update(options.key, 'utf8').digest();
    } else {
      this.key = crypto
        .createHash('sha256')
        .update('sanctum-test-dpapi-cipher-default-key', 'utf8')
        .digest();
    }
  }

  public protect(plaintext: Buffer): Buffer {
    this.counter += 1;
    // Deterministic 12-byte IV derived from key + counter + plaintext hash
    const iv = crypto
      .createHmac('sha256', this.key)
      .update(`iv:${this.counter}:`)
      .update(plaintext)
      .digest()
      .subarray(0, AES_GCM_IV_LEN);

    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    return Buffer.concat([TEST_CIPHER_MAGIC, iv, tag, encrypted]);
  }

  public unprotect(ciphertext: Buffer): Buffer {
    const minLen = TEST_CIPHER_MAGIC.length + AES_GCM_IV_LEN + AES_GCM_TAG_LEN;
    if (ciphertext.length < minLen) {
      throw new Error('Invalid TestDpapiCipher blob: too short.');
    }

    const magic = ciphertext.subarray(0, TEST_CIPHER_MAGIC.length);
    if (!magic.equals(TEST_CIPHER_MAGIC)) {
      throw new Error('Invalid TestDpapiCipher blob: bad header.');
    }

    const ivStart = TEST_CIPHER_MAGIC.length;
    const tagStart = ivStart + AES_GCM_IV_LEN;
    const dataStart = tagStart + AES_GCM_TAG_LEN;

    const iv = ciphertext.subarray(ivStart, tagStart);
    const tag = ciphertext.subarray(tagStart, dataStart);
    const encrypted = ciphertext.subarray(dataStart);

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
  }
}
