import crypto from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { canonicalizeJson } from './security-gate.js';

const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/;

/**
 * Strict SemVer 2.0.0 regex (no leading `v`, no leading zeroes on numeric parts).
 */
const STRICT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export interface ParsedSemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: readonly string[];
  readonly raw: string;
}

export function parseStrictSemVer(version: string): ParsedSemVer | null {
  if (typeof version !== 'string') return null;
  const match = version.match(STRICT_SEMVER_RE);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }

  const prerelease = match[4] ? match[4].split('.') : [];
  const build = match[5] ? match[5].split('.') : [];

  return { major, minor, patch, prerelease, build, raw: version };
}

/**
 * SemVer 2.0.0 precedence comparison (build metadata ignored per spec).
 * Returns > 0 if a > b, 0 if equal precedence, < 0 if a < b.
 */
export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  // A normal version has higher precedence than a pre-release version.
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;

    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum) {
      // Numeric identifiers always have lower precedence than non-numeric identifiers.
      return -1;
    } else if (bNum) {
      return 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export const UpdateManifestSchema = z.object({
  version: z.string().min(1),
  sha256: z.string().regex(SHA256_HEX_RE, 'sha256 must be a 64-character hex string'),
  installerUrl: z.string().url(),
  signature: z.string().min(1),
  releaseNotes: z.string().optional(),
});

export type UpdateManifest = z.infer<typeof UpdateManifestSchema>;
export type UnsignedUpdateManifest = Omit<UpdateManifest, 'signature'>;

export type UpdateVerificationErrorCode =
  | 'invalid_public_key'
  | 'invalid_current_version'
  | 'invalid_manifest'
  | 'invalid_version'
  | 'not_an_upgrade'
  | 'downgrade_rejected'
  | 'invalid_signature'
  | 'checksum_mismatch'
  | 'installer_read_error';

export class UpdateVerificationError extends Error {
  public readonly code: UpdateVerificationErrorCode;

  constructor(code: UpdateVerificationErrorCode, message: string) {
    super(message);
    this.name = 'UpdateVerificationError';
    this.code = code;
  }
}

export type UpdateVerificationResult =
  | {
      readonly ok: true;
      readonly version: string;
      readonly sha256: string;
      readonly installerUrl: string;
      readonly releaseNotes?: string;
    }
  | {
      readonly ok: false;
      readonly code: UpdateVerificationErrorCode;
      readonly reason: string;
    };

export type InstallerInput = Buffer | Uint8Array | { readonly filePath: string };

export interface UpdateVerifierOptions {
  readonly publicKeyPem: string;
  readonly currentVersion: string;
}

/**
 * Produce the canonical JSON payload over all release manifest fields except `signature`.
 */
export function canonicalizeUpdateManifest(manifest: UnsignedUpdateManifest): string {
  const payload: Record<string, unknown> = {
    version: manifest.version,
    sha256: manifest.sha256.toLowerCase(),
    installerUrl: manifest.installerUrl,
  };
  if (manifest.releaseNotes !== undefined) {
    payload.releaseNotes = manifest.releaseNotes;
  }
  return canonicalizeJson(payload);
}

/**
 * Sign an unsigned update manifest using an Ed25519 or RSA-2048+ private key (PEM).
 */
export function signUpdateManifest(
  manifest: UnsignedUpdateManifest,
  privateKeyPem: string,
): UpdateManifest {
  const keyObj = crypto.createPrivateKey(privateKeyPem);
  const keyType = keyObj.asymmetricKeyType;
  const payload = Buffer.from(canonicalizeUpdateManifest(manifest), 'utf8');

  let sigBuf: Buffer;
  if (keyType === 'ed25519') {
    sigBuf = crypto.sign(null, payload, keyObj);
  } else if (keyType === 'rsa') {
    const bits = keyObj.asymmetricKeyDetails?.modulusLength ?? 0;
    if (bits < 2048) {
      throw new UpdateVerificationError(
        'invalid_public_key',
        `RSA key must be at least 2048 bits (got ${bits}).`,
      );
    }
    sigBuf = crypto.sign('sha256', payload, keyObj);
  } else {
    throw new UpdateVerificationError(
      'invalid_public_key',
      `Unsupported signing key type: ${String(keyType)}. Expected ed25519 or rsa.`,
    );
  }

  return {
    ...manifest,
    sha256: manifest.sha256.toLowerCase(),
    signature: sigBuf.toString('base64'),
  };
}

function validateAndParsePublicKey(publicKeyPem: string): crypto.KeyObject {
  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPublicKey(publicKeyPem);
  } catch {
    throw new UpdateVerificationError('invalid_public_key', 'Pinned update public key PEM is invalid.');
  }

  const keyType = keyObj.asymmetricKeyType;
  if (keyType === 'ed25519') {
    return keyObj;
  }
  if (keyType === 'rsa') {
    const bits = keyObj.asymmetricKeyDetails?.modulusLength ?? 0;
    if (bits < 2048) {
      throw new UpdateVerificationError(
        'invalid_public_key',
        `Pinned RSA public key must be at least 2048 bits (got ${bits}).`,
      );
    }
    return keyObj;
  }

  throw new UpdateVerificationError(
    'invalid_public_key',
    `Unsupported pinned public key type: ${String(keyType)}. Expected ed25519 or rsa.`,
  );
}

function verifySignatureWithPinnedKey(
  publicKey: crypto.KeyObject,
  payload: Buffer,
  signatureBase64: string,
): boolean {
  let sigBuf: Buffer;
  try {
    // Reject non-base64 strings or empty buffers cleanly.
    const trimmed = signatureBase64.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
      return false;
    }
    sigBuf = Buffer.from(trimmed, 'base64');
    if (sigBuf.length === 0) return false;
  } catch {
    return false;
  }

  try {
    if (publicKey.asymmetricKeyType === 'ed25519') {
      return crypto.verify(null, payload, publicKey, sigBuf);
    }
    return crypto.verify('sha256', payload, publicKey, sigBuf);
  } catch {
    return false;
  }
}

function readInstallerBytes(installer: InstallerInput): Buffer {
  if (Buffer.isBuffer(installer)) {
    return installer;
  }
  if (installer instanceof Uint8Array) {
    return Buffer.from(installer.buffer, installer.byteOffset, installer.byteLength);
  }
  return fs.readFileSync(installer.filePath);
}

/**
 * Manual-only signed update verifier (REQ-021, 05-security-privacy.md §6).
 * Performs zero network calls and zero background polling.
 */
export class UpdateVerifier {
  private readonly publicKey: crypto.KeyObject;
  private readonly currentSemVer: ParsedSemVer;

  constructor(options: UpdateVerifierOptions) {
    this.publicKey = validateAndParsePublicKey(options.publicKeyPem);
    const parsedCurrent = parseStrictSemVer(options.currentVersion);
    if (!parsedCurrent) {
      throw new UpdateVerificationError(
        'invalid_current_version',
        `Current version is not valid SemVer: "${options.currentVersion}".`,
      );
    }
    this.currentSemVer = parsedCurrent;
  }

  public get currentVersion(): string {
    return this.currentSemVer.raw;
  }

  /**
   * Verify a candidate release manifest and downloaded installer bytes (or file path):
   * 1. Schema validation
   * 2. Strict SemVer upgrade (`candidate > current`; equal or downgrade rejected)
   * 3. Cryptographic signature verification against pinned Ed25519 / RSA-2048+ public key
   * 4. 64-hex SHA-256 verification of the installer binary
   */
  public verify(manifestInput: unknown, installer: InstallerInput): UpdateVerificationResult {
    const parsedManifest = UpdateManifestSchema.safeParse(manifestInput);
    if (!parsedManifest.success) {
      return {
        ok: false,
        code: 'invalid_manifest',
        reason: parsedManifest.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      };
    }

    const manifest = parsedManifest.data;

    // 1. Strict SemVer parse & upgrade check
    const candidateSemVer = parseStrictSemVer(manifest.version);
    if (!candidateSemVer) {
      return {
        ok: false,
        code: 'invalid_version',
        reason: `Candidate version is not valid strict SemVer: "${manifest.version}".`,
      };
    }

    const cmp = compareSemVer(candidateSemVer, this.currentSemVer);
    if (cmp === 0) {
      return {
        ok: false,
        code: 'not_an_upgrade',
        reason: `Candidate version ${manifest.version} equals current version ${this.currentSemVer.raw}.`,
      };
    }
    if (cmp < 0) {
      return {
        ok: false,
        code: 'downgrade_rejected',
        reason: `Candidate version ${manifest.version} is a downgrade from current version ${this.currentSemVer.raw}.`,
      };
    }

    // 2. Cryptographic signature verification over canonical manifest payload
    const canonicalPayload = Buffer.from(
      canonicalizeUpdateManifest({
        version: manifest.version,
        sha256: manifest.sha256,
        installerUrl: manifest.installerUrl,
        ...(manifest.releaseNotes !== undefined ? { releaseNotes: manifest.releaseNotes } : {}),
      }),
      'utf8',
    );

    const sigValid = verifySignatureWithPinnedKey(
      this.publicKey,
      canonicalPayload,
      manifest.signature,
    );
    if (!sigValid) {
      return {
        ok: false,
        code: 'invalid_signature',
        reason: 'Release manifest signature failed verification against pinned public key.',
      };
    }

    // 3. Installer SHA-256 checksum verification
    let installerBytes: Buffer;
    try {
      installerBytes = readInstallerBytes(installer);
    } catch (err) {
      return {
        ok: false,
        code: 'installer_read_error',
        reason: `Unable to read installer binary: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const actualShaHex = crypto.createHash('sha256').update(installerBytes).digest('hex');
    const expectedShaHex = manifest.sha256.toLowerCase();
    const shaMatches = crypto.timingSafeEqual(
      Buffer.from(actualShaHex, 'ascii'),
      Buffer.from(expectedShaHex, 'ascii'),
    );
    if (!shaMatches) {
      return {
        ok: false,
        code: 'checksum_mismatch',
        reason: `Installer SHA-256 mismatch (expected ${expectedShaHex}, got ${actualShaHex}).`,
      };
    }

    return {
      ok: true,
      version: manifest.version,
      sha256: expectedShaHex,
      installerUrl: manifest.installerUrl,
      ...(manifest.releaseNotes !== undefined ? { releaseNotes: manifest.releaseNotes } : {}),
    };
  }

  public verifyOrThrow(manifestInput: unknown, installer: InstallerInput): Extract<UpdateVerificationResult, { ok: true }> {
    const result = this.verify(manifestInput, installer);
    if (!result.ok) {
      throw new UpdateVerificationError(result.code, result.reason);
    }
    return result;
  }
}
