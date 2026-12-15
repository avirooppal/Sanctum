import { useEffect, useState, type FormEvent } from 'react';
import { ArrowRightLeft, Plus, Trash2, X } from 'lucide-react';
import type { Bot, BotDeletePreview } from '@sanctum/contracts';
import { UiSelect } from './UiSelect.js';

interface TransferBotModalProps {
  readonly sourceBot: Bot;
  readonly targetBots: readonly Bot[];
  readonly preview: BotDeletePreview | null;
  readonly loadingPreview: boolean;
  readonly onClose: () => void;
  readonly onCreateTargetBot: () => void;
  readonly onTransfer: (targetBotId: string) => Promise<void>;
  readonly onDeleteEmpty: () => Promise<void>;
}

export function TransferBotModal({
  sourceBot,
  targetBots,
  preview,
  loadingPreview,
  onClose,
  onCreateTargetBot,
  onTransfer,
  onDeleteEmpty,
}: TransferBotModalProps) {
  const [targetBotId, setTargetBotId] = useState<string>(targetBots[0]?.id ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!targetBots.some((b) => b.id === targetBotId)) {
      setTargetBotId(targetBots[0]?.id ?? '');
    } else if (!targetBotId && targetBots[0]) {
      setTargetBotId(targetBots[0].id);
    }
  }, [targetBots, targetBotId]);

  const isEmpty =
    preview !== null &&
    preview.messageCount === 0 &&
    preview.memoryCount === 0 &&
    preview.routineCount === 0;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!targetBotId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onTransfer(targetBotId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not transfer bot data.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteEmpty = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onDeleteEmpty();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove bot.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="transfer-bot-title"
      data-testid="sanctum-transfer-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="modal-card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="modal-header">
          <h2 id="transfer-bot-title" className="modal-title">
            Transfer &ldquo;{sourceBot.name}&rdquo; chats &amp; memory
          </h2>
          <button type="button" className="icon-circle" aria-label="Close" onClick={onClose}>
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <div className="settings-row-sub">
          Sanctum no longer uses a default &ldquo;Sanctum&rdquo; bot. Move this bot&apos;s chats,
          memories, and saved files to another bot before removing it.
        </div>

        <div className="settings-notice" data-testid="transfer-preview-summary">
          {loadingPreview ? (
            'Checking chats and memories...'
          ) : preview ? (
            <>
              Includes <strong>{preview.threadCount}</strong>{' '}
              {preview.threadCount === 1 ? 'chat' : 'chats'} ({preview.messageCount}{' '}
              {preview.messageCount === 1 ? 'message' : 'messages'}),{' '}
              <strong>{preview.memoryCount}</strong>{' '}
              {preview.memoryCount === 1 ? 'memory note' : 'memory notes'}
              {preview.routineCount > 0 ? `, and ${preview.routineCount} routine(s)` : ''}.
            </>
          ) : (
            'Ready to move chats and memories to another bot.'
          )}
        </div>

        {targetBots.length > 0 ? (
          <div className="form-field">
            <label htmlFor="transfer-target-select" className="form-label">
              Move chats &amp; memories into
            </label>
            <UiSelect
              id="transfer-target-select"
              testId="transfer-target-select"
              ariaLabel="Move chats and memories into"
              className="settings-select"
              value={targetBotId}
              onChange={(next) => setTargetBotId(next)}
              options={targetBots.map((bot) => ({
                value: bot.id,
                label: `${bot.name} (${bot.modelId})`,
              }))}
            />
          </div>
        ) : (
          <div className="settings-notice warn">
            Create a destination bot first so your chats and memories have somewhere to land.
          </div>
        )}

        <div>
          <button
            type="button"
            className="btn btn-neutral btn-sm"
            data-testid="transfer-create-bot-btn"
            onClick={onCreateTargetBot}
          >
            <Plus size={14} strokeWidth={1.8} />
            <span>Create new bot</span>
          </button>
        </div>

        {error && (
          <div className="settings-notice danger" role="alert">
            {error}
          </div>
        )}

        <div className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          {isEmpty && (
            <button
              type="button"
              className="btn btn-neutral btn-danger-text"
              data-testid="transfer-remove-empty-btn"
              disabled={submitting}
              onClick={() => void handleDeleteEmpty()}
            >
              <Trash2 size={14} strokeWidth={1.7} />
              <span>Remove empty bot</span>
            </button>
          )}
          <button
            type="submit"
            className="btn btn-primary"
            data-testid="transfer-confirm-btn"
            disabled={!targetBotId || submitting}
          >
            <ArrowRightLeft size={14} strokeWidth={1.8} />
            <span>
              {submitting ? 'Transferring...' : `Transfer & remove "${sourceBot.name}"`}
            </span>
          </button>
        </div>
      </form>
    </div>
  );
}
