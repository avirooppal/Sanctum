import { useEffect, useState } from 'react';
import { Volume2 } from 'lucide-react';
import type { Bot, BotVoiceProvider } from '@sanctum/contracts';
import { PanelSwitch } from './PanelSwitch.js';
import { UiSelect } from '../UiSelect.js';

interface VoiceViewProps {
  readonly bot: Bot;
  readonly onBotUpdated: (updated: Bot) => void;
}

export function VoiceView({ bot, onBotUpdated }: VoiceViewProps) {
  const [voiceEnabled, setVoiceEnabled] = useState(Boolean(bot.voiceEnabled));
  const [voiceProvider, setVoiceProvider] = useState<BotVoiceProvider>(
    bot.voiceProvider ?? 'none',
  );
  const [voiceId, setVoiceId] = useState(bot.voiceId ?? '');
  const [voiceTtsUrl, setVoiceTtsUrl] = useState(bot.voiceTtsUrl ?? 'http://127.0.0.1:8880');
  const [voiceSttUrl, setVoiceSttUrl] = useState(bot.voiceSttUrl ?? 'http://127.0.0.1:8771');
  const [systemVoices, setSystemVoices] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setVoiceEnabled(Boolean(bot.voiceEnabled));
    setVoiceProvider(bot.voiceProvider ?? 'none');
    setVoiceId(bot.voiceId ?? '');
    setVoiceTtsUrl(bot.voiceTtsUrl ?? 'http://127.0.0.1:8880');
    setVoiceSttUrl(bot.voiceSttUrl ?? 'http://127.0.0.1:8771');
  }, [bot.id, bot.voiceEnabled, bot.voiceProvider, bot.voiceId, bot.voiceTtsUrl, bot.voiceSttUrl]);

  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const load = () => {
      const list = window.speechSynthesis.getVoices().map((v) => v.name);
      if (list.length > 0) setSystemVoices([...new Set(list)]);
    };
    load();
    window.speechSynthesis.addEventListener?.('voiceschanged', load);
    return () => window.speechSynthesis.removeEventListener?.('voiceschanged', load);
  }, []);

  const handleSave = async (nextPatch?: Partial<{
    voiceEnabled: boolean;
    voiceProvider: BotVoiceProvider;
    voiceId: string | null;
    voiceTtsUrl: string | null;
    voiceSttUrl: string | null;
  }>) => {
    if (!window.sanctum) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const effectiveEnabled = nextPatch?.voiceEnabled ?? voiceEnabled;
      const effectiveProvider =
        nextPatch?.voiceProvider ?? (effectiveEnabled && voiceProvider === 'none' ? 'browser' : voiceProvider);
      const res = await window.sanctum.updateBot(bot.id, {
        voiceEnabled: effectiveEnabled,
        voiceProvider: effectiveEnabled ? effectiveProvider : 'none',
        voiceId: (nextPatch?.voiceId !== undefined ? nextPatch.voiceId : voiceId) || null,
        voiceTtsUrl:
          effectiveProvider === 'local_tts'
            ? ((nextPatch?.voiceTtsUrl !== undefined ? nextPatch.voiceTtsUrl : voiceTtsUrl) ?? '').trim() || null
            : null,
        voiceSttUrl:
          effectiveProvider === 'local_tts'
            ? ((nextPatch?.voiceSttUrl !== undefined ? nextPatch.voiceSttUrl : voiceSttUrl) ?? '').trim() || null
            : null,
      });
      if (!res.ok || !res.data.bot) {
        setError(res.data.message ?? 'Could not save voice settings.');
        return;
      }
      onBotUpdated(res.data.bot);
      setNotice('Voice settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save voice settings.');
    } finally {
      setBusy(false);
    }
  };

  const handleTestVoice = () => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      setError('Browser speech synthesis is unavailable in this environment.');
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(
      `Hi, I am ${bot.name}. Ready to help locally.`,
    );
    if (voiceId) {
      const match = window.speechSynthesis.getVoices().find((v) => v.name === voiceId);
      if (match) utterance.voice = match;
    }
    window.speechSynthesis.speak(utterance);
  };

  return (
    <div className="panel-stack" data-testid="panel-voice">
      <div className="panel-section-label">Spoken replies</div>
      <div className="panel-card">
        <div className="panel-row">
          <div className="panel-row-main">
            <div className="row-title">Enable voice</div>
            <div className="row-sub">Speak answers aloud using local/OS voices (zero cloud).</div>
          </div>
          <PanelSwitch
            checked={voiceEnabled}
            ariaLabel={`Enable voice for ${bot.name}`}
            disabled={busy}
            testId="voice-enabled-switch"
            onChange={(checked) => {
              setVoiceEnabled(checked);
              const nextProv: BotVoiceProvider = checked
                ? voiceProvider === 'none'
                  ? 'browser'
                  : voiceProvider
                : 'none';
              setVoiceProvider(nextProv);
              void handleSave({ voiceEnabled: checked, voiceProvider: nextProv });
            }}
          />
        </div>
      </div>

      {voiceEnabled && (
        <>
          <div className="panel-section-label">Engine</div>
          <div className="panel-card">
            <label className="panel-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
              <span className="row-title">Voice provider</span>
              <UiSelect
                className="field-input"
                testId="voice-provider-select"
                ariaLabel="Voice provider"
                value={voiceProvider}
                onChange={(next) => setVoiceProvider(next as BotVoiceProvider)}
                options={[
                  { value: 'browser', label: 'Built-in OS / Browser speech' },
                  { value: 'local_tts', label: 'Local TTS / STT Sidecar (127.0.0.1)' },
                ]}
              />
            </label>

            <label className="panel-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
              <span className="row-title">Voice profile</span>
              {voiceProvider === 'browser' && systemVoices.length > 0 ? (
                <UiSelect
                  className="field-input"
                  testId="voice-id-select"
                  ariaLabel="Voice profile"
                  value={voiceId}
                  onChange={setVoiceId}
                  options={[
                    { value: '', label: 'System default' },
                    ...systemVoices.map((name) => ({ value: name, label: name })),
                  ]}
                />
              ) : (
                <input
                  type="text"
                  className="field-input"
                  placeholder="e.g. af_bella or system default"
                  value={voiceId}
                  onChange={(e) => setVoiceId(e.target.value)}
                />
              )}
            </label>

            {voiceProvider === 'local_tts' && (
              <>
                <label className="panel-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                  <span className="row-title">Local TTS URL (loopback only)</span>
                  <input
                    type="url"
                    className="field-input"
                    value={voiceTtsUrl}
                    onChange={(e) => setVoiceTtsUrl(e.target.value)}
                    placeholder="http://127.0.0.1:8880"
                  />
                </label>
                <label className="panel-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                  <span className="row-title">Local STT URL (loopback only)</span>
                  <input
                    type="url"
                    className="field-input"
                    value={voiceSttUrl}
                    onChange={(e) => setVoiceSttUrl(e.target.value)}
                    placeholder="http://127.0.0.1:8771"
                  />
                </label>
              </>
            )}
          </div>

          <div className="panel-inline-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => void handleSave()}
              data-testid="voice-save-btn"
            >
              {busy ? 'Saving...' : 'Save voice'}
            </button>
            {voiceProvider === 'browser' && (
              <button
                type="button"
                className="btn btn-neutral btn-sm"
                onClick={handleTestVoice}
                data-testid="voice-test-btn"
              >
                <Volume2 size={13} strokeWidth={1.8} />
                <span>Test voice</span>
              </button>
            )}
          </div>
        </>
      )}

      {notice && <div className="panel-success-inline">{notice}</div>}
      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

