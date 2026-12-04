import { useState, type FormEvent } from 'react';
import { Archive, RotateCcw } from 'lucide-react';

const MIN_PASSWORD_LEN = 12;

export function BackupTab() {
  // Export state
  const [outputPath, setOutputPath] = useState('');
  const [exportPassword, setExportPassword] = useState('');
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSuccess, setExportSuccess] = useState<string | null>(null);

  // Restore state
  const [backupPath, setBackupPath] = useState('');
  const [targetDataDir, setTargetDataDir] = useState('');
  const [restorePassword, setRestorePassword] = useState('');
  const [overwrite, setOverwrite] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreSuccess, setRestoreSuccess] = useState<string | null>(null);

  const exportPasswordTooShort = exportPassword.length < MIN_PASSWORD_LEN;

  const handleExport = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.sanctum) return;
    setExportError(null);
    setExportSuccess(null);

    if (!outputPath.trim()) {
      setExportError('Choose a destination file path ending in .sanctumbak.');
      return;
    }
    if (exportPassword.length < MIN_PASSWORD_LEN) {
      setExportError(
        `Backup password must be at least ${MIN_PASSWORD_LEN} characters long (currently ${exportPassword.length}).`,
      );
      return;
    }

    const passwordToSend = exportPassword;
    setExporting(true);
    try {
      const res = await window.sanctum.exportBackup({
        outputPath: outputPath.trim(),
        password: passwordToSend,
        includeSecrets,
      });
      if (!res.ok) {
        setExportError(res.data.message || 'Could not export backup.');
        return;
      }
      setExportPassword('');
      setExportSuccess(
        `Encrypted backup saved to ${res.data.outputPath ?? outputPath.trim()} (${res.data.fileCount ?? 1} file(s), secrets ${res.data.includeSecrets ? 'included' : 'excluded'}).`,
      );
    } catch {
      setExportError('Could not export backup.');
    } finally {
      setExporting(false);
    }
  };

  const handleRestore = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.sanctum) return;
    setRestoreError(null);
    setRestoreSuccess(null);

    if (!backupPath.trim() || !restorePassword) {
      setRestoreError('Backup file path and password are required.');
      return;
    }

    const passwordToSend = restorePassword;
    setRestoring(true);
    try {
      const res = await window.sanctum.restoreBackup({
        backupPath: backupPath.trim(),
        ...(targetDataDir.trim() ? { targetDataDir: targetDataDir.trim() } : {}),
        password: passwordToSend,
        overwrite,
      });
      if (!res.ok) {
        setRestoreError(res.data.message || 'Could not restore backup. Check your password.');
        return;
      }
      setRestorePassword('');
      setRestoreSuccess(
        `Restored ${res.data.restoredFiles?.length ?? 0} file(s) into ${res.data.targetDataDir ?? targetDataDir.trim()}.`,
      );
    } catch {
      setRestoreError('Could not restore backup.');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }} data-testid="tab-backup">
      <div className="settings-section">
        <div className="settings-section-label">Export encrypted backup (.sanctumbak)</div>
        <form
          className="settings-form-box"
          data-testid="backup-export-form"
          onSubmit={(e) => void handleExport(e)}
        >
          <div className="settings-row-sub">
            Exports your SQLite database and bot files into a single AES-256-GCM encrypted archive.
            Container OS images are excluded to keep backups small.
          </div>

          <div className="form-field">
            <label htmlFor="backup-output-path" className="form-label">
              Destination file path
            </label>
            <input
              id="backup-output-path"
              data-testid="backup-export-path"
              className="form-input"
              placeholder="C:\Users\You\Documents\sanctum-backup.sanctumbak"
              value={outputPath}
              onChange={(e) => setOutputPath(e.target.value)}
              required
            />
          </div>

          <div className="form-field">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <label htmlFor="backup-export-password" className="form-label">
                Encryption password (minimum 12 characters)
              </label>
              <span
                data-testid="backup-password-counter"
                style={{
                  fontSize: 12,
                  fontWeight: 500,
                  color:
                    exportPassword.length === 0
                      ? 'var(--text-muted)'
                      : exportPasswordTooShort
                        ? 'var(--status-danger)'
                        : 'var(--status-success)',
                }}
              >
                {exportPassword.length} / {MIN_PASSWORD_LEN}+ chars
              </span>
            </div>
            <input
              id="backup-export-password"
              data-testid="backup-export-password"
              type="password"
              autoComplete="new-password"
              className="form-input"
              placeholder="At least 12 characters"
              value={exportPassword}
              onChange={(e) => {
                setExportPassword(e.target.value);
                if (exportError) setExportError(null);
              }}
            />
          </div>

          <label className="settings-checkbox-row">
            <input
              type="checkbox"
              data-testid="backup-include-secrets"
              checked={includeSecrets}
              onChange={(e) => setIncludeSecrets(e.target.checked)}
            />
            <span>Include saved secrets (off by default)</span>
          </label>

          {includeSecrets && (
            <div className="settings-notice warn" data-testid="backup-secrets-warning">
              Warning: Including secrets bundles your encrypted secret entries inside this archive.
              Store the .sanctumbak file and its password safely.
            </div>
          )}

          {exportError && (
            <div className="settings-notice danger" role="alert" data-testid="backup-export-error">
              {exportError}
            </div>
          )}
          {exportSuccess && (
            <div className="settings-notice success" data-testid="backup-export-success">
              {exportSuccess}
            </div>
          )}

          <div className="modal-footer">
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="backup-export-btn"
              disabled={exporting}
            >
              <Archive size={14} strokeWidth={1.8} />
              <span>{exporting ? 'Encrypting...' : 'Export backup'}</span>
            </button>
          </div>
        </form>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Restore from backup (.sanctumbak)</div>
        <form
          className="settings-form-box"
          data-testid="backup-restore-form"
          onSubmit={(e) => void handleRestore(e)}
        >
          <div className="form-field">
            <label htmlFor="backup-restore-path" className="form-label">
              Backup archive path
            </label>
            <input
              id="backup-restore-path"
              data-testid="backup-restore-path"
              className="form-input"
              placeholder="C:\Users\You\Documents\sanctum-backup.sanctumbak"
              value={backupPath}
              onChange={(e) => setBackupPath(e.target.value)}
              required
            />
          </div>

          <div className="form-field">
            <label htmlFor="backup-restore-target" className="form-label">
              Target data directory
            </label>
            <input
              id="backup-restore-target"
              data-testid="backup-restore-target"
              className="form-input"
              placeholder="Leave blank for current data directory, or enter a clean folder"
              value={targetDataDir}
              onChange={(e) => setTargetDataDir(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label htmlFor="backup-restore-password" className="form-label">
              Backup password
            </label>
            <input
              id="backup-restore-password"
              data-testid="backup-restore-password"
              type="password"
              autoComplete="current-password"
              className="form-input"
              placeholder="Enter backup password"
              value={restorePassword}
              onChange={(e) => setRestorePassword(e.target.value)}
              required
            />
          </div>

          <label className="settings-checkbox-row">
            <input
              type="checkbox"
              data-testid="backup-restore-overwrite"
              checked={overwrite}
              onChange={(e) => setOverwrite(e.target.checked)}
            />
            <span>Allow overwriting files in target directory</span>
          </label>

          {restoreError && (
            <div className="settings-notice danger" role="alert" data-testid="backup-restore-error">
              {restoreError}
            </div>
          )}
          {restoreSuccess && (
            <div className="settings-notice success" data-testid="backup-restore-success">
              {restoreSuccess}
            </div>
          )}

          <div className="modal-footer">
            <button
              type="submit"
              className="btn btn-neutral"
              data-testid="backup-restore-btn"
              disabled={restoring}
            >
              <RotateCcw size={14} strokeWidth={1.8} />
              <span>{restoring ? 'Restoring...' : 'Restore backup'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
