import { useEffect, useState } from 'react';
import { FolderInput, Lock, RefreshCw, ShieldAlert, Sparkles, Trash2, WifiOff } from 'lucide-react';
import {
  SECURE_WIPE_NOTICE,
  type AppLockMode,
  type AppLockStatus,
  type Bot,
  type ProviderId,
  type UninstallPreview,
} from '@sanctum/contracts';
import type { UpdateCheckResult } from '../../types.js';

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

interface PrivacyUpdatesTabProps {
  readonly offlineMode: boolean;
  readonly defaultProviderId: ProviderId;
  readonly defaultModelId: string;
  readonly onOfflineModeChanged: (enabled: boolean) => void;
  readonly onBotMigrated: (bot: Bot) => void;
  readonly onOpenOnboarding: () => void;
  readonly onDataErased?: () => void;
}

export function PrivacyUpdatesTab({
  offlineMode,
  defaultProviderId,
  defaultModelId,
  onOfflineModeChanged,
  onBotMigrated,
  onOpenOnboarding,
  onDataErased,
}: PrivacyUpdatesTabProps) {
  const [togglingOffline, setTogglingOffline] = useState(false);
  const [offlineError, setOfflineError] = useState<string | null>(null);

  // v2.4 Daemon-enforced App Lock
  const [lockStatus, setLockStatus] = useState<AppLockStatus | null>(null);
  const [lockPassphrase, setLockPassphrase] = useState('');
  const [lockCurrentPassphrase, setLockCurrentPassphrase] = useState('');
  const [lockMode, setLockMode] = useState<AppLockMode>('passphrase');
  const [lockIdleMins, setLockIdleMins] = useState<number>(15);
  const [lockBusy, setLockBusy] = useState(false);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const [lockError, setLockError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.sanctum?.getLockStatus().then((res) => {
      if (!cancelled && res.ok && res.data.status) {
        setLockStatus(res.data.status);
        setLockMode(res.data.status.mode);
        setLockIdleMins(res.data.status.idleTimeoutMinutes);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSaveAppLock = async (nextEnabled: boolean) => {
    if (!window.sanctum?.configureLock || lockBusy) return;
    setLockBusy(true);
    setLockError(null);
    setLockNotice(null);
    try {
      const res = await window.sanctum.configureLock({
        enabled: nextEnabled,
        mode: lockMode,
        idleTimeoutMinutes: lockIdleMins,
        ...(lockPassphrase.trim() ? { passphrase: lockPassphrase } : {}),
        ...(lockCurrentPassphrase.trim() ? { currentPassphrase: lockCurrentPassphrase } : {}),
      });
      if (!res.ok || !res.data.status) {
        setLockError(res.data.message ?? 'Could not update App Lock settings.');
        return;
      }
      setLockStatus(res.data.status);
      setLockPassphrase('');
      setLockCurrentPassphrase('');
      setLockNotice(nextEnabled ? 'App Lock enabled (press Ctrl+L to lock anytime).' : 'App Lock disabled.');
    } catch {
      setLockError('Could not reach local daemon.');
    } finally {
      setLockBusy(false);
    }
  };

  // Legacy Sanctum migration
  const [migrateSourceDir, setMigrateSourceDir] = useState('%APPDATA%\\Sanctum');
  const [migrating, setMigrating] = useState(false);
  const [migrateResult, setMigrateResult] = useState<string | null>(null);
  const [migrateError, setMigrateError] = useState<string | null>(null);

  // Manual updates
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);

  // Erase all data
  const [eraseConfirmOpen, setEraseConfirmOpen] = useState(false);
  const [eraseInput, setEraseInput] = useState('');
  const [erasing, setErasing] = useState(false);
  const [eraseError, setEraseError] = useState<string | null>(null);

  // Full uninstall
  const [uninstallConfirmOpen, setUninstallConfirmOpen] = useState(false);
  const [uninstallPreview, setUninstallPreview] = useState<UninstallPreview | null>(null);
  const [uninstallPreviewLoading, setUninstallPreviewLoading] = useState(false);
  const [uninstallInput, setUninstallInput] = useState('');
  const [uninstalling, setUninstalling] = useState(false);
  const [uninstallError, setUninstallError] = useState<string | null>(null);
  const [uninstallLaunched, setUninstallLaunched] = useState(false);

  const handleToggleOffline = async () => {
    if (!window.sanctum || togglingOffline) return;
    setTogglingOffline(true);
    setOfflineError(null);
    const next = !offlineMode;
    try {
      const res = await window.sanctum.setOfflineMode(next);
      if (!res.ok) {
        setOfflineError(res.data.message || 'Could not change Offline Mode.');
        return;
      }
      onOfflineModeChanged(res.data.offlineMode ?? next);
    } catch {
      setOfflineError('Could not reach the local daemon.');
    } finally {
      setTogglingOffline(false);
    }
  };

  const handleMigrate = async () => {
    if (!window.sanctum || !migrateSourceDir.trim()) return;
    setMigrating(true);
    setMigrateError(null);
    setMigrateResult(null);
    try {
      const res = await window.sanctum.migrateSanctum({
        sourceDir: migrateSourceDir.trim(),
        providerId: defaultProviderId,
        modelId: defaultModelId,
      });
      if (!res.ok || !res.data.bot) {
        setMigrateError(res.data.message || 'Could not import from that Sanctum folder.');
        return;
      }
      setMigrateResult(
        `Imported "${res.data.bot.name}" (${res.data.migratedMemories ?? 0} memories, ${res.data.migratedThreads ?? 0} chats). Source folder left untouched.`,
      );
      onBotMigrated(res.data.bot);
    } catch {
      setMigrateError('Could not complete migration.');
    } finally {
      setMigrating(false);
    }
  };

  const handleCheckUpdates = async () => {
    if (!window.sanctum || checkingUpdates) return;
    setCheckingUpdates(true);
    setUpdateError(null);
    try {
      const res = await window.sanctum.checkForUpdates();
      if (!res.ok) {
        setUpdateError('Could not check for updates.');
        return;
      }
      setUpdateResult(res.data);
    } catch {
      setUpdateError('Could not check for updates.');
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleEraseAll = async () => {
    if (!window.sanctum || erasing || eraseInput.trim() !== 'ERASE') return;
    setErasing(true);
    setEraseError(null);
    try {
      const res = await window.sanctum.eraseAllData('ERASE');
      if (!res.ok) {
        setEraseError(res.data.message || 'Could not erase local data.');
        return;
      }
      setEraseConfirmOpen(false);
      setEraseInput('');
      onDataErased?.();
    } catch {
      setEraseError('Could not reach the local daemon to erase data.');
    } finally {
      setErasing(false);
    }
  };

  const handleOpenUninstall = async () => {
    setUninstallConfirmOpen(true);
    setUninstallInput('');
    setUninstallError(null);
    setUninstallLaunched(false);
    setUninstallPreview(null);
    if (!window.sanctum) return;
    setUninstallPreviewLoading(true);
    try {
      const res = await window.sanctum.getUninstallPreview();
      if (res.ok && res.data.preview) {
        setUninstallPreview(res.data.preview);
      }
    } catch {
      // Non-fatal: still allow user to proceed with clear static summary.
    } finally {
      setUninstallPreviewLoading(false);
    }
  };

  const handleUninstallEverything = async () => {
    if (!window.sanctum || uninstalling || uninstallInput.trim() !== 'UNINSTALL') return;
    setUninstalling(true);
    setUninstallError(null);
    try {
      const res = await window.sanctum.uninstallEverything('UNINSTALL');
      if (!res.ok) {
        setUninstallError(res.data.message || 'Could not start the Sanctum uninstaller.');
        return;
      }
      setUninstallLaunched(true);
    } catch {
      setUninstallError('Could not start the Sanctum uninstaller.');
    } finally {
      setUninstalling(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }} data-testid="tab-privacy">
      <div className="settings-section">
        <div className="settings-section-label">Network privacy</div>
        <div className="settings-group">
          <div className="settings-row">
            <div className="settings-row-info">
              <div
                className="settings-row-title"
                style={{ display: 'flex', alignItems: 'center', gap: 8 }}
              >
                <WifiOff size={15} strokeWidth={1.6} />
                <span>Offline Mode</span>
                {offlineMode && <span className="status-pill warn">Active</span>}
              </div>
              <div className="settings-row-sub">
                Immediately blocks all outbound web, app, and container egress. Local models on
                your PC keep working normally.
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={offlineMode}
              aria-label="Toggle Offline Mode"
              data-testid="offline-mode-toggle"
              className="settings-toggle"
              disabled={togglingOffline}
              onClick={() => void handleToggleOffline()}
            >
              <span className="settings-toggle-thumb" />
            </button>
          </div>
        </div>
        {offlineError && (
          <div className="settings-notice danger" role="alert">
            {offlineError}
          </div>
        )}
      </div>

      <div className="settings-section" data-testid="app-lock-settings">
        <div className="settings-section-label">App Lock (local desktop security)</div>
        <div className="settings-form-box">
          <div className="settings-row" style={{ padding: 0, borderBottom: 'none' }}>
            <div className="settings-row-info">
              <div className="settings-row-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Lock size={15} strokeWidth={1.6} />
                <span>Daemon-enforced App Lock</span>
                {lockStatus?.enabled && <span className="status-pill ok">Enabled</span>}
              </div>
              <div className="settings-row-sub">
                Locks Sanctum locally with scrypt passphrase or Windows Hello (Ctrl+L). While locked, the local daemon blocks all API reads with 423.
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
            {lockStatus?.enabled && (
              <input
                type="password"
                className="text-input"
                placeholder="Current passphrase (required to disable or change)"
                value={lockCurrentPassphrase}
                onChange={(e) => setLockCurrentPassphrase(e.target.value)}
                data-testid="applock-current-pass"
              />
            )}
            <input
              type="password"
              className="text-input"
              placeholder={lockStatus?.enabled ? 'New passphrase (optional, min 6 chars)' : 'Set passphrase (min 6 chars)'}
              value={lockPassphrase}
              onChange={(e) => setLockPassphrase(e.target.value)}
              data-testid="applock-new-pass"
            />
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <label style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                <span>Mode:</span>
                <select
                  className="text-input"
                  style={{ width: 'auto' }}
                  value={lockMode}
                  onChange={(e) => setLockMode(e.target.value as AppLockMode)}
                  data-testid="applock-mode-select"
                >
                  <option value="passphrase">Passphrase</option>
                  {lockStatus?.windowsHelloAvailable && <option value="both">Passphrase + Windows Hello</option>}
                  {lockStatus?.windowsHelloAvailable && <option value="windows_hello">Windows Hello only</option>}
                </select>
              </label>
              <label style={{ fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}>
                <span>Auto-lock:</span>
                <select
                  className="text-input"
                  style={{ width: 'auto' }}
                  value={lockIdleMins}
                  onChange={(e) => setLockIdleMins(Number(e.target.value))}
                  data-testid="applock-idle-select"
                >
                  <option value={0}>Never</option>
                  <option value={5}>5 min</option>
                  <option value={15}>15 min</option>
                  <option value={30}>30 min</option>
                </select>
              </label>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-primary"
                disabled={lockBusy}
                onClick={() => void handleSaveAppLock(true)}
                data-testid="applock-save-btn"
              >
                {lockStatus?.enabled ? 'Update App Lock' : 'Enable App Lock'}
              </button>
              {lockStatus?.enabled && (
                <>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={lockBusy}
                    onClick={() => void window.sanctum?.lockApp().then(() => window.location.reload())}
                    data-testid="applock-lock-now-btn"
                  >
                    Lock now (Ctrl+L)
                  </button>
                  <button
                    type="button"
                    className="btn-danger"
                    disabled={lockBusy}
                    onClick={() => void handleSaveAppLock(false)}
                    data-testid="applock-disable-btn"
                  >
                    Disable
                  </button>
                </>
              )}
            </div>
          </div>
          {lockNotice && <div className="settings-notice ok" style={{ marginTop: 10 }}>{lockNotice}</div>}
          {lockError && <div className="settings-notice danger" role="alert" style={{ marginTop: 10 }}>{lockError}</div>}
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Sanctum data migration</div>
        <div className="settings-form-box">
          <div className="settings-row-sub">
            One-time non-destructive copy from an earlier <code>%APPDATA%\Sanctum\</code> install
            into a default &ldquo;Sanctum&rdquo; bot (permissions reset to{' '}
            <strong>Auto read-only</strong>).
          </div>
          <div className="form-field">
            <label htmlFor="privacy-migrate-dir" className="form-label">
              Source folder path
            </label>
            <input
              id="privacy-migrate-dir"
              data-testid="privacy-migrate-input"
              className="form-input"
              value={migrateSourceDir}
              onChange={(e) => setMigrateSourceDir(e.target.value)}
            />
          </div>
          {migrateError && <div className="settings-notice danger">{migrateError}</div>}
          {migrateResult && <div className="settings-notice success">{migrateResult}</div>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-neutral"
              data-testid="privacy-migrate-btn"
              disabled={migrating || !migrateSourceDir.trim()}
              onClick={() => void handleMigrate()}
            >
              <FolderInput size={14} strokeWidth={1.6} />
              <span>{migrating ? 'Importing...' : 'Import Sanctum data'}</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              data-testid="reopen-onboarding-btn"
              onClick={onOpenOnboarding}
            >
              <Sparkles size={14} strokeWidth={1.6} />
              <span>Run setup wizard</span>
            </button>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Updates (manual only)</div>
        <div className="settings-group">
          <div className="settings-row">
            <div className="settings-row-info">
              <div className="settings-row-title">Sanctum Desktop v0.1.0</div>
              <div className="settings-row-sub">
                Sanctum never checks for updates in the background. Manual checks verify pinned
                release signatures, SHA-256 checksums, and strict SemVer upgrades.
              </div>
            </div>
            <button
              type="button"
              className="btn btn-neutral"
              data-testid="check-updates-btn"
              disabled={checkingUpdates}
              onClick={() => void handleCheckUpdates()}
            >
              <RefreshCw size={14} strokeWidth={1.6} />
              <span>{checkingUpdates ? 'Checking...' : 'Check for updates'}</span>
            </button>
          </div>
        </div>

        {updateError && <div className="settings-notice danger">{updateError}</div>}
        {updateResult && (
          <div
            className={`settings-notice ${updateResult.mode === 'offline' ? 'warn' : 'success'}`}
            data-testid="update-check-result"
            style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}
          >
            <ShieldAlert size={15} strokeWidth={1.6} style={{ flexShrink: 0, marginTop: 2 }} />
            <span>{updateResult.message}</span>
          </div>
        )}
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Danger zone</div>
        <div className="settings-group">
          <div className="settings-row">
            <div className="settings-row-info">
              <div className="settings-row-title">Erase all data</div>
              <div className="settings-row-sub">
                Permanently delete every bot, chat, memory, routine, secret, installed skill,
                custom background, and private bot folder on this PC.
              </div>
            </div>
            {!eraseConfirmOpen && (
              <button
                type="button"
                className="btn btn-danger"
                data-testid="erase-all-open-btn"
                onClick={() => {
                  setEraseConfirmOpen(true);
                  setEraseInput('');
                  setEraseError(null);
                }}
              >
                <Trash2 size={14} strokeWidth={1.6} />
                <span>Erase all data</span>
              </button>
            )}
          </div>
          {eraseConfirmOpen && (
            <div className="settings-form-box" data-testid="erase-all-confirm-box">
              <div className="settings-row-sub">
                This cannot be undone. Type <strong>ERASE</strong> below to confirm deleting all
                local Sanctum data.
              </div>
              <div className="form-field">
                <label htmlFor="erase-all-confirm-input" className="form-label">
                  Confirmation
                </label>
                <input
                  id="erase-all-confirm-input"
                  data-testid="erase-all-confirm-input"
                  className="form-input"
                  placeholder="Type ERASE"
                  value={eraseInput}
                  onChange={(e) => setEraseInput(e.target.value)}
                />
              </div>
              {eraseError && (
                <div className="settings-notice danger" role="alert">
                  {eraseError}
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-danger"
                  data-testid="erase-all-confirm-btn"
                  disabled={erasing || eraseInput.trim() !== 'ERASE'}
                  onClick={() => void handleEraseAll()}
                >
                  <Trash2 size={14} strokeWidth={1.6} />
                  <span>{erasing ? 'Erasing...' : 'Erase everything'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  data-testid="erase-all-cancel-btn"
                  disabled={erasing}
                  onClick={() => {
                    setEraseConfirmOpen(false);
                    setEraseInput('');
                    setEraseError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div className="settings-row">
            <div className="settings-row-info">
              <div className="settings-row-title">Uninstall Sanctum</div>
              <div className="settings-row-sub">
                Completely uninstall Sanctum Desktop and remove its app files, bots, chats,
                memory, vault, containers, images, caches, logs, shortcuts, and Windows entries.
              </div>
            </div>
            {!uninstallConfirmOpen && (
              <button
                type="button"
                className="btn btn-danger"
                data-testid="uninstall-open-btn"
                onClick={() => void handleOpenUninstall()}
              >
                <Trash2 size={14} strokeWidth={1.6} />
                <span>Uninstall Sanctum</span>
              </button>
            )}
          </div>
          {uninstallConfirmOpen && (
            <div className="settings-form-box" data-testid="uninstall-confirm-box">
              <div className="settings-row-sub">
                This will close Sanctum and permanently delete the app and all Sanctum-owned data
                listed below. This cannot be undone.
              </div>
              {uninstallPreviewLoading && (
                <div className="settings-row-sub" data-testid="uninstall-preview-loading">
                  Scanning what Sanctum owns on this PC...
                </div>
              )}
              {uninstallPreview && (
                <div
                  style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                  data-testid="uninstall-preview-list"
                >
                  {uninstallPreview.groups.map((group) => (
                    <div
                      key={group.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 12,
                        fontSize: 13,
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <span>{group.label}</span>
                      <span style={{ fontFamily: 'var(--font-mono)', flexShrink: 0 }}>
                        {formatBytes(group.bytes)}
                      </span>
                    </div>
                  ))}
                  {uninstallPreview.kept.length > 0 && (
                    <div className="settings-row-sub" style={{ marginTop: 4 }}>
                      Kept (yours / pre-existing): {uninstallPreview.kept.length} item
                      {uninstallPreview.kept.length === 1 ? '' : 's'}
                    </div>
                  )}
                </div>
              )}
              <div className="settings-row-sub" style={{ fontSize: 12 }}>
                {uninstallPreview?.secureWipeNotice ?? SECURE_WIPE_NOTICE}
              </div>
              <div className="form-field">
                <label htmlFor="uninstall-confirm-input" className="form-label">
                  Confirmation
                </label>
                <input
                  id="uninstall-confirm-input"
                  data-testid="uninstall-confirm-input"
                  className="form-input"
                  placeholder="Type UNINSTALL"
                  value={uninstallInput}
                  disabled={uninstalling || uninstallLaunched}
                  onChange={(e) => setUninstallInput(e.target.value)}
                />
              </div>
              {uninstallError && (
                <div className="settings-notice danger" role="alert" data-testid="uninstall-error">
                  {uninstallError}
                </div>
              )}
              {uninstallLaunched && (
                <div className="settings-notice success" role="status" data-testid="uninstall-launched">
                  Uninstaller started. Sanctum is closing now and removing everything...
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-danger"
                  data-testid="uninstall-confirm-btn"
                  disabled={uninstalling || uninstallLaunched || uninstallInput.trim() !== 'UNINSTALL'}
                  onClick={() => void handleUninstallEverything()}
                >
                  <Trash2 size={14} strokeWidth={1.6} />
                  <span>
                    {uninstallLaunched
                      ? 'Uninstalling...'
                      : uninstalling
                        ? 'Starting...'
                        : 'Uninstall everything'}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  data-testid="uninstall-cancel-btn"
                  disabled={uninstalling || uninstallLaunched}
                  onClick={() => {
                    setUninstallConfirmOpen(false);
                    setUninstallInput('');
                    setUninstallError(null);
                    setUninstallLaunched(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
