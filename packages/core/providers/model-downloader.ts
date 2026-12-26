import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GgufModelMetadata, OwnershipRecorder } from '@sanctum/contracts';
import { inspectGgufFile } from './gguf-inspector.js';

/**
 * Verified GGUF Model Artifact Manager.
 *
 * Security & privacy invariants:
 *  - Fails closed immediately when Offline Mode is enabled.
 *  - Enforces strict HTTPS origin allowlist (Hugging Face / LFS CDN only);
 *    blocks redirects to non-allowlisted origins and rejects URL userinfo.
 *  - Verifies streaming SHA-256 digest before activating any downloaded `.gguf`.
 *  - Records Sanctum-downloaded GGUFs with `owner: 'sanctum'` and user-linked
 *    local `.gguf` files with `owner: 'user'` in `InstallLedger` so Uninstall
 *    Sanctum deletes only Sanctum's downloads and never touches user files.
 */

const ALLOWED_MODEL_HOSTS: readonly RegExp[] = [
  /^huggingface\.co$/i,
  /^hf\.co$/i,
  /^cas-bridge\.xethub\.hf\.co$/i,
  /^cdn-lfs(?:-[a-z0-9-]+)?\.hf\.co$/i,
  /^cdn-lfs(?:-[a-z0-9-]+)?\.huggingface\.co$/i,
];

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;

export class ModelArtifactError extends Error {
  public readonly code: string;
  constructor(message: string, code = 'model_artifact_error') {
    super(message);
    this.name = 'ModelArtifactError';
    this.code = code;
  }
}

export function assertAllowedModelDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ModelArtifactError(`Invalid model download URL: ${rawUrl}`, 'invalid_url');
  }
  if (parsed.protocol !== 'https:') {
    throw new ModelArtifactError(
      `Model downloads require https:// (got ${parsed.protocol}).`,
      'insecure_protocol',
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ModelArtifactError('URL credentials/userinfo are not permitted.', 'disallowed_userinfo');
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_MODEL_HOSTS.some((re) => re.test(host))) {
    throw new ModelArtifactError(
      `Model download host "${host}" is not on the allowlisted Hugging Face CDN list.`,
      'disallowed_host',
    );
  }
  return parsed;
}

export interface ManagedGgufEntry {
  readonly id: string;
  readonly filePath: string;
  readonly owner: 'sanctum' | 'user';
  readonly sha256?: string;
  readonly sizeBytes: number;
  readonly metadata: GgufModelMetadata;
}

export interface DownloadModelInput {
  readonly id: string;
  readonly url: string;
  readonly expectedSha256: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { downloadedBytes: number; totalBytes: number }) => void;
}

export interface ModelArtifactManagerOptions {
  readonly dataDir: string;
  readonly isOfflineMode: () => boolean;
  readonly ownershipRecorder?: OwnershipRecorder | null;
  readonly fetchFn?: typeof fetch;
  /** Test-only override to allow loopback HTTP mock servers in unit/integration tests. */
  readonly allowLoopbackForTests?: boolean;
}

export class ModelArtifactManager {
  public readonly modelsDir: string;
  private readonly isOfflineMode: () => boolean;
  private readonly ownershipRecorder: OwnershipRecorder | null;
  private readonly fetchFn: typeof fetch;
  private readonly allowLoopbackForTests: boolean;
  private readonly registry = new Map<string, ManagedGgufEntry>();

  constructor(options: ModelArtifactManagerOptions) {
    this.modelsDir = path.join(options.dataDir, 'models');
    this.isOfflineMode = options.isOfflineMode;
    this.ownershipRecorder = options.ownershipRecorder ?? null;
    this.fetchFn = options.fetchFn ?? fetch;
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    fs.mkdirSync(this.modelsDir, { recursive: true });
  }

  public listRegistered(): ManagedGgufEntry[] {
    return [...this.registry.values()];
  }

  /**
   * Link an existing user-owned `.gguf` anywhere on disk (read-only inspection).
   * Recorded with `owner: 'user'` so Uninstall Sanctum NEVER deletes it.
   */
  public linkUserGguf(id: string, filePath: string): ManagedGgufEntry {
    if (!MODEL_ID_RE.test(id)) {
      throw new ModelArtifactError(`Invalid model id "${id}".`, 'invalid_model_id');
    }
    const resolved = path.resolve(filePath);
    const metadata = inspectGgufFile(resolved);
    const entry: ManagedGgufEntry = {
      id,
      filePath: resolved,
      owner: 'user',
      sizeBytes: metadata.fileSizeBytes,
      metadata,
    };
    this.registry.set(id, entry);
    this.ownershipRecorder?.recordOwnership({
      installId: this.ownershipRecorder.installId,
      action: 'keep',
      kind: 'model',
      owner: 'user',
      path: resolved,
      bytes: metadata.fileSizeBytes,
      verified: true,
      details: { source: 'cortex.link_user_gguf', id },
    });
    return entry;
  }

  /**
   * Download a `.gguf` file with Offline Mode block, allowlisted HTTPS origin check,
   * Range resume, streaming SHA-256 verification, and `InstallLedger` ownership recording.
   */
  public async downloadModel(input: DownloadModelInput): Promise<ManagedGgufEntry> {
    if (this.isOfflineMode()) {
      throw new ModelArtifactError(
        'Offline Mode is active. Disable Offline Mode to download models.',
        'offline_mode_blocked',
      );
    }
    if (!MODEL_ID_RE.test(input.id)) {
      throw new ModelArtifactError(`Invalid model id "${input.id}".`, 'invalid_model_id');
    }
    const expectedHash = input.expectedSha256.trim().toLowerCase();
    if (!SHA256_RE.test(expectedHash)) {
      throw new ModelArtifactError('expectedSha256 must be a 64-character hex digest.', 'invalid_sha256');
    }

    const validateUrl = (u: string): URL => {
      if (this.allowLoopbackForTests && /^https?:\/\/127\.0\.0\.1(?::\d+)?\//.test(u)) {
        return new URL(u);
      }
      return assertAllowedModelDownloadUrl(u);
    };

    let currentUrl = validateUrl(input.url);
    const finalPath = path.join(this.modelsDir, `${input.id}.gguf`);
    const partPath = `${finalPath}.part`;

    let existingBytes = 0;
    if (fs.existsSync(partPath)) {
      existingBytes = fs.statSync(partPath).size;
    }

    let res: Response | null = null;
    for (let redirects = 0; redirects < 5; redirects += 1) {
      const headers: Record<string, string> = {};
      if (existingBytes > 0) {
        headers.range = `bytes=${existingBytes}-`;
      }
      const attempt = await this.fetchFn(currentUrl.toString(), {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: input.signal,
      });
      if (attempt.status >= 300 && attempt.status < 400) {
        const loc = attempt.headers.get('location');
        if (!loc) {
          throw new ModelArtifactError('Redirect response missing Location header.', 'bad_redirect');
        }
        currentUrl = validateUrl(new URL(loc, currentUrl).toString());
        continue;
      }
      res = attempt;
      break;
    }

    if (!res || (!res.ok && res.status !== 206)) {
      throw new ModelArtifactError(
        `Model download failed with HTTP ${res?.status ?? 'network_error'}.`,
        'download_failed',
      );
    }

    // If server ignored Range (200 instead of 206), restart from byte 0
    if (res.status === 200 && existingBytes > 0) {
      existingBytes = 0;
      fs.rmSync(partPath, { force: true });
    }

    const contentLen = Number(res.headers.get('content-length') ?? '0');
    const totalBytes = existingBytes + (Number.isFinite(contentLen) && contentLen > 0 ? contentLen : 0);
    const writeStream = fs.createWriteStream(partPath, { flags: existingBytes > 0 ? 'a' : 'w' });
    let downloadedBytes = existingBytes;

    try {
      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          writeStream.write(chunk);
          downloadedBytes += chunk.length;
          input.onProgress?.({ downloadedBytes, totalBytes });
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        writeStream.write(buf);
        downloadedBytes += buf.length;
        input.onProgress?.({ downloadedBytes, totalBytes });
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        writeStream.end(() => resolve());
        writeStream.on('error', reject);
      });
    }

    // Mandatory full-file SHA-256 verification before activation
    const actualHash = await hashFileSha256(partPath);
    if (actualHash !== expectedHash) {
      fs.rmSync(partPath, { force: true });
      throw new ModelArtifactError(
        `SHA-256 verification failed for "${input.id}" (expected ${expectedHash.slice(0, 12)}…, got ${actualHash.slice(0, 12)}…).`,
        'sha256_mismatch',
      );
    }

    // Validate GGUF header integrity before renaming to final .gguf
    const metadata = inspectGgufFile(partPath);
    fs.renameSync(partPath, finalPath);
    const finalMetadata: GgufModelMetadata = { ...metadata, filePath: finalPath };

    const entry: ManagedGgufEntry = {
      id: input.id,
      filePath: finalPath,
      owner: 'sanctum',
      sha256: actualHash,
      sizeBytes: finalMetadata.fileSizeBytes,
      metadata: finalMetadata,
    };
    this.registry.set(input.id, entry);

    this.ownershipRecorder?.recordOwnership({
      installId: this.ownershipRecorder.installId,
      action: 'create',
      kind: 'model',
      owner: 'sanctum',
      path: finalPath,
      bytes: finalMetadata.fileSizeBytes,
      sha256: actualHash,
      verified: true,
      details: { source: 'cortex.download', id: input.id },
    });

    return entry;
  }

  /**
   * Remove a registered model. Deletes on-disk `.gguf` ONLY when `owner === 'sanctum'`;
   * user-linked files are only unlinked from the registry and NEVER deleted from disk.
   */
  public removeModel(id: string): { removed: boolean; deletedFromDisk: boolean } {
    const entry = this.registry.get(id);
    if (!entry) return { removed: false, deletedFromDisk: false };
    this.registry.delete(id);

    if (entry.owner === 'sanctum' && fs.existsSync(entry.filePath)) {
      fs.rmSync(entry.filePath, { force: true });
      this.ownershipRecorder?.recordOwnership({
        installId: this.ownershipRecorder.installId,
        action: 'delete',
        kind: 'model',
        owner: 'sanctum',
        path: entry.filePath,
        verified: true,
        details: { source: 'cortex.remove', id },
      });
      return { removed: true, deletedFromDisk: true };
    }
    return { removed: true, deletedFromDisk: false };
  }
}

function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}
