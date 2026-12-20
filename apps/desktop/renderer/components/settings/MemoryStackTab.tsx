import { useCallback, useEffect, useState } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import {
  DEFAULT_MEMORY_LAYER_CONFIG,
  parseMemoryLayerConfig,
  type Bot,
  type CustomMemoryMode,
  type MemoryLayerConfig,
  type MemoryLayerId,
  type MemoryLayerServiceStatus,
  type NewBotDefaults,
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
    id: 'custom',
    title: 'Custom memory stack',
    desc: 'Connect any local loopback memory server, RAG API, or OpenAI-compatible memory proxy of your choice.',
  },
];

export function MemoryStackTab({ bots, onBotUpdated }: MemoryStackTabProps) {
  const [defaults, setDefaults] = useState<NewBotDefaults | null>(null);
  const [statuses, setStatuses] = useState<MemoryLayerServiceStatus[]>([]);
  const [draftConfig, setDraftConfig] = useState<MemoryLayerConfig>({
    ...DEFAULT_MEMORY_LAYER_CONFIG,
  });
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
        setDraftConfig(
          defRes.data.defaults.memoryLayerConfig
            ? { ...DEFAULT_MEMORY_LAYER_CONFIG, ...defRes.data.defaults.memoryLayerConfig }
            : { ...DEFAULT_MEMORY_LAYER_CONFIG },
        );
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

  const activeDefault: MemoryLayerId = defaults?.memoryLayer ?? 'sanctum';
  const customStatus = statuses.find((s) => s.id === 'custom');

  const handleSetDefaultStack = async (next: MemoryLayerId) => {
    if (!window.sanctum || busy) return;
    setBusy(`default:${next}`);
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.setNewBotDefaults({
        memoryLayer: next,
        ...(next === 'custom' ? { memoryLayerConfig: draftConfig } : {}),
      });
      if (!res.ok || !res.data.defaults) {
        setError(res.data.message || 'Could not update default memory stack.');
        return;
      }
      setDefaults(res.data.defaults);
      setNotice(
        next === 'sanctum'
          ? 'Default memory stack set to Standard notes.'
          : `Default memory stack set to ${draftConfig.customLabel || 'Custom memory'}.`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update default memory stack.');
    } finally {
      setBusy(null);
    }
  };

  const handleSaveDefaultConfig = async () => {
    if (!window.sanctum || busy) return;
    setBusy('save-config');
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.setNewBotDefaults({
        memoryLayer: activeDefault,
        memoryLayerConfig: draftConfig,
      });
      if (!res.ok || !res.data.defaults) {
        setError(res.data.message || 'Could not save custom memory stack config.');
        return;
      }
      setDefaults(res.data.defaults);
      setNotice(`Saved custom memory stack configuration (${draftConfig.customLabel || 'Custom memory'}).`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save custom memory stack config.');
    } finally {
      setBusy(null);
    }
  };

  const handleTestConnection = async () => {
    if (!window.sanctum?.testMemoryLayer || busy) return;
    setBusy('test');
    setError(null);
    setNotice(null);
    try {
      const res = await window.sanctum.testMemoryLayer(draftConfig);
      if (res.ok && res.data.ok) {
        setNotice(
          draftConfig.customMode === 'openai_proxy'
            ? `Connected to proxy (${res.data.models?.length ?? 0} model(s)).`
            : `Connected to ${draftConfig.customLabel || 'custom memory'} endpoint.`,
        );
      } else {
        setError(res.data.detail || res.data.message || 'Connection failed.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connection failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleSwitchBotLayer = async (bot: Bot, next: MemoryLayerId) => {
    if (!window.sanctum?.setBotMemoryLayer || busy) return;
    setBusy(`bot:${bot.id}`);
    setError(null);
    setNotice(null);
    try {
      const existingCfg = parseMemoryLayerConfig(bot.memoryLayerConfigJson);
      const nextCfg =
        next === 'custom' && !existingCfg.baseUrl.trim() && draftConfig.baseUrl.trim()
          ? draftConfig
          : existingCfg;
      const res = await window.sanctum.setBotMemoryLayer(bot.id, next, nextCfg);
      if (!res.ok) {
        setError(res.data.message || 'Could not change bot memory stack.');
        return;
      }
      if (res.data.bot && onBotUpdated) onBotUpdated(res.data.bot);
      setNotice(
        `Updated ${bot.name} memory stack to ${
          next === 'sanctum' ? 'Standard notes' : nextCfg.customLabel || 'Custom memory'
        }.`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change bot memory stack.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }} data-testid="tab-memory-stack">
      <div>
        <div className="panel-section-label">Default memory stack for new bots</div>
        <div className="panel-card" role="radiogroup" aria-label="Default memory stack">
          {STACK_OPTIONS.map((opt) => {
            const selected = activeDefault === opt.id;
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
                  {opt.id === 'custom' && customStatus?.url && (
                    <div className="row-sub" style={{ marginTop: 2 }}>
                      {customStatus.running ? 'Connected' : 'Offline'} · {customStatus.url}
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
            Custom memory stack configuration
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
          <div className="panel-row panel-row-col" style={{ gap: 10 }}>
            <div className="form-field">
              <label className="form-label" htmlFor="custom-mem-label">
                Stack name
              </label>
              <input
                id="custom-mem-label"
                className="form-input"
                value={draftConfig.customLabel}
                placeholder="e.g. Mem0, Zep, Letta, My RAG Server"
                onChange={(e) => setDraftConfig((prev) => ({ ...prev, customLabel: e.target.value }))}
              />
            </div>

            <div className="form-field">
              <span className="form-label">Integration mode</span>
              <div className="filter-pills" role="radiogroup" aria-label="Custom memory mode">
                {(
                  [
                    { id: 'http_api', label: 'HTTP Memory API' },
                    { id: 'openai_proxy', label: 'OpenAI-compatible Proxy' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={draftConfig.customMode === m.id}
                    className={`filter-pill ${draftConfig.customMode === m.id ? 'active' : ''}`}
                    onClick={() =>
                      setDraftConfig((prev) => ({ ...prev, customMode: m.id as CustomMemoryMode }))
                    }
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="custom-mem-url">
                Loopback base URL
              </label>
              <input
                id="custom-mem-url"
                className="form-input"
                value={draftConfig.baseUrl}
                placeholder="http://127.0.0.1:8088"
                onChange={(e) => setDraftConfig((prev) => ({ ...prev, baseUrl: e.target.value }))}
              />
              <div className="row-sub" style={{ marginTop: 2 }}>
                Loopback only (127.0.0.1, localhost, or ::1). No cloud traffic allowed.
              </div>
            </div>

            {draftConfig.customMode === 'http_api' ? (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="form-field">
                    <label className="form-label" htmlFor="custom-mem-retrieve">
                      Retrieve endpoint (POST)
                    </label>
                    <input
                      id="custom-mem-retrieve"
                      className="form-input"
                      value={draftConfig.retrieveEndpoint}
                      placeholder="/v1/retrieve"
                      onChange={(e) =>
                        setDraftConfig((prev) => ({ ...prev, retrieveEndpoint: e.target.value }))
                      }
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label" htmlFor="custom-mem-observe">
                      Observe turn endpoint (POST)
                    </label>
                    <input
                      id="custom-mem-observe"
                      className="form-input"
                      value={draftConfig.observeEndpoint}
                      placeholder="/v1/observe-turn"
                      onChange={(e) =>
                        setDraftConfig((prev) => ({ ...prev, observeEndpoint: e.target.value }))
                      }
                    />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                  <div className="form-field">
                    <label className="form-label" htmlFor="custom-mem-health">
                      Health (GET)
                    </label>
                    <input
                      id="custom-mem-health"
                      className="form-input"
                      value={draftConfig.healthEndpoint}
                      placeholder="/v1/health"
                      onChange={(e) =>
                        setDraftConfig((prev) => ({ ...prev, healthEndpoint: e.target.value }))
                      }
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label" htmlFor="custom-mem-consolidate">
                      Consolidate (optional)
                    </label>
                    <input
                      id="custom-mem-consolidate"
                      className="form-input"
                      value={draftConfig.consolidateEndpoint}
                      placeholder="/v1/consolidate"
                      onChange={(e) =>
                        setDraftConfig((prev) => ({
                          ...prev,
                          consolidateEndpoint: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label" htmlFor="custom-mem-budget">
                      Token budget
                    </label>
                    <input
                      id="custom-mem-budget"
                      type="number"
                      min={64}
                      max={8192}
                      className="form-input"
                      value={draftConfig.tokenBudget}
                      onChange={(e) =>
                        setDraftConfig((prev) => ({
                          ...prev,
                          tokenBudget: Math.max(64, Math.min(8192, Number(e.target.value) || 900)),
                        }))
                      }
                    />
                  </div>
                </div>
              </>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="form-field">
                  <label className="form-label" htmlFor="custom-mem-model">
                    Public model override (optional)
                  </label>
                  <input
                    id="custom-mem-model"
                    className="form-input"
                    value={draftConfig.publicModel ?? ''}
                    placeholder="Auto-detect from /v1/models"
                    onChange={(e) =>
                      setDraftConfig((prev) => ({
                        ...prev,
                        publicModel: e.target.value.trim() || null,
                      }))
                    }
                  />
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="custom-mem-session-hdr">
                    Session header
                  </label>
                  <input
                    id="custom-mem-session-hdr"
                    className="form-input"
                    value={draftConfig.sessionHeader}
                    placeholder="x-session-id"
                    onChange={(e) =>
                      setDraftConfig((prev) => ({ ...prev, sessionHeader: e.target.value }))
                    }
                  />
                </div>
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="form-field">
                <label className="form-label" htmlFor="custom-mem-auth-hdr">
                  Auth header (optional)
                </label>
                <input
                  id="custom-mem-auth-hdr"
                  className="form-input"
                  value={draftConfig.authHeader}
                  placeholder="authorization"
                  onChange={(e) =>
                    setDraftConfig((prev) => ({ ...prev, authHeader: e.target.value }))
                  }
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="custom-mem-auth-tok">
                  Auth token (optional)
                </label>
                <input
                  id="custom-mem-auth-tok"
                  type="password"
                  className="form-input"
                  value={draftConfig.authToken}
                  placeholder="Local bearer token"
                  onChange={(e) =>
                    setDraftConfig((prev) => ({ ...prev, authToken: e.target.value }))
                  }
                />
              </div>
            </div>

            <div className="panel-actions-row">
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={draftConfig.includeSanctumNotes}
                  onChange={(e) =>
                    setDraftConfig((prev) => ({ ...prev, includeSanctumNotes: e.target.checked }))
                  }
                />
                <span>Also include built-in pinned notes</span>
              </label>
              <div className="panel-actions-end">
                <button
                  type="button"
                  className="btn btn-neutral btn-sm"
                  disabled={busy !== null || !draftConfig.baseUrl.trim()}
                  data-testid="test-custom-memory-btn"
                  onClick={() => void handleTestConnection()}
                >
                  {busy === 'test' ? 'Testing…' : 'Test connection'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy !== null}
                  data-testid="save-custom-memory-btn"
                  onClick={() => void handleSaveDefaultConfig()}
                >
                  {busy === 'save-config' ? 'Saving…' : 'Save defaults'}
                </button>
              </div>
            </div>
          </div>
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
                  {(['sanctum', 'custom'] as const).map((layer) => {
                    const active = (b.memoryLayer ?? 'sanctum') === layer;
                    return (
                      <button
                        key={layer}
                        type="button"
                        disabled={busy !== null}
                        className={`filter-pill ${active ? 'active' : ''}`}
                        onClick={() => void handleSwitchBotLayer(b, layer)}
                      >
                        {layer === 'sanctum' ? 'Standard' : 'Custom'}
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
        Standard notes work immediately offline. Choose Custom to plug in any loopback memory service or OpenAI-compatible proxy.
      </div>
    </div>
  );
}
