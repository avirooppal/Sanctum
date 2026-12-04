import { useState } from 'react';
import { FolderInput, RefreshCw, ShieldAlert, Sparkles, WifiOff } from 'lucide-react';
import type { Bot, ProviderId } from '@sanctum/contracts';
import type { UpdateCheckResult } from '../../types.js';

interface PrivacyUpdatesTabProps {
  readonly offlineMode: boolean;
  readonly defaultProviderId: ProviderId;
  readonly defaultModelId: string;
  readonly onOfflineModeChanged: (enabled: boolean) => void;
  readonly onBotMigrated: (bot: Bot) => void;
  readonly onOpenOnboarding: () => void;
}

export function PrivacyUpdatesTab({
  offlineMode,
  defaultProviderId,
  defaultModelId,
  onOfflineModeChanged,
  onBotMigrated,
  onOpenOnboarding,
}: PrivacyUpdatesTabProps) {
  const [togglingOffline, setTogglingOffline] = useState(false);
  const [offlineError, setOfflineError] = useState<string | null>(null);

  // Legacy Sanctum migration
  const [migrateSourceDir, setMigrateSourceDir] = useState('%APPDATA%\\Sanctum');
  const [migrating, setMigrating] = useState(false);
  const [migrateResult, setMigrateResult] = useState<string | null>(null);
  const [migrateError, setMigrateError] = useState<string | null>(null);

  // Manual updates
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);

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
    </div>
  );
}
