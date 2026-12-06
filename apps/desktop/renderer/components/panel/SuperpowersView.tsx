import { useState, type FormEvent } from 'react';
import { FolderOpen, Plus, Trash2 } from 'lucide-react';
import type {
  BotFolderGrant,
  SuperpowerId,
  SuperpowerMode,
  SuperpowerStatus,
} from '@sanctum/contracts';
import { SuperpowersList } from '../SuperpowersList.js';

interface SuperpowersViewProps {
  readonly superpowers: ReadonlyArray<SuperpowerStatus>;
  readonly folders: ReadonlyArray<BotFolderGrant>;
  readonly onSetSuperpower: (powerId: SuperpowerId, mode: SuperpowerMode) => Promise<void>;
  readonly onAddFolder: (folderPath: string) => Promise<void>;
  readonly onRemoveFolder: (folderId: string) => Promise<void>;
}

export function SuperpowersView({
  superpowers,
  folders,
  onSetSuperpower,
  onAddFolder,
  onRemoveFolder,
}: SuperpowersViewProps) {
  const [busyPowerId, setBusyPowerId] = useState<SuperpowerId | null>(null);
  const [powerError, setPowerError] = useState<string | null>(null);

  const [folderInput, setFolderInput] = useState('');
  const [folderBusy, setFolderBusy] = useState(false);
  const [removingFolderId, setRemovingFolderId] = useState<string | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);

  const handleModeChange = async (powerId: SuperpowerId, mode: SuperpowerMode) => {
    setBusyPowerId(powerId);
    setPowerError(null);
    try {
      await onSetSuperpower(powerId, mode);
    } catch (err) {
      setPowerError(err instanceof Error ? err.message : 'Could not update superpower.');
    } finally {
      setBusyPowerId(null);
    }
  };

  const handlePickFolder = async () => {
    if (!window.sanctum || folderBusy) return;
    setFolderBusy(true);
    setFolderError(null);
    try {
      const picked = await window.sanctum.pickFolder();
      if (!picked.canceled && picked.folderPath) {
        await onAddFolder(picked.folderPath);
      }
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : 'Could not add folder.');
    } finally {
      setFolderBusy(false);
    }
  };

  const handleAddManualFolder = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = folderInput.trim();
    if (!trimmed || folderBusy) return;
    setFolderBusy(true);
    setFolderError(null);
    try {
      await onAddFolder(trimmed);
      setFolderInput('');
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : 'Could not add folder.');
    } finally {
      setFolderBusy(false);
    }
  };

  const handleRemoveFolder = async (folderId: string) => {
    if (removingFolderId) return;
    setRemovingFolderId(folderId);
    setFolderError(null);
    try {
      await onRemoveFolder(folderId);
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : 'Could not remove folder.');
    } finally {
      setRemovingFolderId(null);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-superpowers">
      <div>
        <div className="panel-section-label">Bot superpowers</div>
        <SuperpowersList
          superpowers={superpowers}
          busyPowerId={busyPowerId}
          onChangeMode={(powerId, mode) => void handleModeChange(powerId, mode)}
        />
      </div>

      {powerError && (
        <div className="panel-error-inline" role="alert" data-testid="superpowers-error">
          {powerError}
        </div>
      )}

      <div data-testid="superpowers-folders-section">
        <div className="panel-section-label">Allowed folders</div>
        <div className="panel-card">
          <div className="panel-row panel-row-col">
            <div className="row-sub">
              File and document powers only work inside folders you pick here.
            </div>
            <div className="folder-picker-actions">
              <button
                type="button"
                className="btn btn-neutral btn-sm"
                data-testid="pick-folder-btn"
                disabled={folderBusy}
                onClick={() => void handlePickFolder()}
              >
                <FolderOpen size={14} strokeWidth={1.6} />
                <span>Pick folder</span>
              </button>
            </div>

            <form
              className="folder-inline-form"
              onSubmit={(e) => void handleAddManualFolder(e)}
            >
              <input
                type="text"
                className="form-input folder-path-input"
                data-testid="folder-path-input"
                placeholder="Paste folder path..."
                aria-label="Folder path"
                value={folderInput}
                disabled={folderBusy}
                onChange={(e) => setFolderInput(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                data-testid="add-folder-btn"
                disabled={folderBusy || !folderInput.trim()}
              >
                <Plus size={14} strokeWidth={1.8} />
                <span>Add</span>
              </button>
            </form>
          </div>

          {folders.length === 0 ? (
            <div className="panel-row">
              <div className="row-sub">No folders granted yet.</div>
            </div>
          ) : (
            folders.map((grant) => (
              <div
                key={grant.id}
                className="panel-row"
                data-testid={`folder-grant-${grant.id}`}
              >
                <div className="panel-row-main">
                  <div className="row-title folder-grant-path" title={grant.folderPath}>
                    {grant.folderPath}
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-mini icon-mini-danger"
                  aria-label={`Remove folder ${grant.folderPath}`}
                  title="Remove folder"
                  data-testid={`remove-folder-${grant.id}`}
                  disabled={removingFolderId === grant.id}
                  onClick={() => void handleRemoveFolder(grant.id)}
                >
                  <Trash2 size={14} strokeWidth={1.6} />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {folderError && (
        <div className="panel-error-inline" role="alert" data-testid="superpowers-folder-error">
          {folderError}
        </div>
      )}
    </div>
  );
}
