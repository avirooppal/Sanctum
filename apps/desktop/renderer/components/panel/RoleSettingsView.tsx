import { useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { getRoleProfile, type Bot, type RoleSettings } from '@sanctum/contracts';
import { PanelSwitch } from './PanelSwitch.js';

interface RoleSettingsViewProps {
  readonly bot: Bot;
  readonly onSave: (roleSettings: RoleSettings | null) => Promise<void>;
}

const VERBOSITY_OPTIONS: ReadonlyArray<{ value: NonNullable<RoleSettings['verbosity']>; label: string }> = [
  { value: 'terse', label: 'Terse' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'thorough', label: 'Thorough' },
];

const FORMALITY_LABELS = ['Very casual', 'Casual', 'Neutral', 'Polished', 'Formal'] as const;

export function RoleSettingsView({ bot, onSave }: RoleSettingsViewProps) {
  const profile = getRoleProfile(bot.roleId ?? 'custom');
  const current = bot.roleSettings ?? {};
  const [verbosity, setVerbosity] = useState<NonNullable<RoleSettings['verbosity']>>(
    current.verbosity ?? profile?.personality.verbosity ?? 'balanced',
  );
  const [formality, setFormality] = useState<number>(
    current.formality ?? profile?.personality.formality ?? 2,
  );
  const [initiative, setInitiative] = useState<NonNullable<RoleSettings['initiative']>>(
    current.initiative ?? profile?.personality.initiative ?? 'reactive',
  );
  const [allowWebLookup, setAllowWebLookup] = useState<boolean>(current.allowWebLookup === true);
  const [vipText, setVipText] = useState<string>((current.vipSenders ?? []).join(', '));
  const [mutedText, setMutedText] = useState<string>((current.mutedSenders ?? []).join(', '));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  if (!profile) {
    return (
      <div className="panel-section">
        <div className="panel-empty">
          This is a custom bot. Create a new bot to pick one of the built-in roles.
        </div>
      </div>
    );
  }

  const parseList = (raw: string): string[] =>
    raw
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  const handleSave = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const next: RoleSettings = {
        verbosity,
        formality,
        initiative,
        ...(bot.roleId === 'assistant' ? { allowWebLookup } : {}),
        ...(bot.roleId === 'inbox_helper'
          ? { vipSenders: parseList(vipText), mutedSenders: parseList(mutedText) }
          : {}),
      };
      await onSave(next);
      setFeedback('Role settings saved.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Could not save role settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      setVerbosity(profile.personality.verbosity);
      setFormality(profile.personality.formality);
      setInitiative(profile.personality.initiative);
      setAllowWebLookup(false);
      setVipText('');
      setMutedText('');
      await onSave(null);
      setFeedback('Reset to role defaults.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Could not reset role settings.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="panel-section" data-testid="role-settings-view">
      <div className="panel-info-note">
        <strong>{profile.displayName}</strong> ({profile.roleId.replace('_', ' ')}) · Tone: {profile.personality.tone}
      </div>

      <div className="form-field">
        <span className="form-label">Verbosity</span>
        <div className="role-segmented" role="radiogroup" aria-label="Verbosity">
          {VERBOSITY_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={verbosity === opt.value}
              className={`role-seg-btn ${verbosity === opt.value ? 'active' : ''}`}
              onClick={() => setVerbosity(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="form-field">
        <label htmlFor="role-formality-slider" className="form-label">
          Formality: {FORMALITY_LABELS[formality] ?? 'Neutral'}
        </label>
        <input
          id="role-formality-slider"
          type="range"
          min={0}
          max={4}
          step={1}
          value={formality}
          onChange={(e) => setFormality(Number(e.target.value))}
          className="role-range"
        />
      </div>

      <div className="form-field">
        <span className="form-label">Initiative</span>
        <div className="role-segmented" role="radiogroup" aria-label="Initiative">
          <button
            type="button"
            role="radio"
            aria-checked={initiative === 'reactive'}
            className={`role-seg-btn ${initiative === 'reactive' ? 'active' : ''}`}
            onClick={() => setInitiative('reactive')}
          >
            Reactive
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={initiative === 'proactive'}
            className={`role-seg-btn ${initiative === 'proactive' ? 'active' : ''}`}
            onClick={() => setInitiative('proactive')}
          >
            Proactive
          </button>
        </div>
      </div>

      {bot.roleId === 'assistant' && (
        <div className="panel-row-between">
          <div>
            <div className="panel-row-title">Look things up</div>
            <div className="panel-row-sub">Allow local web search with inline links.</div>
          </div>
          <PanelSwitch
            checked={allowWebLookup}
            ariaLabel="Allow web lookup"
            onChange={setAllowWebLookup}
          />
        </div>
      )}

      {bot.roleId === 'inbox_helper' && (
        <>
          <div className="form-field">
            <label htmlFor="inbox-vip-input" className="form-label">
              VIP senders (comma-separated emails or domains)
            </label>
            <input
              id="inbox-vip-input"
              className="form-input"
              placeholder="boss@company.com, bigclient.io"
              value={vipText}
              onChange={(e) => setVipText(e.target.value)}
            />
          </div>
          <div className="form-field">
            <label htmlFor="inbox-muted-input" className="form-label">
              Muted senders (excluded from Needs you)
            </label>
            <input
              id="inbox-muted-input"
              className="form-input"
              placeholder="newsletter@example.com, promo.test"
              value={mutedText}
              onChange={(e) => setMutedText(e.target.value)}
            />
          </div>
        </>
      )}

      {feedback && (
        <div className="panel-info-note" role="status">
          {feedback}
        </div>
      )}

      <div className="panel-actions-row">
        <button
          type="button"
          className="btn btn-primary"
          data-testid="role-settings-save-btn"
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {saving ? 'Saving...' : 'Save changes'}
        </button>
        <button
          type="button"
          className="btn btn-neutral"
          data-testid="role-settings-reset-btn"
          disabled={saving}
          onClick={() => void handleReset()}
        >
          <RotateCcw size={13} strokeWidth={1.7} />
          <span>Reset defaults</span>
        </button>
      </div>
    </div>
  );
}
