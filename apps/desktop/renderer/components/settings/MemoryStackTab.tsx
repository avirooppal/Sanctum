import { useCallback, useEffect, useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import type {
  Bot,
  MemoryLayerId,
  MemoryLayerServiceStatus,
  NewBotDefaults,
} from '@sanctum/contracts';

interface MemoryStackTabProps {
  readonly bots: readonly Bot[];
  readonly onBotUpdated?: (bot: Bot) => void;
}

const STACK_OPTIONS: ReadonlyArray<{
  readonly id: MemoryLayerId;
  readonly title: string;
  readonly desc: string;
}> = [
  {
    id: 'sanctum',
    title: 'Standard notes (built-in)',
    desc: 'Fast local SQLite notes (up to 200 per bot) with 70% rolling conversation compaction. Zero extra services needed.',
  },
  {
    id: 'songe',
    title: 'Songe (continual learning proxy)',
    desc: 'Routes chats through 127.0.0.1:7613 to record untainted sessions and run Quick/Deep Dreams.',
  },
  {
    id: 'neurosleepnet',
    title: 'NeuroSleepNet (evidence & sleep)',
    desc: 'Local CPU sidecar (127.0.0.1:7614) retrieving bounded EvidencePacks with explicit sleep consolidation.',
  },
];

export function MemoryStackTab({ bots, onBotUpdated }: MemoryStackTabProps) {
  const [defaults, setDefaults] = useState<NewBotDefaults | null>(null);
  const [statuses, setStatuses] = useState<MemoryLayerServiceStatus[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!window.sanctum) return;
    setError(null);
    try {
      const [defRes, stRes] = await Promise.all([
        window.sanctum.getNewBotDefaults(),
        window.sanctum.getMemoryLayersStatus?.() ?? Promise.resolve(null),
      ]);
      if (defRes.ok && defRes.data.defaults) {
        setDefaults(defRes.data.defaults);
      }
      if (stRes && stRes.ok && Array.isArray(stRes.data.layers)) {
        setStatuses(stRes.data.layers);
      }
    } catch {
      setError('Could not reach the local daemon.');
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSetDefaultStack = async (next: MemoryLayerId) => {
    if (!window.sanctum || busy) return;
    setBusy(`default:${next}`);
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.setNewBotDefaults({ memoryLayer: next });
      if (!res.ok || !res.data.defaults) {
        setError(res.data.message || 'Could not update default memory stack.');
        return;
      }
      setDefaults(res.data.defaults);
      setNotice(`Default memory stack set to ${next === 'sanctum' ? 'Standard notes' : next === 'songe' ? 'Songe' : 'NeuroSleepNet'}. Starting service automatically if needed…`);
      if (next !== 'sanctum' && window.sanctum.startCompanion) {
        const startRes = await window.sanctum.startCompanion(next);
        if (startRes.ok && startRes.data.companion?.detail) {
          setNotice(startRes.data.companion.detail);
        }
        await loadAll();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update default memory stack.');
    } finally {
      setBusy(null);
    }
  };

  const handleStartService = async (name: 'songe' | 'neurosleepnet') => {
    if (!window.sanctum?.startCompanion || busy) return;
    setBusy(`start:${name}`);
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.startCompanion(name);
      if (res.ok && res.data.companion) {
        setNotice(res.data.companion.detail ?? `${name} status updated.`);
      } else {
        setError(res.data.message ?? `Could not start ${name}.`);
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not start ${name}.`);
    } finally {
      setBusy(null);
    }
  };

  const handleSwitchBotLayer = async (botId: string, next: MemoryLayerId) => {
    if (!window.sanctum?.setBotMemoryLayer || busy) return;
    setBusy(`bot:${botId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.setBotMemoryLayer(botId, next);
      if (!res.ok) {
        setError(res.data.message || 'Could not change bot memory stack.');
        return;
      }
      if (res.data.bot && onBotUpdated) onBotUpdated(res.data.bot);
      setNotice(`Updated bot memory stack to ${next === 'sanctum' ? 'Standard notes' : next === 'songe' ? 'Songe' : 'NeuroSleepNet'}.`);
      if (next !== 'sanctum' && window.sanctum.startCompanion) {
        const stRes = await window.sanctum.startCompanion(next);
        if (stRes.ok && stRes.data.companion?.detail) {
          setNotice(stRes.data.companion.detail);
        }
        await loadAll();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change bot memory stack.');
    } finally {
      setBusy(null);
    }
  };

  const activeDefault: MemoryLayerId = defaults?.memoryLayer ?? 'sanctum';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }} data-testid="tab-memory-stack">
      <div>
        <div className="panel-section-label">Default memory stack for new bots</div>
        <div className="panel-card" role="radiogroup" aria-label="Default memory stack">
          {STACK_OPTIONS.map((opt) => {
            const selected = activeDefault === opt.id;
            const status = statuses.find((s) => s.id === opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy !== null}
                data-testid={`default-memory-stack-${opt.id}`}
                className={`panel-row clickable ${selected ? 'selected-row' : ''}`}
                onClick={() => void handleSetDefaultStack(opt.id)}
              >
                <div className="panel-row-main">
                  <div className="row-title">{opt.title}</div>
                  <div className="row-sub">{opt.desc}</div>
                  {opt.id !== 'sanctum' && status && (
                    <div className="row-sub" style={{ marginTop: 2 }}>
                      {status.running ? 'Running' : 'Stopped'} · {status.url}
                    </div>
                  )}
                </div>
                <span className={`radio-check ${selected ? 'on' : ''}`} aria-hidden="true">
                  {selected && <Check size={12} strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
          <div className="panel-section-label" style={{ margin: 0 }}>
            Local memory services (auto-start on launch)
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy !== null}
            onClick={() => void loadAll()}
          >
            <RefreshCw size={13} strokeWidth={1.7} />
            <span>Refresh</span>
          </button>
        </div>
        <div className="panel-card">
          {(['songe', 'neurosleepnet'] as const).map((id) => {
            const st = statuses.find((s) => s.id === id);
            const label = id === 'songe' ? 'Songe proxy (127.0.0.1:7613)' : 'NeuroSleepNet sidecar (127.0.0.1:7614)';
            return (
              <div key={id} className="panel-row" data-testid={`service-status-${id}`}>
                <div className="panel-row-main">
                  <div className="row-title">{label}</div>
                  <div className="row-sub">
                    {st?.running
                      ? `Running · ${st.detail ?? 'Healthy'}`
                      : (st?.detail ?? 'Stopped (auto-starts when selected)')}
                  </div>
                </div>
                {!st?.running && (
                  <button
                    type="button"
                    className="btn btn-neutral btn-sm"
                    disabled={busy !== null}
                    data-testid={`start-service-${id}`}
                    onClick={() => void handleStartService(id)}
                  >
                    {busy === `start:${id}` ? 'Starting…' : 'Start'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {bots.length > 0 && (
        <div>
          <div className="panel-section-label">Per-bot memory stack</div>
          <div className="panel-card">
            {bots.map((b) => (
              <div key={b.id} className="panel-row" data-testid={`bot-memory-row-${b.id}`}>
                <div className="panel-row-main">
                  <div className="row-title">{b.name}</div>
                  <div className="row-sub">{b.modelId}</div>
                </div>
                <div className="filter-pills" role="group" aria-label={`Memory stack for ${b.name}`}>
                  {(['sanctum', 'songe', 'neurosleepnet'] as const).map((layer) => {
                    const active = (b.memoryLayer ?? 'sanctum') === layer;
                    return (
                      <button
                        key={layer}
                        type="button"
                        disabled={busy !== null}
                        className={`filter-pill ${active ? 'active' : ''}`}
                        onClick={() => void handleSwitchBotLayer(b.id, layer)}
                      >
                        {layer === 'sanctum' ? 'Standard' : layer === 'songe' ? 'Songe' : 'NSN'}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {notice && (
        <div className="panel-success-inline" data-testid="memory-stack-notice">
          {notice}
        </div>
      )}
      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}
      <div className="panel-hint">
        Sanctum automatically starts any memory stack used by your default setting or existing bots when the app launches.
      </div>
    </div>
  );
}
