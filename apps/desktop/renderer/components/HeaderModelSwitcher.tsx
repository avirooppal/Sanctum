import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Eye, Wrench } from 'lucide-react';
import type { Bot, ModelInfo, ProviderId } from '@sanctum/contracts';

interface HeaderModelSwitcherProps {
  readonly bot: Bot;
  readonly onBotUpdated: (updated: Bot) => void;
}

export function HeaderModelSwitcher({ bot, onBotUpdated }: HeaderModelSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void window.sanctum
      ?.listModels()
      .then((res) => {
        if (!cancelled && res.ok && Array.isArray(res.data.models)) {
          setModels(res.data.models);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const handleSelect = async (m: ModelInfo) => {
    if (switching || !window.sanctum?.updateBot) return;
    if (m.id === bot.modelId && m.providerId === bot.providerId) {
      setOpen(false);
      return;
    }
    setSwitching(true);
    try {
      const res = await window.sanctum.updateBot(bot.id, {
        modelId: m.id,
        providerId: m.providerId as ProviderId,
      });
      if (res.ok && res.data.bot) {
        onBotUpdated(res.data.bot);
        setOpen(false);
      }
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div className="v24-model-switcher" ref={wrapRef}>
      <button
        type="button"
        className="v24-model-pill-btn"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Switch local model (keeps chat history and memory)"
        data-testid="header-model-switcher-btn"
      >
        <span className="v24-model-pill-name">{bot.modelId}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>

      {open && (
        <div
          className="v24-model-popover"
          role="listbox"
          aria-label="Local models"
          data-testid="header-model-popover"
        >
          <div className="v24-model-popover-head">Local models</div>
          {loading ? (
            <div className="v24-model-popover-empty">Checking local runtimes...</div>
          ) : models.length === 0 ? (
            <div className="v24-model-popover-empty">No local models found.</div>
          ) : (
            <div className="v24-model-popover-list">
              {models.map((m) => {
                const isActive = m.id === bot.modelId && m.providerId === bot.providerId;
                const looksVision = /vl|vision|llava|gemma3|minicpm-v|pixtral/i.test(m.id);
                return (
                  <button
                    key={`${m.providerId}:${m.id}`}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={`v24-model-option${isActive ? ' active' : ''}`}
                    disabled={switching}
                    onClick={() => void handleSelect(m)}
                  >
                    <div className="v24-model-option-main">
                      <span className="v24-model-option-id">{m.id}</span>
                      <span className="v24-model-option-meta">
                        {m.providerId}
                        {m.parameterSize ? ` · ${m.parameterSize}` : ''}
                      </span>
                    </div>
                    <div className="v24-model-option-badges">
                      <span className="v24-cap-badge" title="Tool support">
                        <Wrench size={11} aria-hidden="true" />
                      </span>
                      {looksVision && (
                        <span className="v24-cap-badge" title="Vision capable">
                          <Eye size={11} aria-hidden="true" />
                        </span>
                      )}
                      {isActive && <Check size={14} aria-hidden="true" />}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
