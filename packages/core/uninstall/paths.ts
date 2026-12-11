import fs from 'node:fs';
import path from 'node:path';
import {
  SANCTUM_DATA_DIR_NAME,
  SANCTUM_LEGACY_DATA_DIR_NAME,
} from '@sanctum/contracts';

/**
 * Path-safety guards for the uninstall engine.
 *
 * These are deliberately conservative: a false "unsafe" only makes the engine
 * keep an item and report it, while a false "safe" could delete user data.
 */

export interface PathSafetyOptions {
  readonly platform?: NodeJS.Platform;
  readonly userProfile?: string;
  readonly windowsDir?: string;
  readonly programFiles?: readonly string[];
  readonly allowedRoots?: readonly string[];
}

export interface PathSafetyResult {
  readonly safe: boolean;
  readonly reason?: string;
}

const WINDOWS_DRIVE_ROOT = /^[a-z]:\\?$/i;

function normalizeForCompare(input: string, platform: NodeJS.Platform): string {
  const withoutTrailing = input.replace(/[\\/]+$/, '');
  const normalized = platform === 'win32' ? withoutTrailing.replace(/\//g, '\\') : withoutTrailing;
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isUncOrDevicePath(input: string): boolean {
  const trimmed = input.trim();
  return (
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('\\\\?\\') ||
    trimmed.startsWith('\\\\.\\')
  );
}

export function isAbsolutePath(input: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    return /^[a-z]:[\\/]/i.test(input) || isUncOrDevicePath(input);
  }
  return input.startsWith('/');
}

/**
 * True when `child` is `parent` itself or lives inside `parent`.
 * Comparison is case-insensitive on Windows and separator-boundary aware.
 */
export function isPathWithin(
  child: string,
  parent: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const c = normalizeForCompare(child, platform);
  const p = normalizeForCompare(parent, platform);
  if (!c || !p) return false;
  if (c === p) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  return c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`);
}

function forbiddenWindowsRoots(options: PathSafetyOptions): string[] {
  const platform = options.platform ?? process.platform;
  const userProfile = options.userProfile ?? process.env.USERPROFILE ?? '';
  const windowsDir = options.windowsDir ?? process.env.SystemRoot ?? 'C:\\Windows';
  const programFiles = options.programFiles ?? [
    process.env.ProgramFiles ?? 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
  ];

  const roots = new Set<string>();
  roots.add(windowsDir);
  roots.add(path.win32.join(windowsDir, 'System32'));
  roots.add(path.win32.join(windowsDir, 'SysWOW64'));
  roots.add('C:\\ProgramData');
  roots.add('C:\\Users');
  for (const dir of programFiles) {
    if (dir) roots.add(dir);
  }
  if (userProfile) {
    roots.add(userProfile);
    roots.add(path.win32.join(userProfile, 'AppData'));
    roots.add(path.win32.join(userProfile, 'AppData', 'Local'));
    roots.add(path.win32.join(userProfile, 'AppData', 'Roaming'));
    roots.add(path.win32.join(userProfile, 'AppData', 'Local', 'Programs'));
    roots.add(path.win32.join(userProfile, 'Documents'));
    roots.add(path.win32.join(userProfile, 'Desktop'));
  }
  if (platform !== 'win32') {
    roots.clear();
  }
  return [...roots];
}

/**
 * Rejects paths the uninstaller must never delete, regardless of what the
 * ledger or the user selected: OS roots, Program Files, the user-profile shell
 * roots, UNC/device paths, drive roots, and relative paths.
 */
export function checkPathSafety(
  input: string,
  options: PathSafetyOptions = {},
): PathSafetyResult {
  const platform = options.platform ?? process.platform;
  const raw = (input ?? '').trim();
  if (!raw) {
    return { safe: false, reason: 'empty path' };
  }
  if (raw.includes('\0')) {
    return { safe: false, reason: 'path contains a null byte' };
  }
  // Explicit `..` segments are never allowed, even under an allowed root:
  // containment is string-prefix based, so `<root>\..\..\evil` would match a
  // root prefix while resolving outside of it at delete time.
  if (raw.split(/[\\/]+/).some((segment) => segment === '..')) {
    return { safe: false, reason: 'path contains a traversal segment' };
  }
  if (isUncOrDevicePath(raw)) {
    return { safe: false, reason: 'UNC or device path' };
  }
  if (!isAbsolutePath(raw, platform)) {
    return { safe: false, reason: 'path is not absolute' };
  }

  const normalized = normalizeForCompare(raw, platform);

  if (platform === 'win32') {
    if (WINDOWS_DRIVE_ROOT.test(normalized)) {
      return { safe: false, reason: 'drive root' };
    }
    for (const root of forbiddenWindowsRoots(options)) {
      const normalizedRoot = normalizeForCompare(root, platform);
      if (!normalizedRoot) continue;
      if (normalized === normalizedRoot) {
        return { safe: false, reason: `protected location: ${root}` };
      }
      if (platform === 'win32' && normalizedRoot === 'c:\\users') {
        // A profile root directly below C:\Users (e.g. C:\Users\me) is protected;
        // deeper paths are judged by allowedRoots.
        if (isPathWithin(raw, root, platform) && path.win32.dirname(raw) === root) {
          return { safe: false, reason: 'user profile root' };
        }
        continue;
      }
      if (
        normalizedRoot.endsWith('\\windows') ||
        normalizedRoot.endsWith('\\system32') ||
        normalizedRoot.endsWith('\\syswow64') ||
        normalizedRoot.endsWith('\\program files') ||
        normalizedRoot.endsWith('\\program files (x86)')
      ) {
        if (isPathWithin(raw, root, platform)) {
          return { safe: false, reason: `protected location: ${root}` };
        }
      }
    }
  } else {
    const protectedRoots = ['/', '/usr', '/etc', '/bin', '/sbin', '/var', '/System', '/Library'];
    for (const root of protectedRoots) {
      if (normalized === normalizeForCompare(root, platform) || isPathWithin(raw, root, platform)) {
        return { safe: false, reason: `protected location: ${root}` };
      }
    }
  }

  if (options.allowedRoots && options.allowedRoots.length > 0) {
    const inside = options.allowedRoots.some((root) => isPathWithin(raw, root, platform));
    if (!inside) {
      return { safe: false, reason: 'path is outside the approved Sanctum roots' };
    }
  }

  return { safe: true };
}

export function assertSafeDeletePath(input: string, options: PathSafetyOptions = {}): string {
  const result = checkPathSafety(input, options);
  if (!result.safe) {
    throw new Error(`Refusing to delete "${input}": ${result.reason ?? 'unsafe path'}`);
  }
  return path.normalize(input);
}

/** Reparse points/symlinks must never be followed for deletion. */
export function isReparsePointSync(targetPath: string): boolean {
  try {
    const stat = fs.lstatSync(targetPath);
    return stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Directory size in bytes (best effort; never follows reparse points). */
export function directorySizeBytes(targetPath: string): number {
  let total = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let entries: fs.Dirent[];
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) continue;
      if (!stat.isDirectory()) {
        total += stat.size;
        continue;
      }
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      stack.push(path.join(current, entry.name));
    }
  }
  return total;
}

/** `%APPDATA%\.sanctum` — the single Sanctum data root. */
export function sanctumDataRoot(appDataDir: string): string {
  return path.join(appDataDir, SANCTUM_DATA_DIR_NAME);
}

/** `%APPDATA%\SanctumDesktop` — pre-consolidation data root (migration source). */
export function sanctumLegacyDataRoot(appDataDir: string): string {
  return path.join(appDataDir, SANCTUM_LEGACY_DATA_DIR_NAME);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface LegacyMigrationResult {
  readonly migrated: boolean;
  readonly from: string;
  readonly to: string;
  /** Why migration did not run (absent reader output for tests/logs). */
  readonly reason?: string;
}

/**
 * One-time consolidation: move `%APPDATA%\SanctumDesktop` to
 * `%APPDATA%\.sanctum` when the legacy folder holds a database and the new
 * root does not yet. Refuses while the legacy daemon is alive (its SQLite
 * WAL must never be moved under a running process); the next launch after
 * the old daemon exits retries. Idempotent and best-effort: never throws.
 * The Electron main process carries a minimal duplicate of this logic (it
 * deliberately does not import core), so keep the two in sync.
 */
export function migrateLegacyDataDir(appDataDir: string): LegacyMigrationResult {
  const from = sanctumLegacyDataRoot(appDataDir);
  const to = sanctumDataRoot(appDataDir);
  try {
    if (!fs.existsSync(path.join(from, 'sanctum.db'))) {
      return { migrated: false, from, to, reason: 'no legacy database' };
    }
    if (fs.existsSync(path.join(to, 'sanctum.db'))) {
      return { migrated: false, from, to, reason: 'new data root already has a database' };
    }
    try {
      const runtime = JSON.parse(fs.readFileSync(path.join(from, 'runtime.json'), 'utf8')) as {
        pid?: unknown;
      };
      if (typeof runtime.pid === 'number' && isProcessAlive(runtime.pid)) {
        return { migrated: false, from, to, reason: 'legacy daemon is still running' };
      }
    } catch {
      // No readable runtime.json: no live daemon to protect.
    }
    if (!fs.existsSync(to)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
      return { migrated: true, from, to };
    }
    // New root exists (e.g. install-id only): move entries that do not clash.
    for (const entry of fs.readdirSync(from)) {
      const src = path.join(from, entry);
      const dst = path.join(to, entry);
      if (!fs.existsSync(dst)) fs.renameSync(src, dst);
    }
    try {
      fs.rmdirSync(from);
    } catch {
      // Legacy folder still holds clashed entries; the scanner reports it (B13).
    }
    return { migrated: true, from, to };
  } catch (err) {
    return {
      migrated: false,
      from,
      to,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function pathSizeBytes(targetPath: string | null | undefined): number | null {
  if (!targetPath) return null;
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) return null;
    if (stat.isDirectory()) return directorySizeBytes(targetPath);
    return stat.size;
  } catch {
    return null;
  }
}
