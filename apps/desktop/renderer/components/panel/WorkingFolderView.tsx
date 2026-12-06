import { useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { Bot, WorkingFolderMode } from '@sanctum/contracts';

interface WorkingFolderViewProps {
  readonly bot: Bot;
  readonly onSaveWorkingFolder: (mode: WorkingFolderMode, folderPath?: string | null) => Promise<void>;
}

export function WorkingFolderView({ bot, onSaveWorkingFolder }: WorkingFolderViewProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isPrivate = bot.workingFolderMode !== 'custom';

  const handleSetPrivate = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSaveWorkingFolder('private', null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update working folder.');
    } finally {
      setBusy(false);
    }
  };

  const handleChooseFolder = async () => {
    if (!window.sanctum) return;
    setBusy(true);
    setError(null);
    try {
      const picked = await window.sanctum.pickFolder();
      if (picked.canceled || !picked.folderPath) {
        return;
      }
      await onSaveWorkingFolder('custom', picked.folderPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not set working folder.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-working-folder">
      <div className="panel-section-label">Working folder</div>
      <div className="panel-card">
        <label className="panel-row clickable" data-testid="working-folder-private-option">
          <div className="panel-row-main">
            <div className="row-title">Private</div>
            <div className="row-sub">
              Uses this bot&apos;s isolated private folder inside Sanctum.
            </div>
          </div>
          <input
            type="radio"
            name="working-folder-mode"
            checked={isPrivate}
            disabled={busy}
            onChange={() => void handleSetPrivate()}
          />
        </label>

        <div className="panel-row" data-testid="working-folder-custom-option">
          <div className="panel-row-main">
            <div className="row-title">Choose folder</div>
            <div className="row-sub row-truncate" data-testid="working-folder-path">
              {!isPrivate && bot.workingFolderPath
                ? bot.workingFolderPath
                : 'Pick one folder on your computer for this bot to work in.'}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            data-testid="working-folder-choose-btn"
            disabled={busy}
            onClick={() => void handleChooseFolder()}
          >
            <FolderOpen size={14} strokeWidth={1.6} />
            <span>{!isPrivate && bot.workingFolderPath ? 'Change' : 'Choose'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      <div className="panel-hint">
        Each bot can access at most one working folder. Sensitive system and home directories are blocked.
      </div>
    </div>
  );
}
