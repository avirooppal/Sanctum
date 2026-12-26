import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OwnershipRecorder } from '@sanctum/contracts';

/**
 * Encrypted NVMe RadixKV Page Cache.
 *
 * Stores content-addressed KV prefix pages under `<dataDir>/kv-cache/` encrypted
 * with AES-256-GCM. Never persists pages marked `secretBearing` or `tainted`.
 * Records the cache directory in `InstallLedger` (`kind: 'cache'`, `owner: 'sanctum'`)
 * so Uninstall Sanctum removes 100% of paged KV blocks.
 */

export interface RadixKvStoreOptions {
  readonly dataDir: string;
  /** 32-byte AES-256 key (typically DPAPI-unwrapped or per-session random). */
  readonly encryptionKey?: Buffer;
  /** Maximum on-disk byte budget before LRU eviction (default: 512 MB). */
  readonly maxBytes?: number;
  readonly ownershipRecorder?: OwnershipRecorder | null;
}

export interface RadixKvPutOptions {
  readonly modelId: string;
  readonly prefixKey: string;
  readonly payload: Buffer;
  readonly tokenCount: number;
  readonly tainted?: boolean;
  readonly secretBearing?: boolean;
}

export interface RadixKvStats {
  readonly pageCount: number;
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly hits: number;
  readonly misses: number;
}

const MAGIC = Buffer.from('SKV1', 'ascii');

export class EncryptedRadixKvStore {
  public readonly cacheDir: string;
  private readonly key: Buffer;
  private readonly maxBytes: number;
  private hits = 0;
  private misses = 0;

  constructor(options: RadixKvStoreOptions) {
    this.cacheDir = path.join(options.dataDir, 'kv-cache');
    this.key =
      options.encryptionKey && options.encryptionKey.length === 32
        ? options.encryptionKey
        : crypto.randomBytes(32);
    this.maxBytes = Math.max(64 * 1024, options.maxBytes ?? 512 * 1024 * 1024);

    fs.mkdirSync(this.cacheDir, { recursive: true });
    options.ownershipRecorder?.recordOwnership({
      installId: options.ownershipRecorder.installId,
      action: 'create',
      kind: 'cache',
      owner: 'sanctum',
      path: this.cacheDir,
      verified: true,
      details: { source: 'cortex.radix_kv' },
    });
  }

  public static pageHash(modelId: string, prefixKey: string): string {
    return crypto
      .createHash('sha256')
      .update(`${modelId}\0${prefixKey}`)
      .digest('hex')
      .slice(0, 32);
  }

  private pagePath(hash: string): string {
    return path.join(this.cacheDir, `${hash}.kvpage`);
  }

  /**
   * Persist an encrypted KV page. Returns false (refuses to persist) if the
   * page carries secrets or untrusted tainted data.
   */
  public put(opts: RadixKvPutOptions): boolean {
    if (opts.secretBearing || opts.tainted) {
      return false;
    }
    const hash = EncryptedRadixKvStore.pageHash(opts.modelId, opts.prefixKey);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const metaHeader = Buffer.alloc(4);
    metaHeader.writeUInt32LE(Math.max(0, Math.floor(opts.tokenCount)), 0);
    const encrypted = Buffer.concat([cipher.update(metaHeader), cipher.update(opts.payload), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const frame = Buffer.concat([MAGIC, iv, authTag, encrypted]);
    const target = this.pagePath(hash);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, frame);
    fs.renameSync(tmp, target);
    this.evictIfOverBudget();
    return true;
  }

  /** Read and authenticate a previously paged KV block. Returns null on miss or tamper. */
  public get(modelId: string, prefixKey: string): { payload: Buffer; tokenCount: number } | null {
    const hash = EncryptedRadixKvStore.pageHash(modelId, prefixKey);
    const target = this.pagePath(hash);
    if (!fs.existsSync(target)) {
      this.misses += 1;
      return null;
    }
    try {
      const frame = fs.readFileSync(target);
      if (frame.length < 4 + 12 + 16 + 4 || !frame.subarray(0, 4).equals(MAGIC)) {
        this.misses += 1;
        return null;
      }
      const iv = frame.subarray(4, 16);
      const authTag = frame.subarray(16, 32);
      const ciphertext = frame.subarray(32);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAuthTag(authTag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const tokenCount = plain.readUInt32LE(0);
      const payload = plain.subarray(4);
      // Touch mtime for LRU ordering
      const now = new Date();
      fs.utimesSync(target, now, now);
      this.hits += 1;
      return { payload, tokenCount };
    } catch {
      this.misses += 1;
      return null;
    }
  }

  public delete(modelId: string, prefixKey: string): boolean {
    const hash = EncryptedRadixKvStore.pageHash(modelId, prefixKey);
    const target = this.pagePath(hash);
    if (!fs.existsSync(target)) return false;
    fs.rmSync(target, { force: true });
    return true;
  }

  public clearAll(): number {
    if (!fs.existsSync(this.cacheDir)) return 0;
    let removed = 0;
    for (const entry of fs.readdirSync(this.cacheDir)) {
      if (entry.endsWith('.kvpage') || entry.endsWith('.tmp')) {
        fs.rmSync(path.join(this.cacheDir, entry), { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  public stats(): RadixKvStats {
    if (!fs.existsSync(this.cacheDir)) {
      return { pageCount: 0, totalBytes: 0, maxBytes: this.maxBytes, hits: this.hits, misses: this.misses };
    }
    let pageCount = 0;
    let totalBytes = 0;
    for (const entry of fs.readdirSync(this.cacheDir)) {
      if (!entry.endsWith('.kvpage')) continue;
      const st = fs.statSync(path.join(this.cacheDir, entry));
      pageCount += 1;
      totalBytes += st.size;
    }
    return { pageCount, totalBytes, maxBytes: this.maxBytes, hits: this.hits, misses: this.misses };
  }

  private evictIfOverBudget(): void {
    const files: Array<{ full: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    for (const entry of fs.readdirSync(this.cacheDir)) {
      if (!entry.endsWith('.kvpage')) continue;
      const full = path.join(this.cacheDir, entry);
      const st = fs.statSync(full);
      files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      total += st.size;
    }
    if (total <= this.maxBytes) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of files) {
      if (total <= this.maxBytes) break;
      fs.rmSync(f.full, { force: true });
      total -= f.size;
    }
  }
}
