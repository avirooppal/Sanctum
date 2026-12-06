import { useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import type {
  Bot,
  ProviderId,
  SuperpowerId,
  SuperpowerMode,
  SuperpowerStatus,
} from '@sanctum/contracts';
import {
  BOT_ACCENTS,
  BOT_AVATARS,
  encodeBotAvatar,
  getBotAccent,
  getBotAvatarId,
  type BotAccentName,
  type BotAvatarId,
  type CreateBotInput,
  type ThemeMode,
} from '../types.js';
import { AnimatedAvatar, BOT_AVATAR_SRC } from './BotAvatar.js';
import {
  createDefaultSuperpowers,
  formatSuperpowersSummary,
  SuperpowersList,
} from './SuperpowersList.js';

export interface InitialSuperpowerSelection {
  readonly powerId: SuperpowerId;
  readonly mode: SuperpowerMode;
}

interface CreateBotModalProps {
  readonly theme: ThemeMode;
  readonly defaultProviderId: ProviderId;
  readonly defaultModelId: string;
  readonly initialBot?: Bot | null;
  readonly onClose: () => void;
  readonly onCreate: (
    input: CreateBotInput,
    initialSuperpowers?: ReadonlyArray<InitialSuperpowerSelection>,
  ) => Promise<void>;
  readonly onUpdate?: (botId: string, patch: Partial<CreateBotInput>) => Promise<void>;
}

function parseQuickDescribe(input: string): { name: string; job: string; instructions: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(?:make|create)\s+([A-Za-z0-9 _-]{1,30}?)(?:,\s*|\s+who\s+|\s+that\s+|\s+to\s+)(.+)$/i);
  if (match?.[1] && match[2]) {
    const name = match[1].trim();
    const job = match[2].trim().replace(/^who\s+/i, '');
    return {
      name,
      job,
      instructions: `You are ${name}. Your role: ${job}. Be concise, accurate, and ask before risky actions.`,
    };
  }
  return null;
}

export function CreateBotModal({
  theme,
  defaultProviderId,
  defaultModelId,
  initialBot = null,
  onClose,
  onCreate,
  onUpdate,
}: CreateBotModalProps) {
  const isEdit = Boolean(initialBot);
  const [quickPrompt, setQuickPrompt] = useState('');
  const [name, setName] = useState(initialBot?.name ?? '');
  const [job, setJob] = useState(initialBot?.job ?? '');
  const [instructions, setInstructions] = useState(initialBot?.instructions ?? '');
  const [accent, setAccent] = useState<BotAccentName>(() =>
    initialBot ? getBotAccent(initialBot) : 'cobalt',
  );
  const [avatarId, setAvatarId] = useState<BotAvatarId>(() =>
    initialBot ? getBotAvatarId(initialBot) : 'cat-playing',
  );
  const [modelId, setModelId] = useState(initialBot?.modelId ?? defaultModelId);
  const [superpowersOpen, setSuperpowersOpen] = useState(false);
  const [superpowers, setSuperpowers] = useState<SuperpowerStatus[]>(() =>
    createDefaultSuperpowers(),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSuperpowerChange = (powerId: SuperpowerId, mode: SuperpowerMode) => {
    setSuperpowers((prev) =>
      prev.map((item) => {
        if (item.powerId !== powerId) return item;
        if (item.maxMode === 'ask' && mode === 'allow') return item;
        return { ...item, mode };
      }),
    );
  };

  const handleQuickApply = (value: string) => {
    setQuickPrompt(value);
    const parsed = parseQuickDescribe(value);
    if (parsed) {
      setName(parsed.name);
      setJob(parsed.job);
      setInstructions(parsed.instructions);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const finalName = name.trim();
    if (!finalName) {
      setError('Give your bot a name.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (isEdit && initialBot && onUpdate) {
        await onUpdate(initialBot.id, {
          name: finalName,
          job: job.trim() || 'General assistant',
          instructions:
            instructions.trim() ||
            `You are ${finalName}. Help the user clearly and ask before taking external actions.`,
          avatar: encodeBotAvatar(accent, avatarId),
          providerId: initialBot.providerId,
          modelId: modelId.trim() || initialBot.modelId || defaultModelId,
        });
      } else {
        const chosenSuperpowers: InitialSuperpowerSelection[] = superpowers
          .filter((s) => s.mode !== 'off')
          .map((s) => ({ powerId: s.powerId, mode: s.mode }));
        await onCreate(
          {
            name: finalName,
            job: job.trim() || 'General assistant',
            instructions:
              instructions.trim() ||
              `You are ${finalName}. Help the user clearly and ask before taking external actions.`,
            avatar: encodeBotAvatar(accent, avatarId),
            providerId: defaultProviderId,
            modelId: modelId.trim() || defaultModelId,
            autonomyLevel: 'auto_read_only',
            allowSendAsUser: false,
            computerEnabled: true,
          },
          chosenSuperpowers,
        );
      }
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : isEdit ? 'Could not update bot.' : 'Could not create bot.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-bot-title"
      data-testid="bot-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="modal-card modal-card-scroll" onSubmit={(e) => void handleSubmit(e)}>
        <div className="modal-header">
          <h2 id="create-bot-title" className="modal-title">
            {isEdit ? 'Edit bot' : 'New bot'}
          </h2>
          <button
            type="button"
            className="icon-circle"
            aria-label="Close"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        {!isEdit && (
          <div className="form-field">
            <label htmlFor="quick-describe" className="form-label">
              Describe in plain English (optional)
            </label>
            <input
              id="quick-describe"
              className="form-input"
              placeholder="e.g. Make Nova, who tracks competitor prices"
              value={quickPrompt}
              onChange={(e) => handleQuickApply(e.target.value)}
            />
          </div>
        )}

        <div className="form-field">
          <label htmlFor="bot-name-input" className="form-label">
            Name
          </label>
          <input
            id="bot-name-input"
            data-testid="create-bot-name"
            className="form-input"
            placeholder="Nova"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>

        <div className="form-field">
          <label htmlFor="bot-job-input" className="form-label">
            What it does
          </label>
          <input
            id="bot-job-input"
            data-testid="create-bot-job"
            className="form-input"
            placeholder="Tracks competitor prices and weekly summaries"
            value={job}
            onChange={(e) => setJob(e.target.value)}
          />
        </div>

        <div className="form-field">
          <label htmlFor="bot-instructions-input" className="form-label">
            Instructions
          </label>
          <textarea
            id="bot-instructions-input"
            data-testid="create-bot-instructions"
            className="form-textarea"
            placeholder="How this bot should write, check sources, or format replies..."
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </div>

        <div className="form-field">
          <span className="form-label">Avatar</span>
          <div
            className="avatar-picker"
            role="radiogroup"
            aria-label="Bot avatar"
            data-testid="bot-avatar-picker"
          >
            {BOT_AVATARS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={avatarId === item.id}
                aria-label={item.label}
                title={item.label}
                data-testid={`avatar-choice-${item.id}`}
                className={`avatar-choice ${avatarId === item.id ? 'active' : ''}`}
                onClick={() => setAvatarId(item.id)}
              >
                <AnimatedAvatar
                  src={BOT_AVATAR_SRC[item.id]}
                  alt={item.label}
                  size={40}
                  borderRadius={9}
                  className="bot-avatar bot-avatar-picker-item"
                  avatarId={item.id}
                />
              </button>
            ))}
          </div>
        </div>

        <div className="form-field">
          <span className="form-label">Accent color</span>
          <div className="accent-picker" role="radiogroup" aria-label="Bot accent color">
            {BOT_ACCENTS.map((item) => {
              const color = theme === 'dark' ? item.hexDark : item.hexLight;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={accent === item.id}
                  aria-label={item.label}
                  data-testid={`accent-swatch-${item.id}`}
                  className={`accent-swatch ${accent === item.id ? 'active' : ''}`}
                  style={{ background: color }}
                  onClick={() => setAccent(item.id)}
                />
              );
            })}
          </div>
        </div>

        <div className="form-field">
          <label htmlFor="bot-model-input" className="form-label">
            Local model
          </label>
          <input
            id="bot-model-input"
            data-testid="create-bot-model"
            className="form-input"
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
          />
        </div>

        {!isEdit && (
          <div className="form-field">
            <button
              type="button"
              className="collapsible-section-toggle"
              data-testid="create-bot-superpowers-toggle"
              aria-expanded={superpowersOpen}
              onClick={() => setSuperpowersOpen((prev) => !prev)}
            >
              <div>
                <div className="row-title">Superpowers</div>
                <div className="row-sub">All off by default. Turn on only what this bot needs.</div>
              </div>
              <div className="collapsible-section-meta">
                <span className="status-pill neutral">
                  {formatSuperpowersSummary(superpowers)}
                </span>
                {superpowersOpen ? (
                  <ChevronDown size={16} strokeWidth={1.6} className="row-chevron" />
                ) : (
                  <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
                )}
              </div>
            </button>

            {superpowersOpen && (
              <div className="create-bot-superpowers-body">
                <SuperpowersList
                  superpowers={superpowers}
                  disabled={submitting}
                  testId="create-bot-superpowers-list"
                  onChangeMode={handleSuperpowerChange}
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <div style={{ color: 'var(--status-danger)', fontSize: 13 }}>{error}</div>
        )}

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            data-testid="create-bot-submit"
            disabled={submitting}
          >
            {submitting
              ? isEdit
                ? 'Saving...'
                : 'Creating...'
              : isEdit
                ? 'Save changes'
                : 'Create bot'}
          </button>
        </div>
      </form>
    </div>
  );
}
