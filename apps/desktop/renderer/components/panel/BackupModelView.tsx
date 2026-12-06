import { useState } from 'react';
import { Check } from 'lucide-react';
import type { Bot, ModelInfo } from '@sanctum/contracts';

interface BackupModelViewProps {
  readonly bot: Bot;
  readonly models: ReadonlyArray<ModelInfo>;
  readonly onSaveBackupModel: (backupModelId: string | null) => Promise<void>;
}

export function BackupModelView({
  bot,
  models,
  onSaveBackupModel,
}: BackupModelViewProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentBackup = bot.backupModelId ?? null;

  const handleSelect = async (next: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await onSaveBackupModel(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update backup model.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-backup-model">
      <div className="panel-section-label">Backup local model</div>
      <div className="panel-card">
        <button
          type="button"
          className="panel-row clickable"
          data-testid="backup-model-option-off"
          disabled={busy}
          onClick={() => void handleSelect(null)}
        >
          <div className="panel-row-main">
            <div className="row-title">Off</div>
            <div className="row-sub">Do not fall back if the primary model is unavailable.</div>
          </div>
          {currentBackup === null && (
            <Check size={16} strokeWidth={1.8} className="row-chevron" />
          )}
        </button>

        {models.map((m) => {
          const isSelected = currentBackup === m.id;
          return (
            <button
              key={m.id}
              type="button"
              className="panel-row clickable"
              data-testid={`backup-model-option-${m.id}`}
              disabled={busy}
              onClick={() => void handleSelect(m.id)}
            >
              <div className="panel-row-main">
                <div className="row-title">{m.name || m.id}</div>
                <div className="row-sub">
                  {m.providerId}
                  {m.id === bot.modelId ? ' · Primary model' : ''}
                </div>
              </div>
              {isSelected && <Check size={16} strokeWidth={1.8} className="row-chevron" />}
            </button>
          );
        })}
      </div>

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      <div className="panel-hint">
        If {bot.modelId} fails to load or respond, {bot.name} will automatically try the backup model.
      </div>
    </div>
  );
}
