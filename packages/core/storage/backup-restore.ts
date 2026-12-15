import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';

export const BACKUP_MAGIC = 'SANCTUM_BAK_V1';
export const MIN_BACKUP_PASSWORD_LENGTH = 12;
export const DEFAULT_KDF_ITERATIONS = 600_000;
const MIN_ALLOWED_KDF_ITERATIONS = 1_000;
const MAX_ALLOWED_KDF_ITERATIONS = 10_000_000;

const MAGIC_BYTES = Buffer.from(BACKUP_MAGIC, 'ascii'); // 14 bytes
const ITERATIONS_LENGTH = 4; // UInt32BE
const SALT_LENGTH = 16;
const NONCE_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const AAD_LENGTH = MAGIC_BYTES.length + ITERATIONS_LENGTH + SALT_LENGTH + NONCE_LENGTH; // 46 bytes
const HEADER_LENGTH = AAD_LENGTH + AUTH_TAG_LENGTH; // 62 bytes
const KEY_LENGTH = 32; // AES-256

export type BackupErrorCode =
  | 'weak_password'
  | 'invalid_format'
  | 'auth_failed'
  | 'path_traversal'
  | 'checksum_mismatch'
  | 'source_missing'
  | 'io_error';

export class BackupError extends Error {
  public readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

export interface BackupFileEntry {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface BackupManifest {
  readonly formatVersion: 1;
  readonly schemaMigrations: string[];
  readonly createdAt: string;
  readonly includesSecrets: boolean;
  readonly files: BackupFileEntry[];
}

export interface ExportBackupOptions {
  readonly dataDir: string;
  readonly outputPath: string;
  readonly password: string;
  readonly includeSecrets?: boolean;
  readonly db?: Database.Database;
  /**
   * Optional PBKDF2-HMAC-SHA256 iteration override (default 600,000).
   * Intended only for fast unit/integration tests; production callers should omit this.
   */
  readonly kdfIterations?: number;
}

export interface ExportBackupResult {
  readonly outputPath: string;
  readonly manifest: BackupManifest;
  readonly bytesWritten: number;
}

export interface RestoreBackupOptions {
  readonly backupPath: string;
  readonly targetDataDir: string;
  readonly password: string;
  readonly overwrite?: boolean;
}

export interface RestoreBackupResult {
  readonly targetDataDir: string;
  readonly manifest: BackupManifest;
  readonly restoredFiles: string[];
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function validatePasswordForExport(password: string): void {
  if (typeof password !== 'string' || password.length < MIN_BACKUP_PASSWORD_LENGTH) {
    throw new BackupError(
      'weak_password',
      `Backup password must be at least ${MIN_BACKUP_PASSWORD_LENGTH} characters long.`,
    );
  }
}

/**
 * Validate that an archive path is strictly confined to `sanctum.db` or `bots/<botId>/files/<relpath>`.
 * Rejects path traversal (`..`), absolute paths, backslashes, drive letters, NUL bytes, and empty segments.
 */
export function validateArchiveRelativePath(relPath: string): void {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw new BackupError('path_traversal', 'Archive file path must be a non-empty string.');
  }
  if (relPath.includes('\0') || relPath.includes('\\')) {
    throw new BackupError('path_traversal', `Unsafe characters in archive path: "${relPath}".`);
  }
  if (relPath.startsWith('/') || /^[a-zA-Z]:/.test(relPath)) {
    throw new BackupError('path_traversal', `Absolute archive path is forbidden: "${relPath}".`);
  }

  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new BackupError('path_traversal', `Path traversal segment in archive path: "${relPath}".`);
    }
  }

  if (relPath === 'sanctum.db') {
    return;
  }

  // Must match bots/<botId>/files/<...>
  if (segments.length < 4 || segments[0] !== 'bots' || segments[2] !== 'files') {
    throw new BackupError(
      'path_traversal',
      `Archive path outside allowed backup scope: "${relPath}".`,
    );
  }
}

function resolveConfinedPath(rootDir: string, archiveRelPath: string): string {
  validateArchiveRelativePath(archiveRelPath);
  const absRoot = path.resolve(rootDir);
  const resolved = path.resolve(absRoot, ...archiveRelPath.split('/'));
  const rel = path.relative(absRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new BackupError(
      'path_traversal',
      `Resolved path escapes target directory: "${archiveRelPath}".`,
    );
  }
  return resolved;
}

function assertNoSymlinkAlongPath(rootDir: string, targetFilePath: string): void {
  const absRoot = path.resolve(rootDir);
  const rel = path.relative(absRoot, targetFilePath);
  const parts = rel.split(path.sep);

  let current = absRoot;
  if (fs.existsSync(current)) {
    const rootStat = fs.lstatSync(current);
    if (rootStat.isSymbolicLink()) {
      throw new BackupError('path_traversal', `Target directory is a symlink: "${current}".`);
    }
  }

  for (const part of parts) {
    current = path.join(current, part);
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new BackupError('path_traversal', `Symlink encountered at restore path: "${current}".`);
      }
    }
  }
}

interface CollectedFile {
  readonly archivePath: string;
  readonly data: Buffer;
}

function walkBotFiles(
  absDir: string,
  archivePrefix: string,
  out: CollectedFile[],
): void {
  if (!fs.existsSync(absDir)) return;
  const dirStat = fs.lstatSync(absDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;

  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(absDir, entry.name);
    const stat = fs.lstatSync(fullPath);
    // Never follow symlinks when exporting backup files.
    if (stat.isSymbolicLink()) {
      continue;
    }

    const archivePath = `${archivePrefix}/${entry.name}`;
    if (stat.isDirectory()) {
      walkBotFiles(fullPath, archivePath, out);
    } else if (stat.isFile()) {
      validateArchiveRelativePath(archivePath);
      out.push({
        archivePath,
        data: fs.readFileSync(fullPath),
      });
    }
  }
}

function packArchivePayload(manifest: BackupManifest, fileBuffers: Buffer[]): Buffer {
  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(manifestBuf.length, 0);
  return Buffer.concat([lenBuf, manifestBuf, ...fileBuffers]);
}

function parseManifest(raw: unknown): BackupManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BackupError('invalid_format', 'Backup manifest must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.formatVersion !== 1) {
    throw new BackupError(
      'invalid_format',
      `Unsupported backup manifest formatVersion: ${String(obj.formatVersion)}.`,
    );
  }
  if (!Array.isArray(obj.schemaMigrations) || !obj.schemaMigrations.every((x) => typeof x === 'string')) {
    throw new BackupError('invalid_format', 'Backup manifest has invalid schemaMigrations.');
  }
  if (typeof obj.createdAt !== 'string' || !obj.createdAt) {
    throw new BackupError('invalid_format', 'Backup manifest has invalid createdAt.');
  }
  if (typeof obj.includesSecrets !== 'boolean') {
    throw new BackupError('invalid_format', 'Backup manifest has invalid includesSecrets.');
  }
  if (!Array.isArray(obj.files)) {
    throw new BackupError('invalid_format', 'Backup manifest has invalid files list.');
  }

  const files: BackupFileEntry[] = [];
  for (const item of obj.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BackupError('invalid_format', 'Invalid file entry in backup manifest.');
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.path !== 'string' ||
      typeof rec.size !== 'number' ||
      !Number.isInteger(rec.size) ||
      rec.size < 0 ||
      typeof rec.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(rec.sha256)
    ) {
      throw new BackupError('invalid_format', 'Malformed file entry in backup manifest.');
    }
    files.push({
      path: rec.path,
      size: rec.size,
      sha256: rec.sha256.toLowerCase(),
    });
  }

  return {
    formatVersion: 1,
    schemaMigrations: obj.schemaMigrations as string[],
    createdAt: obj.createdAt,
    includesSecrets: obj.includesSecrets,
    files,
  };
}

function unpackArchivePayload(
  payload: Buffer,
): { manifest: BackupManifest; files: Map<string, Buffer> } {
  if (payload.length < 4) {
    throw new BackupError('invalid_format', 'Truncated backup archive payload.');
  }
  const manifestLength = payload.readUInt32BE(0);
  if (manifestLength === 0 || 4 + manifestLength > payload.length) {
    throw new BackupError('invalid_format', 'Invalid manifest length in backup archive.');
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(payload.subarray(4, 4 + manifestLength).toString('utf8'));
  } catch {
    throw new BackupError('invalid_format', 'Backup manifest JSON is malformed.');
  }

  const manifest = parseManifest(parsedRaw);
  const files = new Map<string, Buffer>();
  let offset = 4 + manifestLength;

  for (const entry of manifest.files) {
    validateArchiveRelativePath(entry.path);
    if (files.has(entry.path)) {
      throw new BackupError('invalid_format', `Duplicate file entry in backup: "${entry.path}".`);
    }
    if (offset + entry.size > payload.length) {
      throw new BackupError('invalid_format', `Truncated file data for "${entry.path}".`);
    }
    const fileBytes = payload.subarray(offset, offset + entry.size);
    offset += entry.size;

    const actualSha = sha256Hex(fileBytes);
    if (actualSha !== entry.sha256) {
      throw new BackupError(
        'checksum_mismatch',
        `SHA-256 mismatch for "${entry.path}" in backup archive.`,
      );
    }

    files.set(entry.path, fileBytes);
  }

  if (offset !== payload.length) {
    throw new BackupError('invalid_format', 'Unexpected trailing bytes in backup archive.');
  }

  if (!files.has('sanctum.db')) {
    throw new BackupError('invalid_format', 'Backup archive is missing required sanctum.db.');
  }

  return { manifest, files };
}

function encryptBackupEnvelope(
  plaintext: Buffer,
  password: string,
  iterations: number,
): Buffer {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const nonce = crypto.randomBytes(NONCE_LENGTH);

  const iterBuf = Buffer.alloc(ITERATIONS_LENGTH);
  iterBuf.writeUInt32BE(iterations, 0);

  const aad = Buffer.concat([MAGIC_BYTES, iterBuf, salt, nonce]);
  const key = crypto.pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    salt,
    iterations,
    KEY_LENGTH,
    'sha256',
  );

  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([aad, authTag, ciphertext]);
  } finally {
    key.fill(0);
  }
}

function decryptBackupEnvelope(envelope: Buffer, password: string): Buffer {
  if (envelope.length < HEADER_LENGTH) {
    throw new BackupError('invalid_format', 'Backup file is too small to be a valid .sanctumbak.');
  }

  const magic = envelope.subarray(0, MAGIC_BYTES.length);
  if (!magic.equals(MAGIC_BYTES)) {
    throw new BackupError('invalid_format', 'Invalid .sanctumbak header magic.');
  }

  const iterations = envelope.readUInt32BE(MAGIC_BYTES.length);
  if (iterations < MIN_ALLOWED_KDF_ITERATIONS || iterations > MAX_ALLOWED_KDF_ITERATIONS) {
    throw new BackupError('invalid_format', `Invalid PBKDF2 iteration count: ${iterations}.`);
  }

  const saltStart = MAGIC_BYTES.length + ITERATIONS_LENGTH;
  const nonceStart = saltStart + SALT_LENGTH;
  const tagStart = nonceStart + NONCE_LENGTH;

  const salt = envelope.subarray(saltStart, nonceStart);
  const nonce = envelope.subarray(nonceStart, tagStart);
  const authTag = envelope.subarray(tagStart, HEADER_LENGTH);
  const ciphertext = envelope.subarray(HEADER_LENGTH);
  const aad = envelope.subarray(0, AAD_LENGTH);

  const key = crypto.pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    salt,
    iterations,
    KEY_LENGTH,
    'sha256',
  );

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupError(
      'auth_failed',
      'Failed to decrypt backup: wrong password or tampered .sanctumbak file.',
    );
  } finally {
    key.fill(0);
  }
}

/**
 * Export Sanctum Desktop state (`sanctum.db` via `VACUUM INTO` + `bots/<botId>/files/**`)
 * into an encrypted, authenticated `.sanctumbak` file.
 * Secrets (`secrets` and `bot_secret_grants`) are excluded by default unless `includeSecrets: true`.
 */
export function exportBackup(options: ExportBackupOptions): ExportBackupResult {
  validatePasswordForExport(options.password);

  const includeSecrets = options.includeSecrets === true;
  const iterations = options.kdfIterations ?? DEFAULT_KDF_ITERATIONS;
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_ALLOWED_KDF_ITERATIONS ||
    iterations > MAX_ALLOWED_KDF_ITERATIONS
  ) {
    throw new BackupError('invalid_format', `Invalid kdfIterations value: ${String(iterations)}.`);
  }

  const dataDir = path.resolve(options.dataDir);
  const dbPath = path.join(dataDir, 'sanctum.db');
  if (!options.db && !fs.existsSync(dbPath)) {
    throw new BackupError('source_missing', `Source database not found at "${dbPath}".`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-bak-'));
  let openedLocally: Database.Database | null = null;

  try {
    const sourceDb = options.db ?? (openedLocally = new Database(dbPath, { readonly: true }));
    const snapshotDbPath = path.join(tempDir, 'sanctum.db');
    const escapedSnapshotPath = snapshotDbPath.replace(/'/g, "''");

    // Clean, consistent single-file snapshot of the live SQLite database.
    sourceDb.exec(`VACUUM INTO '${escapedSnapshotPath}'`);

    // Inspect migrations and strip secrets unless explicitly opted in.
    const snapDb = new Database(snapshotDbPath);
    let schemaMigrations: string[] = [];
    try {
      snapDb.pragma('foreign_keys = ON');
      const hasMigrationsTable = snapDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
        .get() as { name: string } | undefined;
      if (hasMigrationsTable) {
        const rows = snapDb
          .prepare('SELECT id FROM schema_migrations ORDER BY id ASC')
          .all() as Array<{ id: string }>;
        schemaMigrations = rows.map((r) => r.id);
      }

      if (!includeSecrets) {
        const hasGrants = snapDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bot_secret_grants'")
          .get();
        if (hasGrants) {
          snapDb.exec('DELETE FROM bot_secret_grants');
        }
        const hasSecrets = snapDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'secrets'")
          .get();
        if (hasSecrets) {
          snapDb.exec('DELETE FROM secrets');
        }
        // Reclaim freed pages so deleted secret ciphertext does not linger in the snapshot file.
        snapDb.exec('VACUUM');
      }

      const hasVoiceProfiles = snapDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'voice_profiles'")
        .get();
      if (hasVoiceProfiles) {
        const deleted = snapDb
          .prepare('DELETE FROM voice_profiles WHERE include_in_backup = 0')
          .run();
        if (deleted.changes > 0) {
          snapDb.exec('VACUUM');
        }
      }
    } finally {
      snapDb.close();
    }

    const collected: CollectedFile[] = [
      {
        archivePath: 'sanctum.db',
        data: fs.readFileSync(snapshotDbPath),
      },
    ];

    // Collect bots/<botId>/files/** (excluding container OS images, checkpoints, symlinks).
    const botsRoot = path.join(dataDir, 'bots');
    if (fs.existsSync(botsRoot) && !fs.lstatSync(botsRoot).isSymbolicLink()) {
      const botDirs = fs
        .readdirSync(botsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const botDir of botDirs) {
        const botFullPath = path.join(botsRoot, botDir.name);
        if (fs.lstatSync(botFullPath).isSymbolicLink()) continue;
        const filesDir = path.join(botFullPath, 'files');
        walkBotFiles(filesDir, `bots/${botDir.name}/files`, collected);
      }
    }

    const fileEntries: BackupFileEntry[] = collected.map((f) => ({
      path: f.archivePath,
      size: f.data.length,
      sha256: sha256Hex(f.data),
    }));

    const manifest: BackupManifest = {
      formatVersion: 1,
      schemaMigrations,
      createdAt: new Date().toISOString(),
      includesSecrets: includeSecrets,
      files: fileEntries,
    };

    const rawPayload = packArchivePayload(
      manifest,
      collected.map((f) => f.data),
    );
    const compressedPayload = zlib.gzipSync(rawPayload, { level: 6 });
    const encryptedEnvelope = encryptBackupEnvelope(compressedPayload, options.password, iterations);

    const outputPath = path.resolve(options.outputPath);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, encryptedEnvelope);

    return {
      outputPath,
      manifest,
      bytesWritten: encryptedEnvelope.length,
    };
  } finally {
    if (openedLocally) {
      openedLocally.close();
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Decrypt, authenticate, validate, and restore a `.sanctumbak` archive into `targetDataDir`.
 * Fails closed on wrong password, any 1-byte tamper, path traversal, or checksum mismatch.
 */
export function restoreBackup(options: RestoreBackupOptions): RestoreBackupResult {
  const backupPath = path.resolve(options.backupPath);
  if (!fs.existsSync(backupPath)) {
    throw new BackupError('source_missing', `Backup file not found at "${backupPath}".`);
  }

  const targetDataDir = path.resolve(options.targetDataDir);
  const existingDbPath = path.join(targetDataDir, 'sanctum.db');
  if (fs.existsSync(existingDbPath) && options.overwrite !== true) {
    throw new BackupError(
      'io_error',
      `Target directory already contains sanctum.db; pass overwrite: true to replace it.`,
    );
  }

  const envelope = fs.readFileSync(backupPath);
  const compressedPayload = decryptBackupEnvelope(envelope, options.password);

  let rawPayload: Buffer;
  try {
    rawPayload = zlib.gunzipSync(compressedPayload);
  } catch {
    throw new BackupError('invalid_format', 'Failed to decompress decrypted backup payload.');
  }

  // Validate manifest, every file path, and every SHA-256 checksum BEFORE touching disk.
  const { manifest, files } = unpackArchivePayload(rawPayload);

  // Pre-resolve and validate all destination paths + symlink safety.
  const writePlan: Array<{ archivePath: string; destPath: string; data: Buffer }> = [];
  for (const [archivePath, data] of files.entries()) {
    const destPath = resolveConfinedPath(targetDataDir, archivePath);
    assertNoSymlinkAlongPath(targetDataDir, destPath);
    writePlan.push({ archivePath, destPath, data });
  }

  fs.mkdirSync(targetDataDir, { recursive: true });

  // Clean up any stale WAL/SHM sidecar files before replacing sanctum.db.
  for (const sidecar of ['sanctum.db-wal', 'sanctum.db-shm']) {
    const sidecarPath = path.join(targetDataDir, sidecar);
    if (fs.existsSync(sidecarPath)) {
      fs.rmSync(sidecarPath, { force: true });
    }
  }

  for (const item of writePlan) {
    fs.mkdirSync(path.dirname(item.destPath), { recursive: true });
    fs.writeFileSync(item.destPath, item.data);
  }

  return {
    targetDataDir,
    manifest,
    restoredFiles: writePlan.map((w) => w.archivePath),
  };
}
