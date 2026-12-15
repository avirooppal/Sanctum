import { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import type { Bot, DiscoveredRuntime, ModelInfo, ProviderId } from '@sanctum/contracts';

interface ModelViewProps {
  readonly bot: Bot;
  readonly models: ReadonlyArray<ModelInfo>;
  readonly onSwitchModel: (
    providerId: ProviderId,
    modelId: string,
    runtimeId?: string | null,
  ) => Promise<void>;
}

function mapKindToProviderId(kind: DiscoveredRuntime['kind']): ProviderId {
  if (kind === 'ollama') return 'ollama';
  if (kind === 'lmstudio') return 'lmstudio';
  return 'openai-local';
}

export function ModelView({ bot, models, onSwitchModel }: ModelViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [switchedNotice, setSwitchedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredRuntime[]>([]);

  useEffect(() => {
    let cancelled = false;
    if (!window.sanctum?.discoverRuntimes) return;
    void window.sanctum
      .discoverRuntimes()
      .then((res) => {
        if (!cancelled && res.ok && Array.isArray(res.data.discovered)) {
          setDiscovered(res.data.discovered.filter((d) => d.online));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const merged: ModelInfo[] = [...models];
  for (const rt of discovered) {
    const providerId = mapKindToProviderId(rt.kind);
    for (const m of rt.models) {
      const exists = merged.some(
        (cur) => cur.id === m.id && (cur.runtimeId === rt.id || cur.providerId === providerId),
      );
      if (!exists) {
        merged.push({
          id: m.id,
          name: m.name,
          providerId,
          runtimeId: rt.id,
          runtimeKind: rt.kind,
          loaded: m.loaded,
          parameterSize: m.parameterSize,
          quantization: m.quantization,
          family: m.family,
        });
      }
    }
  }

  const list: ModelInfo[] = merged.some((m) => m.id === bot.modelId)
    ? merged
    : [
        {
          id: bot.modelId,
          name: bot.modelId,
          providerId: bot.providerId,
          ...(bot.runtimeId ? { runtimeId: bot.runtimeId } : {}),
        },
        ...merged,
      ];

  const handleSelect = async (model: ModelInfo) => {
    const sameRuntime = (model.runtimeId ?? null) === (bot.runtimeId ?? null);
    if (model.id === bot.modelId && model.providerId === bot.providerId && sameRuntime) return;
    setBusyId(`${model.runtimeId ?? model.providerId}:${model.id}`);
    setError(null);
    setSwitchedNotice(null);
    try {
      if (model.runtimeId && window.sanctum?.upsertRuntime) {
        const rt = discovered.find((d) => d.id === model.runtimeId);
        if (rt) {
          await window.sanctum.upsertRuntime({
            id: rt.id,
            name: rt.name,
            kind: rt.kind,
            baseUrl: rt.baseUrl,
            enabled: true,
            defaultModelId: model.id,
          });
        }
      }
      await onSwitchModel(model.providerId, model.id, model.runtimeId ?? null);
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
          const selected =
            model.id === bot.modelId &&
            model.providerId === bot.providerId &&
            (model.runtimeId ? model.runtimeId === bot.runtimeId || !bot.runtimeId : true);
          const metaParts = [
            model.runtimeKind ?? model.providerId,
            model.parameterSize,
            model.quantization,
            model.loaded ? 'Loaded' : null,
          ].filter(Boolean);
          return (
            <button
              key={`${model.runtimeId ?? model.providerId}:${model.id}`}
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
