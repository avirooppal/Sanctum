import { useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Code2,
  FolderOpen,
  Mail,
  MessageSquare,
  Search,
  Sliders,
  X,
} from 'lucide-react';
import {
  ROLE_PROFILES,
  getRoleProfile,
  type Bot,
  type MemoryLayerId,
  type ProviderId,
  type RoleId,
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

interface CreateBotModalProps {
  readonly theme: ThemeMode;
  readonly defaultProviderId: ProviderId;
  readonly defaultModelId: string;
  readonly initialBot?: Bot | null;
  readonly onClose: () => void;
  readonly onCreate: (input: CreateBotInput) => Promise<void>;
  readonly onUpdate?: (botId: string, patch: Partial<CreateBotInput>) => Promise<void>;
}

const ROLE_CARDS = [
  {
    id: 'researcher' as const,
    name: ROLE_PROFILES.researcher.displayName,
    tag: 'Researcher',
    desc: 'Deep research with cited, verifiable reports',
    Icon: Search,
    defaultAccent: 'cobalt' as BotAccentName,
  },
  {
    id: 'inbox_helper' as const,
    name: ROLE_PROFILES.inbox_helper.displayName,
    tag: 'Inbox Helper',
    desc: 'Overnight triage & reply drafts in your voice',
    Icon: Mail,
    defaultAccent: 'terracotta' as BotAccentName,
  },
  {
    id: 'coding_buddy' as const,
    name: ROLE_PROFILES.coding_buddy.displayName,
    tag: 'Coding Buddy',
    desc: 'Pair programmer & reviewer in your folder',
    Icon: Code2,
    defaultAccent: 'emerald' as BotAccentName,
  },
  {
    id: 'assistant' as const,
    name: ROLE_PROFILES.assistant.displayName,
    tag: 'Assistant',
    desc: 'Everyday chat, writing, and brainstorming',
    Icon: MessageSquare,
    defaultAccent: 'violet' as BotAccentName,
  },
] as const;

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
  const [step, setStep] = useState<'role' | 'details'>(isEdit ? 'details' : 'role');
  const [roleId, setRoleId] = useState<RoleId>(initialBot?.roleId ?? 'custom');
  const [workingFolderPath, setWorkingFolderPath] = useState<string>(
    initialBot?.workingFolderPath ?? '',
  );
  const [name, setName] = useState(initialBot?.name ?? '');
  const [job, setJob] = useState(initialBot?.job ?? '');
  const [instructions, setInstructions] = useState(initialBot?.instructions ?? '');
  const [showAdvanced, setShowAdvanced] = useState<boolean>(
    isEdit || initialBot?.roleId === 'custom',
  );
  const [accent, setAccent] = useState<BotAccentName>(() =>
    initialBot ? getBotAccent(initialBot) : 'cobalt',
  );
  const [avatarId, setAvatarId] = useState<BotAvatarId>(() =>
    initialBot ? getBotAvatarId(initialBot) : 'cat-playing',
  );
  const [modelId, setModelId] = useState(initialBot?.modelId ?? defaultModelId);
  const [memoryLayer, setMemoryLayer] = useState<MemoryLayerId>(
    initialBot?.memoryLayer ?? 'sanctum',
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedRole = getRoleProfile(roleId);

  const handleSelectRole = (next: RoleId) => {
    setRoleId(next);
    setError(null);
    const prof = getRoleProfile(next);
    if (prof) {
      setName(prof.displayName);
      setJob(prof.job);
      setInstructions('');
      setShowAdvanced(false);
      const card = ROLE_CARDS.find((c) => c.id === next);
      if (card) setAccent(card.defaultAccent);
    } else {
      setName('');
      setJob('');
      setInstructions('');
      setShowAdvanced(true);
    }
    setStep('details');
  };

  const handlePickFolder = async () => {
    const res = await window.sanctum.pickFolder();
    if (!res.canceled && res.folderPath) {
      setWorkingFolderPath(res.folderPath);
    }
  };

  const modelParamMatch = /:(\d+(?:\.\d+)?)b\b/i.exec(modelId);
  const modelParamsB = modelParamMatch?.[1] ? parseFloat(modelParamMatch[1]) : null;
  const showSmallModelWarn =
    selectedRole &&
    modelParamsB !== null &&
    modelParamsB < selectedRole.recommendedMinModelBillions;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const finalName = name.trim();
    if (!finalName) {
      setError('Give your bot a name.');
      return;
    }
    if (!isEdit && selectedRole?.defaults.requiresWorkingFolder && !workingFolderPath.trim()) {
      setError(`${selectedRole.displayName} needs a working folder.`);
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
            (selectedRole
              ? ''
              : `You are ${finalName}. Help the user clearly and ask before taking external actions.`),
          avatar: encodeBotAvatar(accent, avatarId),
          providerId: initialBot.providerId,
          modelId: modelId.trim() || initialBot.modelId || defaultModelId,
          memoryLayer,
        });
      } else {
        await onCreate({
          name: finalName,
          job: job.trim() || selectedRole?.job || 'General assistant',
          instructions:
            instructions.trim() ||
            (selectedRole
              ? ''
              : `You are ${finalName}. Help the user clearly and ask before taking external actions.`),
          avatar: encodeBotAvatar(accent, avatarId),
          providerId: defaultProviderId,
          modelId: modelId.trim() || defaultModelId,
          roleId,
          autonomyLevel: selectedRole?.defaults.autonomyLevel ?? 'ask_first',
          allowSendAsUser: false,
          computerEnabled: selectedRole?.defaults.computerEnabled ?? true,
          memoryLayer,
          ...(workingFolderPath.trim()
            ? { workingFolderMode: 'custom' as const, workingFolderPath: workingFolderPath.trim() }
            : {}),
        });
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
      {step === 'role' && !isEdit ? (
        <div className="modal-card modal-card-minimal">
          <div className="modal-header">
            <div>
              <h2 id="create-bot-title" className="modal-title">
                New bot
              </h2>
              <div className="modal-subtitle">Choose a role to start with</div>
            </div>
            <button type="button" className="icon-circle" aria-label="Close" onClick={onClose}>
              <X size={16} strokeWidth={1.6} />
            </button>
          </div>

          <div
            className="role-picker-grid"
            role="radiogroup"
            aria-label="Bot role"
            data-testid="role-picker"
          >
            {ROLE_CARDS.map(({ id, name: roleName, tag, desc, Icon }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={roleId === id}
                data-testid={`role-choice-${id}`}
                className="role-picker-card"
                onClick={() => handleSelectRole(id)}
              >
                <div className="role-picker-head">
                  <Icon size={15} strokeWidth={1.7} aria-hidden="true" />
                  <span className="role-picker-name">{roleName}</span>
                  <span className="role-picker-tag">{tag}</span>
                </div>
                <div className="role-picker-desc">{desc}</div>
              </button>
            ))}
          </div>

          <button
            type="button"
            role="radio"
            aria-checked={roleId === 'custom'}
            data-testid="role-choice-custom"
            className="role-picker-custom-row"
            onClick={() => handleSelectRole('custom')}
          >
            <Sliders size={15} strokeWidth={1.7} aria-hidden="true" />
            <div className="role-picker-custom-copy">
              <span className="role-picker-name">Custom bot</span>
              <span className="role-picker-desc">Write your own instructions from scratch</span>
            </div>
            <ChevronRight size={15} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <form
          className="modal-card modal-card-minimal modal-card-scroll"
          onSubmit={(e) => void handleSubmit(e)}
        >
          <div className="modal-header">
            <div className="modal-header-left">
              {!isEdit && (
                <button
                  type="button"
                  className="icon-circle"
                  aria-label="Back to roles"
                  onClick={() => setStep('role')}
                >
                  <ArrowLeft size={15} strokeWidth={1.7} />
                </button>
              )}
              <div>
                <h2 id="create-bot-title" className="modal-title">
                  {isEdit ? 'Edit bot' : selectedRole ? selectedRole.displayName : 'Custom bot'}
                </h2>
                {selectedRole && !isEdit && (
                  <div className="modal-subtitle">{selectedRole.job}</div>
                )}
              </div>
            </div>
            <button type="button" className="icon-circle" aria-label="Close" onClick={onClose}>
              <X size={16} strokeWidth={1.6} />
            </button>
          </div>

          <div className="form-row-two">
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
          </div>

          {!isEdit && selectedRole?.defaults.requiresWorkingFolder && (
            <div className="form-field">
              <label htmlFor="bot-working-folder" className="form-label">
                Working folder
              </label>
              <div className="role-folder-row">
                <input
                  id="bot-working-folder"
                  data-testid="create-bot-working-folder"
                  className="form-input"
                  placeholder="Choose a project folder..."
                  value={workingFolderPath}
                  onChange={(e) => setWorkingFolderPath(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-neutral"
                  onClick={() => void handlePickFolder()}
                >
                  <FolderOpen size={14} strokeWidth={1.7} />
                  <span>Browse</span>
                </button>
              </div>
            </div>
          )}

          {showSmallModelWarn && selectedRole && (
            <div
              className="role-model-warning"
              role="status"
              data-testid="role-small-model-warning"
            >
              {selectedRole.displayName} works best with a {selectedRole.recommendedMinModelBillions}
              B+ local model.
            </div>
          )}

          <div className="form-field">
            <span className="form-label">Memory engine</span>
            <div
              className="filter-pills"
              role="radiogroup"
              aria-label="Memory engine"
              data-testid="bot-memory-layer-picker"
            >
              {(
                [
                  { id: 'sanctum', label: 'Standard notes' },
                  { id: 'songe', label: 'Songe (proxy)' },
                  { id: 'neurosleepnet', label: 'NeuroSleepNet' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={memoryLayer === opt.id}
                  data-testid={`memory-layer-choice-${opt.id}`}
                  className={`filter-pill ${memoryLayer === opt.id ? 'active' : ''}`}
                  onClick={() => setMemoryLayer(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="row-sub" style={{ marginTop: 4 }}>
              {memoryLayer === 'songe'
                ? 'Routes chat through Songe at 127.0.0.1:7613 for continual learning.'
                : memoryLayer === 'neurosleepnet'
                  ? 'Retrieves bounded EvidencePacks from NSN sidecar (127.0.0.1:7614) with sleep consolidation.'
                  : 'Built-in SQLite notes with 70% rolling compaction.'}
            </div>
          </div>

          <div className="form-field">
            <span className="form-label">Appearance</span>
            <div className="appearance-strip">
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
                      size={36}
                      borderRadius={8}
                      className="bot-avatar bot-avatar-picker-item"
                      avatarId={item.id}
                    />
                  </button>
                ))}
              </div>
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
          </div>

          {!isEdit && selectedRole && (
            <button
              type="button"
              className="disclosure-btn"
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? (
                <ChevronDown size={14} strokeWidth={1.7} />
              ) : (
                <ChevronRight size={14} strokeWidth={1.7} />
              )}
              <span>Bio &amp; custom instructions (optional)</span>
            </button>
          )}

          {showAdvanced && (
            <>
              <div className="form-field">
                <label htmlFor="bot-job-input" className="form-label">
                  Bio
                </label>
                <input
                  id="bot-job-input"
                  data-testid="create-bot-job"
                  className="form-input"
                  placeholder="Short description of what this bot does"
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
                  placeholder="Extra guidelines or style notes..."
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                />
              </div>
            </>
          )}

          {error && (
            <div className="msg-error-banner" role="alert">
              {error}
            </div>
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
              {submitting ? 'Saving...' : isEdit ? 'Save changes' : 'Create bot'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
