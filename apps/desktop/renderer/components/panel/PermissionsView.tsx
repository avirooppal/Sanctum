import { useCallback, useEffect, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import type {
  Bot,
  BotCommandAllowlistEntry,
  SendPolicy,
  V14AutonomyLevel,
} from '@sanctum/contracts';
import { normalizeAutonomyLevel } from '@sanctum/contracts';
import { isModelBelowChiefMinimum } from '../../utils/chief-model.js';
import { PanelSwitch } from './PanelSwitch.js';

export interface PermissionsPatch {
  readonly autonomyLevel?: V14AutonomyLevel;
  readonly askBeforeContactingBots?: boolean;
  readonly sendPolicy?: SendPolicy;
  readonly sendDailyLimit?: number;
}

interface PermissionsViewProps {
  readonly bot: Bot;
  readonly bots: ReadonlyArray<Bot>;
  readonly onUpdatePermissions: (patch: PermissionsPatch) => Promise<void>;
  readonly onSetChiefOfStaff: (botId: string) => Promise<void>;
  readonly onRemoveChiefOfStaff: (botId: string) => Promise<void>;
}

const AUTONOMY_OPTIONS: ReadonlyArray<{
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

const SEND_POLICY_OPTIONS: ReadonlyArray<{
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

const WILDCARD_OR_SHELL_META_RE = /[*?;|&`$><()]/;

function validateExactCommand(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return 'Enter an exact command.';
  if (WILDCARD_OR_SHELL_META_RE.test(trimmed)) {
    return 'Exact commands only. Wildcards (*, ?) and shell metacharacters are not allowed.';
  }
  return null;
}

export function PermissionsView({
  bot,
  bots,
  onUpdatePermissions,
  onSetChiefOfStaff,
  onRemoveChiefOfStaff,
}: PermissionsViewProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Chief of staff transfer confirmation
  const [confirmChiefTransfer, setConfirmChiefTransfer] = useState(false);
  const otherChief = bots.find((b) => b.isChiefOfStaff && b.id !== bot.id) ?? null;

  // Full access confirmation
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);

  // Apply to every chat receipt
  const [applyReceipt, setApplyReceipt] = useState<string | null>(null);

  // Command allowlist sub-view
  const [allowlistOpen, setAllowlistOpen] = useState(false);
  const [allowlist, setAllowlist] = useState<BotCommandAllowlistEntry[]>([]);
  const [allowlistLoading, setAllowlistLoading] = useState(false);
  const [newCommand, setNewCommand] = useState('');
  const [allowlistError, setAllowlistError] = useState<string | null>(null);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');

  // Daily send usage & limit input
  const [dailyLimitDraft, setDailyLimitDraft] = useState<string>(
    String(bot.sendDailyLimit ?? 10),
  );
  const [usedToday, setUsedToday] = useState<number>(0);
  const [minChiefParamsB, setMinChiefParamsB] = useState<number>(2);

  useEffect(() => {
    if (!window.sanctum?.getChiefMetadata) return;
    let cancelled = false;
    void window.sanctum
      .getChiefMetadata()
      .then((res) => {
        if (
          !cancelled &&
          res.ok &&
          typeof res.data.minRecommendedParamsB === 'number' &&
          res.data.minRecommendedParamsB > 0
        ) {
          setMinChiefParamsB(res.data.minRecommendedParamsB);
        }
      })
      .catch(() => {
        // default 2B
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const showSmallModelWarning =
    Boolean(bot.isChiefOfStaff) && isModelBelowChiefMinimum(bot.modelId, minChiefParamsB);

  const normalizedLevel = normalizeAutonomyLevel(bot.autonomyLevel);
  const sendPolicy: SendPolicy = bot.sendPolicy ?? 'ask_each_time';
  const sendDailyLimit = bot.sendDailyLimit ?? 10;

  useEffect(() => {
    setDailyLimitDraft(String(bot.sendDailyLimit ?? 10));
  }, [bot.id, bot.sendDailyLimit]);

  useEffect(() => {
    setConfirmChiefTransfer(false);
    setConfirmFullAccess(false);
    setApplyReceipt(null);
    setAllowlistOpen(false);
    setAllowlistError(null);
    setError(null);
  }, [bot.id]);

  const loadAllowlist = useCallback(async () => {
    if (!window.sanctum) return;
    setAllowlistLoading(true);
    try {
      const res = await window.sanctum.listAllowlist(bot.id);
      if (res.ok && Array.isArray(res.data.entries)) {
        setAllowlist(res.data.entries);
      }
    } finally {
      setAllowlistLoading(false);
    }
  }, [bot.id]);

  const loadSendUsage = useCallback(async () => {
    if (!window.sanctum) return;
    try {
      const res = await window.sanctum.getSendUsage(bot.id);
      if (res.ok && typeof res.data.usedToday === 'number') {
        setUsedToday(res.data.usedToday);
      }
    } catch {
      // keep existing counter on transient error
    }
  }, [bot.id]);

  useEffect(() => {
    void loadAllowlist();
    void loadSendUsage();
  }, [loadAllowlist, loadSendUsage]);

  const handleToggleChief = async (next: boolean) => {
    if (busy) return;
    setError(null);
    if (next && otherChief) {
      setConfirmChiefTransfer(true);
      return;
    }
    setBusy(true);
    try {
      if (next) {
        await onSetChiefOfStaff(bot.id);
      } else {
        await onRemoveChiefOfStaff(bot.id);
      }
      setConfirmChiefTransfer(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update Chief of staff.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmChiefTransfer = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSetChiefOfStaff(bot.id);
      setConfirmChiefTransfer(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not transfer Chief of staff.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAskBeforeContacting = async (next: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdatePermissions({ askBeforeContactingBots: next });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update bot contact setting.');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectAutonomy = async (level: V14AutonomyLevel) => {
    if (level === normalizedLevel || busy) return;
    setError(null);
    setApplyReceipt(null);
    if (level === 'full_access') {
      setConfirmFullAccess(true);
      return;
    }
    setConfirmFullAccess(false);
    setBusy(true);
    try {
      await onUpdatePermissions({ autonomyLevel: level });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update approval level.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmFullAccess = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdatePermissions({ autonomyLevel: 'full_access' });
      setConfirmFullAccess(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not enable Full access.');
    } finally {
      setBusy(false);
    }
  };

  const handleApplyToAllChats = async () => {
    if (!window.sanctum || busy) return;
    setBusy(true);
    setError(null);
    setApplyReceipt(null);
    try {
      const res = await window.sanctum.applyApprovalToAllChats(bot.id, normalizedLevel);
      if (!res.ok) {
        setError(res.data.message || 'Could not apply approval level to chats.');
        return;
      }
      const count = res.data.updatedThreads ?? 0;
      setApplyReceipt(`Applied to ${count} ${count === 1 ? 'chat' : 'chats'}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not apply approval level to chats.');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectSendPolicy = async (policy: SendPolicy) => {
    if (policy === sendPolicy || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdatePermissions({ sendPolicy: policy });
      if (policy === 'daily_limit') {
        await loadSendUsage();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update sending policy.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDailyLimit = async () => {
    if (busy) return;
    const parsed = Number.parseInt(dailyLimitDraft, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      setError('Daily limit must be a non-negative whole number.');
      return;
    }
    if (parsed === sendDailyLimit) return;
    setBusy(true);
    setError(null);
    try {
      await onUpdatePermissions({ sendDailyLimit: parsed });
      await loadSendUsage();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update daily send limit.');
    } finally {
      setBusy(false);
    }
  };

  const handleAddAllowlist = async () => {
    if (!window.sanctum || busy) return;
    const validationErr = validateExactCommand(newCommand);
    if (validationErr) {
      setAllowlistError(validationErr);
      return;
    }
    setBusy(true);
    setAllowlistError(null);
    try {
      const res = await window.sanctum.addAllowlistCommand(bot.id, newCommand.trim());
      if (!res.ok || !res.data.entry) {
        setAllowlistError(res.data.message || 'Could not add command.');
        return;
      }
      setAllowlist((prev) => [...prev, res.data.entry!]);
      setNewCommand('');
    } catch (err) {
      setAllowlistError(err instanceof Error ? err.message : 'Could not add command.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEditAllowlist = async (entryId: string) => {
    if (!window.sanctum || busy) return;
    const validationErr = validateExactCommand(editingValue);
    if (validationErr) {
      setAllowlistError(validationErr);
      return;
    }
    setBusy(true);
    setAllowlistError(null);
    try {
      const res = await window.sanctum.updateAllowlistCommand(
        bot.id,
        entryId,
        editingValue.trim(),
      );
      if (!res.ok || !res.data.entry) {
        setAllowlistError(res.data.message || 'Could not update command.');
        return;
      }
      const updated = res.data.entry;
      setAllowlist((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
      setEditingEntryId(null);
      setEditingValue('');
    } catch (err) {
      setAllowlistError(err instanceof Error ? err.message : 'Could not update command.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAllowlist = async (entryId: string) => {
    if (!window.sanctum || busy) return;
    setBusy(true);
    setAllowlistError(null);
    try {
      const res = await window.sanctum.deleteAllowlistCommand(bot.id, entryId);
      if (!res.ok) {
        setAllowlistError(res.data.message || 'Could not remove command.');
        return;
      }
      setAllowlist((prev) => prev.filter((e) => e.id !== entryId));
      if (editingEntryId === entryId) {
        setEditingEntryId(null);
        setEditingValue('');
      }
    } catch (err) {
      setAllowlistError(err instanceof Error ? err.message : 'Could not remove command.');
    } finally {
      setBusy(false);
    }
  };

  if (allowlistOpen) {
    return (
      <div className="panel-stack" data-testid="panel-command-allowlist">
        <button
          type="button"
          className="btn btn-secondary"
          data-testid="allowlist-back-btn"
          style={{ alignSelf: 'flex-start' }}
          onClick={() => {
            setAllowlistOpen(false);
            setAllowlistError(null);
          }}
        >
          <ChevronLeft size={14} strokeWidth={1.6} />
          <span>Back to permissions</span>
        </button>

        <div>
          <div className="panel-section-label">Command allowlist</div>
          <div className="panel-card">
            <div className="panel-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
              <div className="row-sub">Exact commands only. No wildcards. Sandbox only.</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  className="field-input"
                  data-testid="allowlist-add-input"
                  placeholder="e.g. npm test"
                  value={newCommand}
                  disabled={busy}
                  onChange={(e) => {
                    setNewCommand(e.target.value);
                    if (allowlistError) setAllowlistError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleAddAllowlist();
                    }
                  }}
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="allowlist-add-btn"
                  disabled={busy || !newCommand.trim()}
                  onClick={() => void handleAddAllowlist()}
                >
                  <Plus size={14} strokeWidth={1.7} />
                  <span>Add</span>
                </button>
              </div>
              {allowlistError && (
                <div
                  className="panel-error-inline"
                  role="alert"
                  data-testid="allowlist-error"
                >
                  {allowlistError}
                </div>
              )}
            </div>

            {allowlistLoading ? (
              <div className="panel-row">
                <div className="row-sub">Loading commands...</div>
              </div>
            ) : allowlist.length === 0 ? (
              <div className="panel-row" data-testid="allowlist-empty">
                <div className="row-sub">No allowlisted commands yet.</div>
              </div>
            ) : (
              allowlist.map((entry) => {
                const isEditing = editingEntryId === entry.id;
                return (
                  <div
                    key={entry.id}
                    className="panel-row"
                    data-testid={`allowlist-entry-${entry.id}`}
                  >
                    {isEditing ? (
                      <div style={{ display: 'flex', gap: 6, width: '100%', alignItems: 'center' }}>
                        <input
                          type="text"
                          className="field-input"
                          data-testid="allowlist-edit-input"
                          value={editingValue}
                          disabled={busy}
                          onChange={(e) => {
                            setEditingValue(e.target.value);
                            if (allowlistError) setAllowlistError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleSaveEditAllowlist(entry.id);
                            } else if (e.key === 'Escape') {
                              setEditingEntryId(null);
                              setEditingValue('');
                            }
                          }}
                          style={{ flex: 1 }}
                        />
                        <button
                          type="button"
                          className="btn btn-primary"
                          data-testid="allowlist-edit-save-btn"
                          disabled={busy}
                          onClick={() => void handleSaveEditAllowlist(entry.id)}
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          data-testid="allowlist-edit-cancel-btn"
                          disabled={busy}
                          onClick={() => {
                            setEditingEntryId(null);
                            setEditingValue('');
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="panel-row-main">
                          <code
                            className="row-title"
                            data-testid="allowlist-entry-command"
                            style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}
                          >
                            {entry.commandExact}
                          </code>
                        </div>
                        <div className="row-trailing" style={{ gap: 4 }}>
                          <button
                            type="button"
                            className="icon-circle"
                            aria-label={`Edit ${entry.commandExact}`}
                            data-testid="allowlist-edit-btn"
                            disabled={busy}
                            onClick={() => {
                              setEditingEntryId(entry.id);
                              setEditingValue(entry.commandExact);
                              setAllowlistError(null);
                            }}
                          >
                            <Pencil size={13} strokeWidth={1.6} />
                          </button>
                          <button
                            type="button"
                            className="icon-circle"
                            aria-label={`Remove ${entry.commandExact}`}
                            data-testid="allowlist-delete-btn"
                            disabled={busy}
                            onClick={() => void handleDeleteAllowlist(entry.id)}
                          >
                            <Trash2 size={13} strokeWidth={1.6} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="panel-stack" data-testid="panel-permissions">
      {/* 1. Chief of staff */}
      <div data-testid="permissions-chief-section">
        <div className="panel-section-label">Chief of staff</div>
        <div className="panel-card">
          <div className="panel-row">
            <div className="panel-row-main">
              <div className="row-title">Chief of staff</div>
              <div className="row-sub">
                Oversees your other bots and hands out work. Uses delegation tools only.
              </div>
            </div>
            <PanelSwitch
              checked={Boolean(bot.isChiefOfStaff)}
              ariaLabel="Chief of staff"
              testId="chief-of-staff-toggle"
              disabled={busy}
              onChange={(next) => void handleToggleChief(next)}
            />
          </div>

          {showSmallModelWarning && (
            <div className="panel-row">
              <div
                className="chief-small-model-warning"
                data-testid="chief-small-model-warning"
                role="status"
              >
                This model (&lt; {minChiefParamsB}B) may struggle to delegate reliably. Consider a{' '}
                {minChiefParamsB}B+ local model.
              </div>
            </div>
          )}

          {confirmChiefTransfer && otherChief && (
            <div
              className="panel-row"
              data-testid="chief-transfer-confirm"
              style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}
            >
              <div className="row-sub">
                Chief of staff will move from <strong>{otherChief.name}</strong> to{' '}
                <strong>{bot.name}</strong>. {otherChief.name} will return to being a regular bot.
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="chief-transfer-confirm-btn"
                  disabled={busy}
                  onClick={() => void handleConfirmChiefTransfer()}
                >
                  Move badge to {bot.name}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  data-testid="chief-transfer-cancel-btn"
                  disabled={busy}
                  onClick={() => setConfirmChiefTransfer(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 2. Other bots */}
      <div data-testid="permissions-other-bots-section">
        <div className="panel-section-label">Other bots</div>
        <div className="panel-card">
          <div className="panel-row">
            <div className="panel-row-main">
              <div className="row-title">Ask before contacting other bots</div>
              <div className="row-sub">
                Checks with you before messaging or delegating to another bot.
              </div>
            </div>
            <PanelSwitch
              checked={bot.askBeforeContactingBots ?? true}
              ariaLabel="Ask before contacting other bots"
              testId="ask-before-contacting-bots-toggle"
              disabled={busy}
              onChange={(next) => void handleToggleAskBeforeContacting(next)}
            />
          </div>
        </div>
      </div>

      {/* 3. Approval level */}
      <div data-testid="permissions-approval-section">
        <div className="panel-section-label">Before it acts</div>
        <div className="panel-card" role="radiogroup" aria-label="Approval level">
          {AUTONOMY_OPTIONS.map((opt) => {
            const selected = normalizedLevel === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy}
                data-testid={`autonomy-option-${opt.value}`}
                className={`panel-row clickable ${selected ? 'selected-row' : ''}`}
                onClick={() => void handleSelectAutonomy(opt.value)}
              >
                <div className="panel-row-main">
                  <div className="row-title">{opt.title}</div>
                  <div className="row-sub">{opt.desc}</div>
                </div>
                <span className={`radio-check ${selected ? 'on' : ''}`} aria-hidden="true">
                  {selected && <Check size={12} strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}

          {confirmFullAccess && (
            <div
              className="panel-row"
              data-testid="full-access-confirm"
              style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}
            >
              <div className="row-sub">
                Acts without asking inside its sandbox and working folder. Deleting, sign-ins,
                questions, and first use of a new app still ask.
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="full-access-confirm-btn"
                  disabled={busy}
                  onClick={() => void handleConfirmFullAccess()}
                >
                  Enable Full access
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  data-testid="full-access-cancel-btn"
                  disabled={busy}
                  onClick={() => setConfirmFullAccess(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div className="panel-row">
            <div className="panel-row-main">
              <div className="row-title">Apply to every chat</div>
              <div className="row-sub" data-testid="apply-approval-receipt">
                {applyReceipt ?? 'Existing chats keep the level they started with until applied.'}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              data-testid="apply-approval-all-btn"
              disabled={busy}
              onClick={() => void handleApplyToAllChats()}
            >
              Apply
            </button>
          </div>

          <button
            type="button"
            className="panel-row clickable"
            data-testid="command-allowlist-row"
            onClick={() => setAllowlistOpen(true)}
          >
            <div className="panel-row-main">
              <div className="row-title">Command allowlist</div>
              <div className="row-sub">Exact commands only. No wildcards. Sandbox only.</div>
            </div>
            <div className="row-trailing">
              <span className="row-sub" data-testid="command-allowlist-count">
                {allowlist.length > 0 ? `${allowlist.length}` : 'None'}
              </span>
              <ChevronRight size={16} strokeWidth={1.6} className="row-chevron" />
            </div>
          </button>
        </div>
      </div>

      {/* 4. Sending in my name */}
      <div data-testid="permissions-send-section">
        <div className="panel-section-label">Sending in my name</div>
        <div className="panel-card" role="radiogroup" aria-label="Emails, messages, posts">
          <div className="panel-row">
            <div className="panel-row-main">
              <div className="row-title">Emails, messages, posts</div>
              <div className="row-sub">Applies only to apps you connected.</div>
            </div>
          </div>
          {SEND_POLICY_OPTIONS.map((opt) => {
            const selected = sendPolicy === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy}
                data-testid={`send-policy-${opt.value}`}
                className={`panel-row clickable ${selected ? 'selected-row' : ''}`}
                onClick={() => void handleSelectSendPolicy(opt.value)}
              >
                <div className="panel-row-main">
                  <div className="row-title">{opt.title}</div>
                  <div className="row-sub">{opt.desc}</div>
                </div>
                <span className={`radio-check ${selected ? 'on' : ''}`} aria-hidden="true">
                  {selected && <Check size={12} strokeWidth={2.5} />}
                </span>
              </button>
            );
          })}

          {sendPolicy === 'daily_limit' && (
            <div className="panel-row" data-testid="send-daily-limit-row">
              <div className="panel-row-main">
                <div className="row-title">Per day</div>
                <div className="row-sub" data-testid="send-usage-counter">
                  {usedToday} of {sendDailyLimit} used today
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  type="number"
                  min={0}
                  step={1}
                  className="field-input"
                  aria-label="Per day"
                  data-testid="send-daily-limit-input"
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
                  style={{ width: 72, textAlign: 'right' }}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  data-testid="send-daily-limit-save-btn"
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

      {error && (
        <div className="panel-error-inline" role="alert" data-testid="permissions-error">
          {error}
        </div>
      )}

      <div className="panel-reassurance">
        <ShieldCheck size={15} strokeWidth={1.7} />
        <span>
          Deleting, sign-ins, questions, and first use of a new app always ask first.
        </span>
      </div>
    </div>
  );
}
