import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { ImagePlus, RotateCcw } from 'lucide-react';
import type { ChatBackground } from '@sanctum/contracts';
import type { ThemeMode } from '../types.js';
import {
  BACKGROUND_PRESETS,
  DEFAULT_CHAT_BACKGROUND,
  getBackgroundLayerStyle,
  getBackgroundScrimStyle,
} from '../utils/chat-background.js';

interface BackgroundSettingsPanelProps {
  readonly mode: 'global' | 'bot';
  readonly theme: ThemeMode;
  readonly value: ChatBackground | null;
  readonly globalBackground: ChatBackground;
  readonly resolvedImageUrls: Readonly<Record<string, string>>;
  readonly onEnsureImageUrl: (filename: string) => void;
  readonly onChange: (next: ChatBackground | null) => Promise<void>;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.replace(/^data:[^;]+;base64,/i, '');
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });
}

export function BackgroundSettingsPanel({
  mode,
  theme,
  value,
  globalBackground,
  resolvedImageUrls,
  onEnsureImageUrl,
  onChange,
}: BackgroundSettingsPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveBg = value ?? globalBackground;
  const activeDim = effectiveBg.dim ?? 0;

  useEffect(() => {
    if (effectiveBg.kind === 'image' && effectiveBg.imageFilename) {
      onEnsureImageUrl(effectiveBg.imageFilename);
    }
  }, [effectiveBg.kind, effectiveBg.imageFilename, onEnsureImageUrl]);

  const applyBackground = async (next: ChatBackground | null) => {
    setBusy(true);
    setError(null);
    try {
      await onChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update chat background.');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectNone = () => {
    void applyBackground({
      kind: 'none',
      presetId: null,
      imageFilename: null,
      dim: 0,
    });
  };

  const handleSelectPreset = (presetId: string) => {
    void applyBackground({
      kind: 'preset',
      presetId,
      imageFilename: null,
      dim: value?.dim ?? (activeDim || 15),
    });
  };

  const handleDimChange = (dim: number) => {
    const base = value ?? effectiveBg;
    if (base.kind === 'none') return;
    void applyBackground({
      ...base,
      dim,
    });
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !window.sanctum) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setError('Image must be 10 MB or smaller.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const base64 = await readFileAsBase64(file);
      const uploaded = await window.sanctum.uploadBackgroundImage(file.name, base64);
      if (!uploaded.ok || !uploaded.data.filename) {
        setError(uploaded.data.message || 'Could not upload background image.');
        return;
      }
      const filename = uploaded.data.filename;
      onEnsureImageUrl(filename);
      await onChange({
        kind: 'image',
        presetId: null,
        imageFilename: filename,
        dim: value?.dim ?? (effectiveBg.kind === 'image' ? effectiveBg.dim : 35),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not upload background image.');
    } finally {
      setBusy(false);
    }
  };

  const previewImageUrl =
    effectiveBg.kind === 'image' && effectiveBg.imageFilename
      ? resolvedImageUrls[effectiveBg.imageFilename]
      : null;

  return (
    <div className="bg-settings-stack" data-testid={`bg-settings-${mode}`}>
      <div className="bg-preview-section">
        <div className="settings-section-label">Live preview</div>
        <div className="bg-live-preview" data-testid="bg-live-preview">
          <div
            className="bg-preview-layer"
            style={getBackgroundLayerStyle(effectiveBg, theme, previewImageUrl)}
          />
          <div
            className="bg-preview-scrim"
            style={getBackgroundScrimStyle(effectiveBg, theme)}
          />
          <div className="bg-preview-content">
            <div className="bg-preview-bubble-user">How is my schedule looking?</div>
            <div className="bg-preview-bubble-bot">
              You have 2 focus blocks and a 3:00 PM check-in.
            </div>
          </div>
        </div>
        {mode === 'bot' && (
          <div className="panel-hint" data-testid="bg-bot-override-status">
            {value === null
              ? 'Currently using the global default background.'
              : 'Custom background override active for this bot.'}
          </div>
        )}
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Calm presets</div>
        <div className="bg-preset-grid" role="radiogroup" aria-label="Chat background presets">
          <button
            type="button"
            role="radio"
            aria-checked={value !== null ? value.kind === 'none' : mode === 'global' && effectiveBg.kind === 'none'}
            data-testid="bg-preset-none"
            className={`bg-preset-card ${
              (value !== null ? value.kind === 'none' : mode === 'global' && effectiveBg.kind === 'none')
                ? 'active'
                : ''
            }`}
            disabled={busy}
            onClick={handleSelectNone}
          >
            <span className="bg-preset-swatch" />
            <span className="bg-preset-label">None</span>
          </button>

          {BACKGROUND_PRESETS.map((preset) => {
            const selected =
              effectiveBg.kind === 'preset' &&
              effectiveBg.presetId === preset.id &&
              (mode === 'global' || value !== null);
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-testid={`bg-preset-${preset.id}`}
                className={`bg-preset-card ${selected ? 'active' : ''}`}
                disabled={busy}
                onClick={() => handleSelectPreset(preset.id)}
              >
                <span
                  className="bg-preset-swatch"
                  style={getBackgroundLayerStyle(
                    { kind: 'preset', presetId: preset.id, imageFilename: null, dim: 0 },
                    theme,
                  )}
                />
                <span className="bg-preset-label">{preset.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Custom image</div>
        <div className="bg-upload-row">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="sr-only-input"
            data-testid="bg-upload-input"
            onChange={(e) => void handleFileChange(e)}
          />
          <button
            type="button"
            className="btn btn-neutral"
            data-testid="bg-upload-btn"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus size={15} strokeWidth={1.7} />
            <span>{busy ? 'Uploading...' : 'Upload local image'}</span>
          </button>
          <span className="panel-hint">PNG, JPEG, or WebP stored locally on this PC.</span>
        </div>
      </div>

      <div className="settings-section">
        <div className="form-label-row">
          <span className="settings-section-label">Readability dim</span>
          <span className="char-counter tabular-nums" data-testid="bg-dim-value">
            {activeDim}%
          </span>
        </div>
        <input
          type="range"
          min={0}
          max={80}
          step={5}
          value={activeDim}
          disabled={busy || effectiveBg.kind === 'none'}
          className="bg-dim-slider"
          data-testid="bg-dim-slider"
          aria-label="Background dim level"
          onChange={(e) => handleDimChange(Number(e.target.value))}
        />
        <div className="panel-hint">
          Adds a soft theme-matched overlay so messages remain crisp in Light and Dark mode.
        </div>
      </div>

      {error && (
        <div className="panel-error-inline" role="alert" data-testid="bg-settings-error">
          {error}
        </div>
      )}

      <div className="bg-reset-row">
        <button
          type="button"
          className="btn btn-neutral btn-sm"
          data-testid="bg-reset-btn"
          disabled={
            busy ||
            (mode === 'bot'
              ? value === null
              : effectiveBg.kind === 'none' && effectiveBg.dim === 0)
          }
          onClick={() =>
            void applyBackground(mode === 'bot' ? null : DEFAULT_CHAT_BACKGROUND)
          }
        >
          <RotateCcw size={13} strokeWidth={1.8} />
          <span>{mode === 'bot' ? 'Use global default' : 'Reset to default'}</span>
        </button>
      </div>
    </div>
  );
}
