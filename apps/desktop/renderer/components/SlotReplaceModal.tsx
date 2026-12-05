import { useEffect, useState } from 'react';
import { ArrowRightLeft, X } from 'lucide-react';
import type { Thread } from '@sanctum/contracts';

export interface SlotReplaceOption {
  readonly slot: number;
  readonly thread: Thread;
  readonly isWorking: boolean;
  readonly needsYou: boolean;
}

interface SlotReplaceModalProps {
  readonly targetThread: Thread;
  readonly slotOptions: readonly SlotReplaceOption[];
  readonly onCancel: () => void;
  readonly onConfirmReplace: (slot: number) => Promise<void>;
}

export function SlotReplaceModal({
  targetThread,
  slotOptions,
  onCancel,
  onConfirmReplace,
}: SlotReplaceModalProps) {
  const [submittingSlot, setSubmittingSlot] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && submittingSlot === null) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onCancel, submittingSlot]);

  const handleSelectSlot = async (slot: number) => {
    if (submittingSlot !== null) return;
    setSubmittingSlot(slot);
    setError(null);
    try {
      await onConfirmReplace(slot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not replace workspace slot.');
      setSubmittingSlot(null);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="slot-replace-title"
      data-testid="slot-replace-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && submittingSlot === null) onCancel();
      }}
    >
      <div className="modal-card slot-replace-card">
        <div className="modal-header">
          <div className="slot-replace-heading">
            <span className="slot-replace-icon" aria-hidden="true">
              <ArrowRightLeft size={16} strokeWidth={1.8} />
            </span>
            <h2 id="slot-replace-title" className="modal-title">
              Choose a workspace slot to replace
            </h2>
          </div>
          <button
            type="button"
            className="icon-circle"
            aria-label="Close"
            data-testid="slot-replace-close-btn"
            disabled={submittingSlot !== null}
            onClick={onCancel}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <p className="confirm-delete-desc">
          All 5 slots are full. Pick a slot — its current chat moves safely to History without
          losing messages.
        </p>

        <div className="slot-replace-target" data-testid="slot-replace-target">
          Opening <strong>{targetThread.title}</strong>
        </div>

        <div className="slot-replace-list" role="listbox" aria-label="Workspace slots 1 to 5">
          {slotOptions.map((opt) => (
            <button
              key={opt.slot}
              type="button"
              className="slot-replace-option"
              data-testid={`replace-slot-option-${opt.slot}`}
              disabled={submittingSlot !== null}
              onClick={() => void handleSelectSlot(opt.slot)}
            >
              <span className="slot-replace-num">{opt.slot}</span>
              <span className="slot-replace-option-title row-truncate">{opt.thread.title}</span>
              {opt.needsYou && (
                <span className="status-pill warn" data-testid={`replace-slot-status-${opt.slot}`}>
                  Waiting for you
                </span>
              )}
              {!opt.needsYou && opt.isWorking && (
                <span className="status-pill working" data-testid={`replace-slot-status-${opt.slot}`}>
                  Working
                </span>
              )}
            </button>
          ))}
        </div>

        {error && (
          <div className="panel-error-inline" role="alert">
            {error}
          </div>
        )}

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-neutral"
            data-testid="slot-replace-cancel-btn"
            disabled={submittingSlot !== null}
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
