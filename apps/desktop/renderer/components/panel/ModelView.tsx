import { useState } from 'react';
import { Check } from 'lucide-react';
import type { Bot, ModelInfo, ProviderId } from '@sanctum/contracts';

interface ModelViewProps {
  readonly bot: Bot;
  readonly models: ReadonlyArray<ModelInfo>;
  readonly onSwitchModel: (providerId: ProviderId, modelId: string) => Promise<void>;
}

export function ModelView({ bot, models, onSwitchModel }: ModelViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [switchedNotice, setSwitchedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const list: ModelInfo[] = models.some((m) => m.id === bot.modelId)
    ? [...models]
    : [
        {
          id: bot.modelId,
          name: bot.modelId,
          providerId: bot.providerId,
        },
        ...models,
      ];

  const handleSelect = async (model: ModelInfo) => {
    if (model.id === bot.modelId && model.providerId === bot.providerId) return;
    setBusyId(model.id);
    setError(null);
    setSwitchedNotice(null);
    try {
      await onSwitchModel(model.providerId, model.id);
      setSwitchedNotice(`Switched to ${model.name || model.id}. History and memories kept.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not switch model.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-model">
      <div className="panel-section-label">Local models</div>
      <div className="panel-card" role="radiogroup" aria-label="Local model">
        {list.map((model) => {
          const selected = model.id === bot.modelId && model.providerId === bot.providerId;
          const metaParts = [
            model.providerId,
            model.parameterSize,
            model.quantization,
          ].filter(Boolean);
          return (
            <button
              key={`${model.providerId}:${model.id}`}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={busyId !== null}
              data-testid={`model-option-${model.id}`}
              className={`panel-row clickable ${selected ? 'selected-row' : ''}`}
              onClick={() => void handleSelect(model)}
            >
              <div className="panel-row-main">
                <div className="row-title">{model.name || model.id}</div>
                <div className="row-sub">{metaParts.join(' · ')}</div>
              </div>
              <span className={`radio-check ${selected ? 'on' : ''}`} aria-hidden="true">
                {selected && <Check size={12} strokeWidth={2.5} />}
              </span>
            </button>
          );
        })}
      </div>

      {switchedNotice && (
        <div className="panel-success-inline" data-testid="model-switched-notice">
          {switchedNotice}
        </div>
      )}

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      <div className="panel-hint">
        Switching models keeps 100% of your chat history, saved notes, files, and routines.
      </div>
    </div>
  );
}
