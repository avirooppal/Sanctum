import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  InstallManifestSchema,
  OwnershipEventSchema,
  SANCTUM_DATA_DIR_NAME,
  SANCTUM_INSTALL_ID_ENV,
  SANCTUM_LEGACY_DATA_DIR_NAME,
  type OwnershipEventDraft,
} from '@sanctum/contracts';

/**
 * Minimal ledger writer for the Electron main process.
 *
 * The daemon owns the full `InstallLedger`; main only records the handful of
 * artifacts it creates itself (login item, Electron profile/caches). It shares
 * the same JSONL file, install id, and schema so the daemon and uninstaller see
 * one ledger.
 */

const INSTALL_ID_FILENAME = 'install-id';
const LEDGER_FILENAME = 'install-ledger.jsonl';

function dataDir(appDataDir: string): string {
  return path.join(appDataDir, SANCTUM_DATA_DIR_NAME);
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

/**
 * One-time consolidation `%APPDATA%\SanctumDesktop` -> `%APPDATA%\.sanctum`.
 * Minimal duplicate of `migrateLegacyDataDir` in `@sanctum/core/uninstall`
 * (main deliberately does not import core; keep the two in sync). Refuses
 * while the legacy daemon is alive; the next launch retries. Never throws.
 */
export function migrateLegacyDesktopDataDir(appDataDir: string): boolean {
  const from = path.join(appDataDir, SANCTUM_LEGACY_DATA_DIR_NAME);
  const to = dataDir(appDataDir);
  try {
    if (!fs.existsSync(path.join(from, 'sanctum.db'))) return false;
    if (fs.existsSync(path.join(to, 'sanctum.db'))) return false;
    try {
      const runtime = JSON.parse(fs.readFileSync(path.join(from, 'runtime.json'), 'utf8')) as {
        pid?: unknown;
      };
      if (typeof runtime.pid === 'number' && isProcessAlive(runtime.pid)) return false;
    } catch {
      // No readable runtime.json: no live daemon to protect.
    }
    if (!fs.existsSync(to)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
      return true;
    }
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
    return true;
  } catch {
    return false;
  }
}

export function resolveDesktopInstallId(appDataDir: string): string {
  migrateLegacyDesktopDataDir(appDataDir);
  const dir = dataDir(appDataDir);
  const idPath = path.join(dir, INSTALL_ID_FILENAME);
  try {
    const existing = fs.readFileSync(idPath, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // First run.
  }
  fs.mkdirSync(dir, { recursive: true });
  const generated = crypto.randomUUID();
  const tempPath = `${idPath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, idPath);
  return generated;
}

const INSTALL_MANIFEST_FILENAME = 'install-manifest.json';

/**
 * T-31: rewrite `install-manifest.json` in the install directory on every
 * launch with the authoritative install id and version.
 *
 * The NSIS installer writes a bootstrap manifest (`installId:
 * "pending-first-run"`); this keeps the scanner's view of the install exact
 * after first run and across upgrades. `installedAt` preserves the original
 * install time. Best effort: never throws into the app lifecycle.
 */
export function writeDesktopInstallManifest(options: {
  readonly appDataDir: string;
  readonly installDir: string;
  readonly version: string;
}): void {
  try {
    const { appDataDir, installDir, version } = options;
    const installId = resolveDesktopInstallId(appDataDir);
    const exePath = process.execPath;

    // Preserve the original install time when a previous manifest exists.
    let installedAt = new Date().toISOString();
    try {
      const previous = JSON.parse(
        fs.readFileSync(path.join(installDir, INSTALL_MANIFEST_FILENAME), 'utf8'),
      ) as { installedAt?: unknown };
      if (typeof previous.installedAt === 'string' && previous.installedAt.trim()) {
        installedAt = previous.installedAt;
      }
    } catch {
      // First authoritative write (or unreadable previous manifest).
    }

    // The NSIS uninstaller is named "Uninstall <Product>.exe"; find it so the
    // manifest stays accurate even if the product name changes.
    let uninstallerPath: string | undefined;
    try {
      const match = fs
        .readdirSync(installDir)
        .find((entry) => /^Uninstall .+\.exe$/i.test(entry));
      if (match) uninstallerPath = path.join(installDir, match);
    } catch {
      // Optional field.
    }

    const manifest = InstallManifestSchema.safeParse({
      v: 1,
      installId,
      // Matches the electron-builder `appId`; the packaged app cannot read it
      // back at runtime, so it is pinned here.
      appId: 'local.sanctum.desktop',
      version,
      installedAt,
      installDir,
      exePath,
      ...(uninstallerPath ? { uninstallerPath } : {}),
    });
    if (!manifest.success) return;

    const target = path.join(installDir, INSTALL_MANIFEST_FILENAME);
    const tempPath = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tempPath, `${JSON.stringify(manifest.data, null, 2)}\n`, 'utf8');
    fs.renameSync(tempPath, target);
  } catch {
    // Best effort: a missing manifest degrades to scan-only inventory.
  }
}

export function recordDesktopOwnership(
  appDataDir: string,
  draft: Omit<OwnershipEventDraft, 'installId'>,
): void {
  const installId = resolveDesktopInstallId(appDataDir);
  process.env[SANCTUM_INSTALL_ID_ENV] = installId;
  const now = new Date();
  const event = OwnershipEventSchema.safeParse({
    v: 1,
    id: `evt_${now.getTime().toString(36)}_${crypto.randomBytes(6).toString('hex')}`,
    at: now.toISOString(),
    installId,
    ...draft,
  });
  if (!event.success) return;

  const ledgerPath = path.join(dataDir(appDataDir), LEDGER_FILENAME);
  const handle = fs.openSync(ledgerPath, 'a');
  try {
    fs.writeFileSync(handle, `${JSON.stringify(event.data)}\n`, 'utf8');
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}
