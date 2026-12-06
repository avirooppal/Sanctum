import { useCallback, useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import type { NewBotDefaults, SendPolicy, V14AutonomyLevel } from '@sanctum/contracts';
import { PanelSwitch } from '../panel/PanelSwitch.js';

const APPROVAL_OPTIONS: ReadonlyArray<{
  readonly value: V14AutonomyLevel;
  readonly title: string;
  readonly desc: string;
}> = [
  {
    value: 'read_only',
    title: 'Read-only',
    desc: 'Reads and searches freely; asks before editing files or running commands.',
  },
  {
    value: 'ask_first',
    title: 'Ask first',
    desc: 'Checks with you before running commands, editing files, or using apps.',
  },
  {
    value: 'auto_edits',
    title: 'Auto-accept edits',
    desc: 'Edits files in its working folder automatically; asks before commands or external actions.',
  },
  {
    value: 'full_access',
    title: 'Full access',
    desc: 'Acts without asking inside its sandbox and working folder.',
  },
];

const SEND_OPTIONS: ReadonlyArray<{
  readonly value: SendPolicy;
  readonly title: string;
  readonly desc: string;
}> = [
  {
    value: 'never',
    title: 'Never',
    desc: 'Cannot send emails, messages, or posts.',
  },
  {
    value: 'ask_each_time',
    title: 'Ask each time',
    desc: 'Shows a draft and asks for your approval before sending.',
  },
  {
    value: 'daily_limit',
    title: 'Allow a daily amount',
    desc: 'Sends up to a daily cap without asking each time.',
  },
];

export function BotsDefaultsTab() {
  const [defaults, setDefaults] = useState<NewBotDefaults | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [dailyLimitDraft, setDailyLimitDraft] = useState('10');

  const loadDefaults = useCallback(async () => {
    if (!window.sanctum) return;
    setLoading(true);
    setError(null);
    try {
      const res = await window.sanctum.getNewBotDefaults();
      if (!res.ok || !res.data.defaults) {
        setError(res.data.message || 'Could not load bot defaults.');
        return;
      }
      setDefaults(res.data.defaults);
      setDailyLimitDraft(String(res.data.defaults.sendDailyLimit ?? 10));
    } catch {
      setError('Could not reach the local daemon.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDefaults();
  }, [loadDefaults]);

  const updateDefaults = async (patch: Partial<NewBotDefaults>) => {
    if (!window.sanctum || busy) return;
    setBusy(true);
    setError(null);
    setSavedNotice(null);
    try {
      const res = await window.sanctum.setNewBotDefaults(patch);
      if (!res.ok || !res.data.defaults) {
        setError(res.data.message || 'Could not save defaults.');
        return;
      }
      setDefaults(res.data.defaults);
      setDailyLimitDraft(String(res.data.defaults.sendDailyLimit ?? 10));
      setSavedNotice('Saved for new bots.');
    } catch {
      setError('Could not save defaults.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDailyLimit = async () => {
    if (!defaults) return;
    const parsed = Number.parseInt(dailyLimitDraft, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      setError('Daily limit must be a non-negative whole number.');
      return;
    }
    if (parsed === defaults.sendDailyLimit) return;
    await updateDefaults({ sendDailyLimit: parsed });
  };

  if (loading || !defaults) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="tab-bots">
        <div className="settings-row-sub">
          {error ? error : 'Loading defaults for new bots...'}
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }} data-testid="tab-bots">
      <div className="settings-row-sub">
        Default permissions applied whenever you create a new bot. Existing bots are not changed.
      </div>

      {/* Default Approval level */}
      <div className="settings-section">
        <div className="settings-section-label">Default approval level</div>
        <div className="settings-group" role="radiogroup" aria-label="Default approval level">
          {APPROVAL_OPTIONS.map((opt) => {
            const selected = defaults.autonomyLevel === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy}
                data-testid={`bot-defaults-autonomy-${opt.value}`}
                className="settings-row"
                style={{
                  width: '100%',
                  textAlign: 'left',
                  background: 'transparent',
                  border: 'none',
                  cursor: busy ? 'default' : 'pointer',
                }}
                onClick={() => void updateDefaults({ autonomyLevel: opt.value })}
              >
                <div className="settings-row-info">
                  <div className="settings-row-title">{opt.title}</div>
                  <div className="settings-row-sub">{opt.desc}</div>
                </div>
                <span className={`radio-check ${selected ? 'on' : ''}`} aria-hidden="true">
                  {selected && <Check size={12} strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Default Other bots */}
      <div className="settings-section">
        <div className="settings-section-label">Other bots</div>
        <div className="settings-group">
          <div className="settings-row">
            <div className="settings-row-info">
              <div className="settings-row-title">Ask before contacting other bots</div>
              <div className="settings-row-sub">
                New bots check with you before messaging or delegating to another bot.
              </div>
            </div>
            <PanelSwitch
              checked={defaults.askBeforeContactingBots}
              ariaLabel="Default ask before contacting other bots"
              testId="bot-defaults-ask-bots-toggle"
              disabled={busy}
              onChange={(next) => void updateDefaults({ askBeforeContactingBots: next })}
            />
          </div>
        </div>
      </div>

      {/* Default Sending in my name */}
      <div className="settings-section">
        <div className="settings-section-label">Sending in my name</div>
        <div className="settings-group" role="radiogroup" aria-label="Default sending policy">
          {SEND_OPTIONS.map((opt) => {
            const selected = defaults.sendPolicy === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy}
                data-testid={`bot-defaults-send-${opt.value}`}
                className="settings-row"
                style={{
                  width: '100%',
                  textAlign: 'left',
                  background: 'transparent',
                  border: 'none',
                  cursor: busy ? 'default' : 'pointer',
                }}
                onClick={() => void updateDefaults({ sendPolicy: opt.value })}
              >
                <div className="settings-row-info">
                  <div className="settings-row-title">{opt.title}</div>
                  <div className="settings-row-sub">{opt.desc}</div>
                </div>
                <span className={`radio-check ${selected ? 'on' : ''}`} aria-hidden="true">
                  {selected && <Check size={12} strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}

          {defaults.sendPolicy === 'daily_limit' && (
            <div className="settings-row" data-testid="bot-defaults-daily-limit-row">
              <div className="settings-row-info">
                <div className="settings-row-title">Per day</div>
                <div className="settings-row-sub">
                  Applies only to apps you connected.
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  type="number"
                  min={0}
                  step={1}
                  className="field-input"
                  aria-label="Default per day limit"
                  data-testid="bot-defaults-daily-limit-input"
                  value={dailyLimitDraft}
                  disabled={busy}
                  onChange={(e) => setDailyLimitDraft(e.target.value)}
                  onBlur={() => void handleSaveDailyLimit()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleSaveDailyLimit();
                    }
                  }}
                  style={{ width: 80, textAlign: 'right' }}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  data-testid="bot-defaults-daily-limit-save-btn"
                  disabled={busy}
                  onClick={() => void handleSaveDailyLimit()}
                >
                  Save
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Default Working folder */}
      <div className="settings-section">
        <div className="settings-section-label">Working folder</div>
        <div className="settings-group">
          <div className="settings-row" data-testid="bot-defaults-working-folder-row">
            <div className="settings-row-info">
              <div className="settings-row-title">Private</div>
              <div className="settings-row-sub">
                Each new bot starts in its own isolated private folder inside Sanctum.
              </div>
            </div>
            <span className="status-pill" data-testid="bot-defaults-working-folder-mode">
              {defaults.workingFolderMode === 'custom' ? 'Custom' : 'Private'}
            </span>
          </div>
        </div>
      </div>

      {error && (
        <div className="panel-error-inline" role="alert" data-testid="bot-defaults-error">
          {error}
        </div>
      )}

      {savedNotice && (
        <div className="settings-row-sub" data-testid="bot-defaults-saved">
          {savedNotice}
        </div>
      )}
    </div>
  );
}
