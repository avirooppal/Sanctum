import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StorageError } from '../storage/index.js';
import type { HostFolderSandbox } from './folder-sandbox.js';

export interface FileCheckpointMetadata {
  readonly id: string;
  readonly botId: string;
  readonly relativePath: string;
  readonly scope?: 'bot_files' | 'host_folder';
  readonly targetAbsolutePath?: string;
  readonly existed: boolean;
  readonly originalSha256: string | null;
  readonly reason?: string;
  readonly createdAt: string;
}

export interface RewindResult {
  readonly checkpoint: FileCheckpointMetadata;
  readonly restoredPath: string;
  readonly deletedNewFile: boolean;
}

function sanitizeBotIdSegment(botId: string): string {
  const cleaned = botId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleaned) throw new StorageError('validation_error', 'Invalid botId.');
  return cleaned;
}

/**
 * Generates a deterministic unified diff between two UTF-8 strings using LCS line diffing.
 */
export function generateUnifiedDiff(
  filePath: string,
  beforeText: string,
  afterText: string,
): string {
  const normalizedPath = filePath.replace(/\\/g, '/');
  if (beforeText === afterText) {
    return '';
  }

  const a = beforeText === '' ? [] : beforeText.replace(/\r\n?/g, '\n').split('\n');
  const b = afterText === '' ? [] : afterText.replace(/\r\n?/g, '\n').split('\n');

  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i]![j] = (dp[i + 1]?.[j + 1] ?? 0) + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
      }
    }
  }

  const ops: Array<{ type: ' ' | '-' | '+'; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', line: a[i]! });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      ops.push({ type: '-', line: a[i]! });
      i += 1;
    } else {
      ops.push({ type: '+', line: b[j]! });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: '-', line: a[i]! });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: '+', line: b[j]! });
    j += 1;
  }

  const oldStart = m === 0 ? 0 : 1;
  const newStart = n === 0 ? 0 : 1;
  const header = [
    `--- a/${normalizedPath}`,
    `+++ b/${normalizedPath}`,
    `@@ -${oldStart},${m} +${newStart},${n} @@`,
  ];
  const body = ops.map((op) => `${op.type}${op.line}`);
  return [...header, ...body].join('\n');
}

/**
 * Pre-edit file checkpoint store under `<dataDir>/bots/<botId>/checkpoints/` (REQ-020):
 * - Enforces strict path-traversal containment inside `<dataDir>/bots/<botId>/files/`.
 * - Snapshots exact raw bytes before edits, generates unified diffs, and cleanly rewinds.
 */
export class CheckpointStore {
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
  }

  public getBotFilesDir(botId: string): string {
    return path.join(this.dataDir, 'bots', sanitizeBotIdSegment(botId), 'files');
  }

  public getBotCheckpointsDir(botId: string): string {
    return path.join(this.dataDir, 'bots', sanitizeBotIdSegment(botId), 'checkpoints');
  }

  public resolveContainedFilePath(botId: string, relativePath: string): {
    normalizedRelPath: string;
    absolutePath: string;
  } {
    if (!relativePath || relativePath.includes('\0')) {
      throw new StorageError('validation_error', 'File path must be a non-empty relative path.');
    }
    if (path.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)) {
      throw new StorageError(
        'forbidden',
        `Path traversal rejected: absolute path "${relativePath}" is not permitted.`,
      );
    }

    const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const segments = normalized.split('/');
    if (segments.some((s) => s === '..' || s === '')) {
      throw new StorageError(
        'forbidden',
        `Path traversal rejected: "${relativePath}" escapes bot workspace.`,
      );
    }

    const baseDir = path.resolve(this.getBotFilesDir(botId));
    const targetPath = path.resolve(baseDir, normalized);
    const relCheck = path.relative(baseDir, targetPath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new StorageError(
        'forbidden',
        `Path traversal rejected: "${relativePath}" resolves outside bot workspace.`,
      );
    }

    return {
      normalizedRelPath: relCheck.replace(/\\/g, '/'),
      absolutePath: targetPath,
    };
  }

  public createCheckpoint(
    botId: string,
    relativePath: string,
    reason?: string,
  ): FileCheckpointMetadata {
    const { normalizedRelPath, absolutePath } = this.resolveContainedFilePath(botId, relativePath);
    const cpDir = this.getBotCheckpointsDir(botId);
    fs.mkdirSync(cpDir, { recursive: true });

    const id = `chk_${crypto.randomBytes(8).toString('hex')}`;
    const existed = fs.existsSync(absolutePath) && fs.statSync(absolutePath).isFile();
    let originalSha256: string | null = null;

    if (existed) {
      const rawBytes = fs.readFileSync(absolutePath);
      originalSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
      fs.writeFileSync(path.join(cpDir, `${id}.bak`), rawBytes);
    }

    const meta: FileCheckpointMetadata = {
      id,
      botId,
      relativePath: normalizedRelPath,
      scope: 'bot_files',
      existed,
      originalSha256,
      reason,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(cpDir, `${id}.json`), JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  public createHostCheckpoint(
    botId: string,
    canonicalFilePath: string,
    reason?: string,
  ): FileCheckpointMetadata {
    const cpDir = this.getBotCheckpointsDir(botId);
    fs.mkdirSync(cpDir, { recursive: true });

    const id = `chk_${crypto.randomBytes(8).toString('hex')}`;
    const lstat = (() => {
      try {
        return fs.lstatSync(canonicalFilePath);
      } catch {
        return null;
      }
    })();
    if (lstat?.isSymbolicLink()) {
      throw new StorageError('forbidden', 'Cannot checkpoint a symlink or junction.');
    }

    const existed = Boolean(lstat && lstat.isFile());
    let originalSha256: string | null = null;
    if (existed) {
      const rawBytes = fs.readFileSync(canonicalFilePath);
      originalSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
      fs.writeFileSync(path.join(cpDir, `${id}.bak`), rawBytes);
    }

    const pathHash = crypto.createHash('sha256').update(canonicalFilePath, 'utf8').digest('hex').slice(0, 12);
    const meta: FileCheckpointMetadata = {
      id,
      botId,
      relativePath: `host:${pathHash}:${path.basename(canonicalFilePath)}`,
      scope: 'host_folder',
      targetAbsolutePath: canonicalFilePath,
      existed,
      originalSha256,
      reason,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(cpDir, `${id}.json`), JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  public getCheckpoint(botId: string, checkpointId: string): FileCheckpointMetadata | null {
    const safeId = checkpointId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return null;
    const metaPath = path.join(this.getBotCheckpointsDir(botId), `${safeId}.json`);
    if (!fs.existsSync(metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as FileCheckpointMetadata;
    if (meta.botId !== botId) return null;
    return meta;
  }

  public listCheckpoints(botId: string): FileCheckpointMetadata[] {
    const cpDir = this.getBotCheckpointsDir(botId);
    if (!fs.existsSync(cpDir)) return [];
    const metas: FileCheckpointMetadata[] = [];
    for (const entry of fs.readdirSync(cpDir)) {
      if (!entry.endsWith('.json')) continue;
      try {
        metas.push(
          JSON.parse(fs.readFileSync(path.join(cpDir, entry), 'utf8')) as FileCheckpointMetadata,
        );
      } catch {
        // ignore malformed metadata
      }
    }
    metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return metas;
  }

  public diffAgainstCurrent(botId: string, checkpointId: string): string {
    const meta = this.getCheckpoint(botId, checkpointId);
    if (!meta) {
      throw new StorageError('not_found', `Checkpoint "${checkpointId}" not found.`);
    }
    const absolutePath =
      meta.scope === 'host_folder' && meta.targetAbsolutePath
        ? meta.targetAbsolutePath
        : this.resolveContainedFilePath(botId, meta.relativePath).absolutePath;
    const bakPath = path.join(this.getBotCheckpointsDir(botId), `${meta.id}.bak`);
    const beforeText = meta.existed && fs.existsSync(bakPath) ? fs.readFileSync(bakPath, 'utf8') : '';
    const afterText = fs.existsSync(absolutePath) ? fs.readFileSync(absolutePath, 'utf8') : '';
    return generateUnifiedDiff(meta.relativePath, beforeText, afterText);
  }

  public rewind(
    botId: string,
    checkpointId: string,
    sandbox?: HostFolderSandbox,
  ): RewindResult {
    const meta = this.getCheckpoint(botId, checkpointId);
    if (!meta) {
      throw new StorageError('not_found', `Checkpoint "${checkpointId}" not found.`);
    }

    let absolutePath: string;
    if (meta.scope === 'host_folder' && meta.targetAbsolutePath) {
      absolutePath = sandbox
        ? sandbox.resolveWritableFilePath(botId, meta.targetAbsolutePath)
        : meta.targetAbsolutePath;
    } else {
      absolutePath = this.resolveContainedFilePath(botId, meta.relativePath).absolutePath;
    }

    const bakPath = path.join(this.getBotCheckpointsDir(botId), `${meta.id}.bak`);

    if (!meta.existed) {
      let deletedNewFile = false;
      if (fs.existsSync(absolutePath)) {
        fs.unlinkSync(absolutePath);
        deletedNewFile = true;
      }
      return {
        checkpoint: meta,
        restoredPath: absolutePath,
        deletedNewFile,
      };
    }

    if (!fs.existsSync(bakPath)) {
      throw new StorageError('not_found', `Backup payload missing for checkpoint "${checkpointId}".`);
    }

    const originalBytes = fs.readFileSync(bakPath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, originalBytes);

    return {
      checkpoint: meta,
      restoredPath: absolutePath,
      deletedNewFile: false,
    };
  }

  public rewindById(
    botId: string,
    checkpointId: string,
    sandbox?: HostFolderSandbox,
  ): RewindResult {
    return this.rewind(botId, checkpointId, sandbox);
  }
}
