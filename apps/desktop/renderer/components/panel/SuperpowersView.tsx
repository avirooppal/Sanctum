import { useState, type FormEvent } from 'react';
import { FolderOpen, Play, Plus, Trash2 } from 'lucide-react';
import type {
  BotFolderGrant,
  CompanionName,
  CompanionState,
  CompanionStatus,
  SuperpowerId,
  SuperpowerMode,
  SuperpowerStatus,
} from '@sanctum/contracts';
import { SuperpowersList } from '../SuperpowersList.js';

const LOCAL_SERVICES_CATALOG: ReadonlyArray<{
  readonly name: CompanionName;
  readonly label: string;
  readonly fallbackDetail: string;
}> = [
  {
    name: 'docker',
    label: 'Docker Engine',
    fallbackDetail: 'Runs local sandboxes and companion services.',
  },
  {
    name: 'searxng',
    label: 'Web Search (SearXNG)',
    fallbackDetail: 'Local metasearch engine on 127.0.0.1.',
  },
  {
    name: 'bot_image',
    label: 'Bot Sandbox',
    fallbackDetail: 'Isolated container for commands and browser control.',
  },
  {
    name: 'firecrawl',
    label: 'Firecrawl Local',
    fallbackDetail: 'Reads and crawls public pages locally.',
  },
];

function companionStatusMeta(
  state: CompanionState,
  isStarting: boolean,
): { label: string; tone: 'success' | 'warn' | 'neutral' } {
  if (isStarting || state === 'starting') {
    return { label: 'Starting...', tone: 'warn' };
  }
  if (state === 'running') {
    return { label: 'Ready', tone: 'success' };
  }
  if (state === 'stopped') {
    return { label: 'Stopped', tone: 'neutral' };
  }
  if (state === 'error') {
    return { label: 'Unavailable', tone: 'warn' };
  }
  return { label: 'Unavailable', tone: 'neutral' };
}

interface SuperpowersViewProps {
  readonly superpowers: ReadonlyArray<SuperpowerStatus>;
  readonly folders: ReadonlyArray<BotFolderGrant>;
  readonly companions?: ReadonlyArray<CompanionStatus>;
  readonly onSetSuperpower: (powerId: SuperpowerId, mode: SuperpowerMode) => Promise<void>;
  readonly onAddFolder: (folderPath: string) => Promise<void>;
  readonly onRemoveFolder: (folderId: string) => Promise<void>;
  readonly onStartCompanion?: (name: CompanionName) => Promise<void>;
}

export function SuperpowersView({
  superpowers,
  folders,
  companions = [],
  onSetSuperpower,
  onAddFolder,
  onRemoveFolder,
  onStartCompanion,
}: SuperpowersViewProps) {
  const [busyPowerId, setBusyPowerId] = useState<SuperpowerId | null>(null);
  const [powerError, setPowerError] = useState<string | null>(null);

  const [startingCompanion, setStartingCompanion] = useState<CompanionName | null>(null);
  const [companionError, setCompanionError] = useState<string | null>(null);

  const [folderInput, setFolderInput] = useState('');
  const [folderBusy, setFolderBusy] = useState(false);
  const [removingFolderId, setRemovingFolderId] = useState<string | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);

  const companionByName = new Map<CompanionName, CompanionStatus>();
  for (const c of companions) {
    companionByName.set(c.name, c);
  }

  const handleStartCompanion = async (name: CompanionName) => {
    if (!onStartCompanion || startingCompanion) return;
    setStartingCompanion(name);
    setCompanionError(null);
    try {
      await onStartCompanion(name);
    } catch (err) {
      setCompanionError(err instanceof Error ? err.message : 'Could not start local service.');
    } finally {
      setStartingCompanion(null);
    }
  };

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
          startingCompanion={startingCompanion}
          onChangeMode={(powerId, mode) => void handleModeChange(powerId, mode)}
          onStartCompanion={
            onStartCompanion ? (name) => void handleStartCompanion(name) : undefined
          }
        />
      </div>

      {powerError && (
        <div className="panel-error-inline" role="alert" data-testid="superpowers-error">
          {powerError}
        </div>
      )}

      <div data-testid="local-services-section">
        <div className="panel-section-label">Local services</div>
        <div className="panel-card">
          {LOCAL_SERVICES_CATALOG.map((service) => {
            const entry = companionByName.get(service.name);
            const state: CompanionState = entry?.status ?? 'unavailable';
            const isStarting = startingCompanion === service.name;
            const pill = companionStatusMeta(state, isStarting);
            const canStart =
              Boolean(onStartCompanion) &&
              (state === 'stopped' || state === 'error' || state === 'unavailable');

            return (
              <div
                key={service.name}
                className="panel-row panel-row-col companion-row"
                data-testid={`companion-row-${service.name}`}
                data-companion-status={isStarting ? 'starting' : state}
              >
                <div className="companion-row-top">
                  <div className="row-title">{service.label}</div>
                  <span
                    className={`status-pill ${pill.tone}`}
                    data-testid={`companion-status-${service.name}`}
                  >
                    {pill.label}
                  </span>
                </div>
                <div className="companion-row-bottom">
                  <div className="row-sub companion-row-detail">
                    {entry?.detail || service.fallbackDetail}
                  </div>
                  {canStart && (
                    <button
                      type="button"
                      className="btn btn-neutral btn-xs companion-start-btn"
                      data-testid={`companion-start-${service.name}`}
                      disabled={startingCompanion !== null}
                      onClick={() => void handleStartCompanion(service.name)}
                    >
                      <Play size={11} strokeWidth={1.8} aria-hidden="true" />
                      <span>{isStarting ? 'Starting...' : 'Start'}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {companionError && (
        <div className="panel-error-inline" role="alert" data-testid="companions-error">
          {companionError}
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
