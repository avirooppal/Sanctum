import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, Check, Cpu, FolderInput, HardDrive, Sparkles, X } from 'lucide-react';
import type { Bot, ModelInfo, ProviderId } from '@sanctum/contracts';
import logoUrl from '../assets/logo.jpg';
import {
  BOT_AVATARS,
  encodeBotAvatar,
  type BotAvatarId,
  type CreateBotInput,
  type HardwareInfoPayload,
} from '../types.js';
import { AnimatedAvatar, BOT_AVATAR_SRC } from './BotAvatar.js';

interface OnboardingWizardProps {
  readonly allowDismiss: boolean;
  readonly onClose: () => void;
  readonly onBotCreated: (bot: Bot) => void;
}

const TOTAL_STEPS = 4;

export function OnboardingWizard({
  allowDismiss,
  onClose,
  onBotCreated,
}: OnboardingWizardProps) {
  const [step, setStep] = useState(1);
  const [hardware, setHardware] = useState<HardwareInfoPayload | null>(null);
  const [hardwareLoading, setHardwareLoading] = useState(true);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);

  const [selectedProviderId, setSelectedProviderId] = useState<ProviderId>('ollama');
  const [selectedModelId, setSelectedModelId] = useState('qwen3:4b');

  // Step 3: optional Sanctum migration
  const [migratePath, setMigratePath] = useState('%APPDATA%\\Sanctum');
  const [migrating, setMigrating] = useState(false);
  const [migrateStatus, setMigrateStatus] = useState<string | null>(null);
  const [migrateError, setMigrateError] = useState<string | null>(null);

  // Step 4: first bot
  const [botName, setBotName] = useState('Nova');
  const [botJob, setBotJob] = useState('Personal desktop assistant');
  const [avatarId, setAvatarId] = useState<BotAvatarId>('cat-playing');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadInfo = async () => {
      if (!window.sanctum) {
        setHardwareLoading(false);
        setModelsLoading(false);
        return;
      }
      try {
        const [hwRes, modelsRes] = await Promise.all([
          window.sanctum.getHardwareInfo(),
          window.sanctum.listModels(),
        ]);
        if (cancelled) return;
        if (hwRes.ok) {
          setHardware(hwRes.data);
          if (hwRes.data.recommendedModel) {
            setSelectedModelId(hwRes.data.recommendedModel);
          }
        }
        if (modelsRes.ok && Array.isArray(modelsRes.data.models)) {
          const list = modelsRes.data.models;
          setModels(list);
          if (list.length > 0) {
            const preferred =
              list.find(
                (m) =>
                  hwRes.ok &&
                  hwRes.data.recommendedModel &&
                  m.id.toLowerCase().includes(hwRes.data.recommendedModel.toLowerCase()),
              ) ?? list[0]!;
            setSelectedProviderId(preferred.providerId);
            setSelectedModelId(preferred.id);
          }
        }
      } catch {
        // fallback defaults remain usable
      } finally {
        if (!cancelled) {
          setHardwareLoading(false);
          setModelsLoading(false);
        }
      }
    };
    void loadInfo();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleMigrate = async () => {
    if (!window.sanctum || !migratePath.trim()) return;
    setMigrating(true);
    setMigrateError(null);
    setMigrateStatus(null);
    try {
      const res = await window.sanctum.migrateSanctum({
        sourceDir: migratePath.trim(),
        providerId: selectedProviderId,
        modelId: selectedModelId,
      });
      if (!res.ok || !res.data.bot) {
        setMigrateError(res.data.message || 'Could not find a Sanctum folder at that path.');
        return;
      }
      setMigrateStatus(
        `Imported "${res.data.bot.name}" (${res.data.migratedMemories ?? 0} memories, ${res.data.migratedThreads ?? 0} chats). Source files were left untouched.`,
      );
      onBotCreated(res.data.bot);
      onClose();
    } catch {
      setMigrateError('Could not complete migration.');
    } finally {
      setMigrating(false);
    }
  };

  const handleCreateFirstBot = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.sanctum) return;
    const trimmedName = botName.trim();
    if (!trimmedName) {
      setCreateError('Give your bot a name.');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const payload: CreateBotInput = {
        name: trimmedName,
        job: botJob.trim() || 'Personal desktop assistant',
        instructions: `You are ${trimmedName}. Your role: ${botJob.trim() || 'Personal desktop assistant'}. Be concise, helpful, and ask before external actions.`,
        avatar: encodeBotAvatar('cobalt', avatarId),
        providerId: selectedProviderId,
        modelId: selectedModelId.trim() || 'qwen3:4b',
        autonomyLevel: 'auto_read_only',
        allowSendAsUser: false,
        computerEnabled: true,
      };
      const res = await window.sanctum.createBot(payload);
      if (!res.ok || !res.data.bot) {
        setCreateError(res.data.message || 'Could not create your first bot.');
        return;
      }
      onBotCreated(res.data.bot);
      onClose();
    } catch {
      setCreateError('Could not reach the local daemon.');
    } finally {
      setCreating(false);
    }
  };

  const tierLabel = hardware?.recommendedTier === 'recommended' ? 'Recommended' : 'Minimum';

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-title"
      data-testid="onboarding-wizard"
    >
      <div className="onboarding-card">
        <div className="onboarding-hero">
          <img src={logoUrl} alt="Sanctum" className="onboarding-logo" />
          <div>
            <h2 id="onboarding-title" className="modal-title">
              Welcome to Sanctum
            </h2>
            <div className="settings-row-sub">
              Private local bots on your PC — Step {step} of {TOTAL_STEPS}
            </div>
          </div>
          <div className="onboarding-step-dots" aria-hidden="true">
            {[1, 2, 3, 4].map((idx) => (
              <span
                key={idx}
                className={`onboarding-step-dot ${
                  idx === step ? 'active' : idx < step ? 'done' : ''
                }`}
              />
            ))}
          </div>
          {allowDismiss && (
            <button
              type="button"
              className="icon-circle"
              aria-label="Close setup wizard"
              onClick={onClose}
            >
              <X size={16} strokeWidth={1.6} />
            </button>
          )}
        </div>

        {step === 1 && (
          <div className="settings-section" data-testid="onboarding-step-1">
            <div className="settings-row-title">Your PC &amp; Local Runtime</div>
            <div className="settings-row-sub">
              Sanctum runs 100% locally on your hardware with zero cloud accounts or telemetry.
            </div>

            {hardwareLoading ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="skeleton-bar" style={{ width: '60%' }} />
                <div className="skeleton-bar" style={{ width: '80%' }} />
              </div>
            ) : (
              <div className="spec-grid">
                <div className="spec-tile">
                  <span className="spec-label">Processor</span>
                  <span className="spec-value" data-testid="hw-cpu-cores">
                    {hardware ? `${hardware.cpuCores} CPU cores` : 'Detected locally'}
                  </span>
                </div>
                <div className="spec-tile">
                  <span className="spec-label">Memory</span>
                  <span className="spec-value" data-testid="hw-ram-gb">
                    {hardware ? `${hardware.totalRamGb} GB RAM` : '16 GB baseline'}
                  </span>
                </div>
                <div className="spec-tile">
                  <span className="spec-label">Hardware tier</span>
                  <span className="spec-value" data-testid="hw-tier">
                    {tierLabel}
                  </span>
                </div>
                <div className="spec-tile">
                  <span className="spec-label">Bot computers (WSL2 / Podman / Docker)</span>
                  <span className="spec-value" data-testid="hw-container-status">
                    {hardware?.containerRuntimeAvailable ? 'Ready' : 'Not detected yet'}
                  </span>
                </div>
              </div>
            )}

            <div className="guide-list">
              <div className="guide-row">
                <Cpu size={16} strokeWidth={1.6} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>Ollama (recommended):</strong> Install Ollama for Windows, then run{' '}
                  <code>ollama pull {hardware?.recommendedModel ?? 'qwen3:4b'}</code>. Sanctum
                  auto-connects on <code>127.0.0.1:11434</code>.
                </div>
              </div>
              <div className="guide-row">
                <HardDrive size={16} strokeWidth={1.6} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>LM Studio:</strong> Start the local server in LM Studio on{' '}
                  <code>127.0.0.1:1234</code>. Only loopback local addresses are allowed.
                </div>
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-primary"
                data-testid="onboarding-next-btn"
                onClick={() => setStep(2)}
              >
                <span>Next: Pick a model</span>
                <ArrowRight size={15} strokeWidth={1.8} />
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="settings-section" data-testid="onboarding-step-2">
            <div className="settings-row-title">Pick a local model</div>
            <div className="settings-row-sub">
              Recommended for your PC:{' '}
              <strong>{hardware?.recommendedModel ?? 'qwen3:4b'}</strong> ({tierLabel} tier). You
              can switch a bot&apos;s model anytime without losing chats or memories.
            </div>

            {modelsLoading ? (
              <div className="skeleton-bar" style={{ width: '75%' }} />
            ) : models.length > 0 ? (
              <div className="model-choice-list" role="radiogroup" aria-label="Available local models">
                {models.map((m) => {
                  const isSelected =
                    m.id === selectedModelId && m.providerId === selectedProviderId;
                  return (
                    <button
                      key={`${m.providerId}:${m.id}`}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      data-testid={`onboarding-model-${m.id}`}
                      className={`model-choice-row ${isSelected ? 'selected' : ''}`}
                      onClick={() => {
                        setSelectedProviderId(m.providerId);
                        setSelectedModelId(m.id);
                      }}
                    >
                      <div className="settings-row-info">
                        <span className="settings-row-title">{m.name || m.id}</span>
                        <span className="settings-row-sub">
                          {m.providerId} &middot; {m.id}
                        </span>
                      </div>
                      {isSelected && (
                        <span className="status-pill success">
                          <Check size={12} strokeWidth={2.2} />
                          Selected
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="settings-notice">
                No local models responded yet. You can still enter your model name below and start
                Ollama or LM Studio right after setup.
              </div>
            )}

            <div className="form-field">
              <label htmlFor="onboarding-model-input" className="form-label">
                Selected model ID
              </label>
              <input
                id="onboarding-model-input"
                className="form-input"
                value={selectedModelId}
                onChange={(e) => setSelectedModelId(e.target.value)}
              />
            </div>

            <div className="modal-footer">
              <button type="button" className="btn btn-ghost" onClick={() => setStep(1)}>
                <ArrowLeft size={15} strokeWidth={1.8} />
                <span>Back</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="onboarding-next-btn"
                onClick={() => setStep(3)}
              >
                <span>Next: Migration</span>
                <ArrowRight size={15} strokeWidth={1.8} />
              </button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="settings-section" data-testid="onboarding-step-3">
            <div className="settings-row-title">Bringing data from an earlier Sanctum install?</div>
            <div className="settings-row-sub">
              Optional one-time copy-import from <code>%APPDATA%\Sanctum\</code> into a default
              &ldquo;Sanctum&rdquo; bot. Your original folder is never modified, and permissions
              reset safely to <strong>Auto read-only</strong>.
            </div>

            <div className="form-field">
              <label htmlFor="onboarding-migrate-path" className="form-label">
                Existing Sanctum folder path
              </label>
              <input
                id="onboarding-migrate-path"
                className="form-input"
                value={migratePath}
                onChange={(e) => setMigratePath(e.target.value)}
                placeholder="%APPDATA%\Sanctum"
              />
            </div>

            {migrateError && <div className="settings-notice danger">{migrateError}</div>}
            {migrateStatus && <div className="settings-notice success">{migrateStatus}</div>}

            <div>
              <button
                type="button"
                className="btn btn-neutral"
                disabled={migrating || !migratePath.trim()}
                onClick={() => void handleMigrate()}
              >
                <FolderInput size={15} strokeWidth={1.6} />
                <span>{migrating ? 'Importing...' : 'Import from Sanctum folder'}</span>
              </button>
            </div>

            <div className="modal-footer">
              <button type="button" className="btn btn-ghost" onClick={() => setStep(2)}>
                <ArrowLeft size={15} strokeWidth={1.8} />
                <span>Back</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="onboarding-skip-migration-btn"
                onClick={() => setStep(4)}
              >
                <span>Skip &amp; create first bot</span>
                <ArrowRight size={15} strokeWidth={1.8} />
              </button>
            </div>
          </div>
        )}

        {step === 4 && (
          <form
            className="settings-section"
            data-testid="onboarding-step-4"
            onSubmit={(e) => void handleCreateFirstBot(e)}
          >
            <div className="settings-row-title">Create your first bot</div>
            <div className="settings-row-sub">
              Starts in <strong>Auto read-only</strong> — it can read and search safely, and will
              always ask before writing files or sending anything.
            </div>

            <div className="form-field">
              <label htmlFor="onboarding-bot-name" className="form-label">
                Bot name
              </label>
              <input
                id="onboarding-bot-name"
                data-testid="onboarding-bot-name"
                className="form-input"
                value={botName}
                onChange={(e) => setBotName(e.target.value)}
                required
              />
            </div>

            <div className="form-field">
              <label htmlFor="onboarding-bot-job" className="form-label">
                What it helps with
              </label>
              <input
                id="onboarding-bot-job"
                data-testid="onboarding-bot-job"
                className="form-input"
                value={botJob}
                onChange={(e) => setBotJob(e.target.value)}
              />
            </div>

            <div className="form-field">
              <span className="form-label">Avatar</span>
              <div
                className="avatar-picker"
                role="radiogroup"
                aria-label="Bot avatar"
                data-testid="onboarding-avatar-picker"
              >
                {BOT_AVATARS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={avatarId === item.id}
                    aria-label={item.label}
                    title={item.label}
                    data-testid={`onboarding-avatar-${item.id}`}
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

            <div className="settings-notice">
              Model: <strong>{selectedModelId}</strong> ({selectedProviderId})
            </div>

            {createError && <div className="settings-notice danger">{createError}</div>}

            <div className="modal-footer">
              <button type="button" className="btn btn-ghost" onClick={() => setStep(3)}>
                <ArrowLeft size={15} strokeWidth={1.8} />
                <span>Back</span>
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                data-testid="onboarding-finish-btn"
                disabled={creating}
              >
                <Sparkles size={15} strokeWidth={1.8} />
                <span>{creating ? 'Creating...' : 'Create bot & start chatting'}</span>
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
