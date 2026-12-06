import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Bot, BotFolderGrant } from '@sanctum/contracts';
import { StorageError } from '../storage/index.js';

export interface FolderGrantsReader {
  readonly folders: {
    listByBot(botId: string): BotFolderGrant[];
  };
  readonly bots?: {
    getById(botId: string): Bot | null;
  };
}

export interface HostFolderSandboxOptions {
  readonly dataDir?: string;
}

function normalizeForCompare(p: string): string {
  const cleaned = path.resolve(p);
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function isCanonicalPathInside(parentCanonical: string, targetCanonical: string): boolean {
  const normParent = normalizeForCompare(parentCanonical);
  const normTarget = normalizeForCompare(targetCanonical);
  const rel = path.relative(normParent, normTarget);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../')) {
    return false;
  }
  return !path.isAbsolute(rel);
}

function assertSafeInputString(candidatePath: string): string {
  if (typeof candidatePath !== 'string') {
    throw new StorageError('validation_error', 'Path must be a string.');
  }
  const trimmed = candidatePath.trim();
  if (!trimmed) {
    throw new StorageError('validation_error', 'Path cannot be empty.');
  }
  if (trimmed.includes('\0')) {
    throw new StorageError('forbidden', 'Path containing null bytes is rejected.');
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new StorageError('forbidden', 'UNC and device paths are not permitted.');
  }
  if (/^[a-zA-Z]:(?![\\/])/.test(trimmed)) {
    throw new StorageError('forbidden', 'Drive-relative paths are not permitted.');
  }
  if (process.platform === 'win32') {
    const colonIdx = trimmed.indexOf(':');
    const secondColonIdx = colonIdx !== -1 ? trimmed.indexOf(':', colonIdx + 1) : -1;
    if ((colonIdx !== -1 && colonIdx !== 1) || secondColonIdx !== -1) {
      throw new StorageError('forbidden', 'NTFS Alternate Data Streams and malformed colons are not permitted.');
    }
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes('..')) {
    throw new StorageError(
      'forbidden',
      `Path traversal ("..") is not permitted in "${candidatePath}".`,
    );
  }
  return trimmed;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function sameName(a: string, b: string): boolean {
  return a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0;
}

/**
 * Maps a model-supplied path onto the granted roots (T-20 path-doubling fix).
 * - Absolute paths are used as-is (containment is enforced later by the caller).
 * - `~`, `%USERPROFILE%`, `$HOME` prefixes expand to the user's home directory.
 * - Relative paths whose first segment equals a grant root's basename (case-insensitive)
 *   have that segment stripped, unless a real child with that name exists in the root.
 * - Remaining relative paths resolve against the single root, or against the home dir
 *   when that lands inside exactly one grant.
 * The returned path is a candidate only; every escape check still runs on it.
 */
export function resolveModelPathAgainstGrants(
  roots: readonly string[],
  trimmed: string,
  homeDir: string = os.homedir(),
): string {
  const safe = assertSafeInputString(trimmed);
  const homeMatch = /^(~|%USERPROFILE%|\$HOME|\$env:USERPROFILE)(?=[\\/]|$)/i.exec(safe);
  if (homeMatch) {
    return path.resolve(homeDir, '.' + safe.slice(homeMatch[0].length));
  }
  if (path.isAbsolute(safe)) {
    return path.resolve(safe);
  }
  const segments = safe.split(/[\\/]+/).filter((s) => s && s !== '.');
  const first = segments[0];
  if (first) {
    const named = roots.filter((r) => sameName(path.basename(r), first));
    const literalChild =
      roots.length === 1 ? lstatOrNull(path.join(roots[0]!, first)) : null;
    if (named.length === 1 && !literalChild) {
      return path.resolve(named[0]!, ...segments.slice(1));
    }
  }
  if (roots.length === 1) {
    return path.resolve(roots[0]!, safe);
  }
  const homeCandidate = path.resolve(homeDir, safe);
  const containing = roots.filter((r) => isCanonicalPathInside(r, homeCandidate));
  if (containing.length === 1) {
    return homeCandidate;
  }
  throw new StorageError(
    'forbidden',
    `Relative path cannot be resolved unambiguously when multiple folders are granted; pass an absolute path inside one of: ${roots.join(', ')}.`,
  );
}

/**
 * Enforces strict host-folder containment for file/document superpowers (REQ-030):
 * - Confines every read, list, search, write, edit, rewind, and delete to `bot_folder_grants`.
 * - Resolves canonical paths via `fs.realpathSync`, blocking `..`, null bytes,
 *   ungranted drives/UNC paths, symlinks, and NTFS junctions escaping granted roots.
 */
export class HostFolderSandbox {
  private readonly reader: FolderGrantsReader;
  private readonly dataDir?: string;

  constructor(reader: FolderGrantsReader, options?: HostFolderSandboxOptions) {
    this.reader = reader;
    this.dataDir = options?.dataDir;
  }

  public getPrivateWorkspaceDir(botId: string): string | null {
    if (!this.dataDir) return null;
    const safeBotId = botId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.dataDir, 'workspaces', safeBotId);
  }

  public getGrantedRoots(botId: string): string[] {
    const bot = this.reader.bots?.getById(botId);
    if (bot) {
      if (bot.workingFolderMode === 'custom') {
        if (!bot.workingFolderPath) return [];
        try {
          const real = fs.realpathSync(bot.workingFolderPath);
          return fs.statSync(real).isDirectory() ? [real] : [];
        } catch {
          return [];
        }
      }
      // workingFolderMode === 'private'
      if (this.dataDir) {
        const privateDir = this.getPrivateWorkspaceDir(botId)!;
        fs.mkdirSync(privateDir, { recursive: true });
        try {
          const real = fs.realpathSync(privateDir);
          return fs.statSync(real).isDirectory() ? [real] : [];
        } catch {
          return [];
        }
      }
    }

    const grants = this.reader.folders.listByBot(botId);
    const roots: string[] = [];
    for (const grant of grants) {
      try {
        const real = fs.realpathSync(grant.folderPath);
        if (fs.statSync(real).isDirectory()) {
          roots.push(real);
        }
      } catch {
        // Ignore deleted/inaccessible grant directories
      }
    }
    return roots;
  }

  private resolveCandidateToAbsolute(roots: readonly string[], trimmed: string): string {
    return resolveModelPathAgainstGrants(roots, trimmed);
  }

  private findContainingGrant(roots: readonly string[], canonicalPath: string): string | null {
    for (const root of roots) {
      if (isCanonicalPathInside(root, canonicalPath)) {
        return root;
      }
    }
    return null;
  }

  private assertNoEscapingSymlinksAlongPath(grantRoot: string, targetPath: string): void {
    const rel = path.relative(grantRoot, targetPath);
    if (!rel || rel === '.') return;
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    let current = grantRoot;
    for (const part of parts) {
      current = path.join(current, part);
      const st = lstatOrNull(current);
      if (!st) break;
      if (st.isSymbolicLink()) {
        let resolvedLink: string;
        try {
          resolvedLink = fs.realpathSync(current);
        } catch {
          throw new StorageError(
            'forbidden',
            `Dangling symlink or junction rejected at "${current}".`,
          );
        }
        if (!isCanonicalPathInside(grantRoot, resolvedLink)) {
          throw new StorageError(
            'forbidden',
            `Symlink or NTFS junction at "${current}" escapes granted folder "${grantRoot}".`,
          );
        }
      }
    }
  }

  public resolveExistingPath(
    botId: string,
    candidatePath: string,
  ): { canonicalPath: string; grantRoot: string; isDirectory: boolean } {
    const roots = this.getGrantedRoots(botId);
    if (roots.length === 0) {
      throw new StorageError('forbidden', 'No host folders have been granted to this bot.');
    }

    const trimmed = assertSafeInputString(candidatePath);
    const absCandidate = this.resolveCandidateToAbsolute(roots, trimmed);

    const directLstat = lstatOrNull(absCandidate);
    if (!directLstat) {
      throw new StorageError('not_found', `Path "${candidatePath}" does not exist.`);
    }

    let canonicalPath: string;
    try {
      canonicalPath = fs.realpathSync(absCandidate);
    } catch {
      throw new StorageError(
        'forbidden',
        `Path "${candidatePath}" is a dangling link or cannot be resolved.`,
      );
    }

    const grantRoot = this.findContainingGrant(roots, canonicalPath);
    if (!grantRoot) {
      throw new StorageError(
        'forbidden',
        `Path "${candidatePath}" is outside the bot's granted host folders.`,
      );
    }

    // Verify syntactic path didn't traverse an escaping symlink/junction
    const syntacticGrant = this.findContainingGrant(roots, absCandidate);
    if (syntacticGrant) {
      this.assertNoEscapingSymlinksAlongPath(syntacticGrant, absCandidate);
    }

    if (directLstat.isSymbolicLink()) {
      const targetGrant = this.findContainingGrant(roots, canonicalPath);
      if (!targetGrant) {
        throw new StorageError(
          'forbidden',
          `Symlink or NTFS junction "${candidatePath}" points outside granted folders.`,
        );
      }
    }

    const stat = fs.statSync(canonicalPath);
    return {
      canonicalPath,
      grantRoot,
      isDirectory: stat.isDirectory(),
    };
  }

  public resolveExistingFile(botId: string, candidatePath: string): string {
    const resolved = this.resolveExistingPath(botId, candidatePath);
    if (resolved.isDirectory) {
      throw new StorageError('validation_error', `Path "${candidatePath}" is a directory, not a file.`);
    }
    return resolved.canonicalPath;
  }

  public resolveExistingDir(botId: string, candidatePath?: string): string {
    const roots = this.getGrantedRoots(botId);
    if (roots.length === 0) {
      throw new StorageError('forbidden', 'No host folders have been granted to this bot.');
    }
    if (!candidatePath || !candidatePath.trim()) {
      if (roots.length === 1) {
        return roots[0]!;
      }
      throw new StorageError(
        'validation_error',
        'Multiple folders are granted; specify which folder path to inspect.',
      );
    }
    const resolved = this.resolveExistingPath(botId, candidatePath);
    if (!resolved.isDirectory) {
      throw new StorageError('validation_error', `Path "${candidatePath}" is not a directory.`);
    }
    return resolved.canonicalPath;
  }

  public resolveWritableFilePath(botId: string, candidatePath: string): string {
    const roots = this.getGrantedRoots(botId);
    if (roots.length === 0) {
      throw new StorageError('forbidden', 'No host folders have been granted to this bot.');
    }

    const trimmed = assertSafeInputString(candidatePath);
    const absCandidate = this.resolveCandidateToAbsolute(roots, trimmed);

    // Reject if the leaf itself is a symlink/junction (including dangling)
    const leafLstat = lstatOrNull(absCandidate);
    if (leafLstat?.isSymbolicLink()) {
      let leafReal: string;
      try {
        leafReal = fs.realpathSync(absCandidate);
      } catch {
        throw new StorageError(
          'forbidden',
          `Refusing to write through dangling symlink at "${candidatePath}".`,
        );
      }
      if (!this.findContainingGrant(roots, leafReal)) {
        throw new StorageError(
          'forbidden',
          `Symlink at "${candidatePath}" escapes granted host folders.`,
        );
      }
      throw new StorageError(
        'forbidden',
        `Refusing to write directly to symlink "${candidatePath}".`,
      );
    }
    if (leafLstat?.isDirectory()) {
      throw new StorageError('validation_error', `Path "${candidatePath}" is a directory.`);
    }

    // Walk up until we find the deepest existing ancestor
    let probe = absCandidate;
    const trailingSegments: string[] = [];
    while (true) {
      const st = lstatOrNull(probe);
      if (st) {
        if (st.isSymbolicLink()) {
          let realProbe: string;
          try {
            realProbe = fs.realpathSync(probe);
          } catch {
            throw new StorageError('forbidden', `Dangling symlink at "${probe}" rejected.`);
          }
          if (!this.findContainingGrant(roots, realProbe)) {
            throw new StorageError(
              'forbidden',
              `Symlink or NTFS junction at "${probe}" escapes granted host folders.`,
            );
          }
        }
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new StorageError(
          'forbidden',
          `Path "${candidatePath}" has no existing granted parent directory.`,
        );
      }
      trailingSegments.unshift(path.basename(probe));
      probe = parent;
    }

    let realAncestor: string;
    try {
      realAncestor = fs.realpathSync(probe);
    } catch {
      throw new StorageError('forbidden', `Cannot resolve canonical parent for "${candidatePath}".`);
    }

    const canonicalTarget =
      trailingSegments.length > 0 ? path.join(realAncestor, ...trailingSegments) : realAncestor;

    const grantRoot = this.findContainingGrant(roots, canonicalTarget);
    if (!grantRoot) {
      throw new StorageError(
        'forbidden',
        `Target path "${candidatePath}" resolves outside the bot's granted host folders.`,
      );
    }

    const syntacticGrant = this.findContainingGrant(roots, absCandidate);
    if (syntacticGrant) {
      this.assertNoEscapingSymlinksAlongPath(syntacticGrant, absCandidate);
    }

    return canonicalTarget;
  }
}
