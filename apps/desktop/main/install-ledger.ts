import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  OwnershipEventSchema,
  SANCTUM_INSTALL_ID_ENV,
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
  return path.join(appDataDir, 'SanctumDesktop');
}

export function resolveDesktopInstallId(appDataDir: string): string {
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
