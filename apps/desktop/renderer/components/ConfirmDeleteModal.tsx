import { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';

interface ConfirmDeleteModalProps {
  readonly title: string;
  readonly description: string;
  readonly lossItems?: readonly string[];
  readonly snippet?: string;
  readonly loading?: boolean;
  readonly confirmLabel?: string;
  readonly testId?: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => Promise<void> | void;
}

export function ConfirmDeleteModal({
  title,
  description,
  lossItems = [],
  snippet,
  loading = false,
  confirmLabel = 'Delete permanently',
  testId = 'confirm-delete-modal',
  onCancel,
  onConfirm,
}: ConfirmDeleteModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onCancel, submitting]);

  const handleConfirm = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not complete deletion.');
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-delete-title"
      data-testid={testId}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onCancel();
      }}
    >
      <div className="modal-card confirm-delete-card">
        <div className="modal-header">
          <div className="confirm-delete-heading">
            <span className="confirm-delete-icon" aria-hidden="true">
              <AlertTriangle size={18} strokeWidth={1.8} />
            </span>
            <h2 id="confirm-delete-title" className="modal-title">
              {title}
            </h2>
          </div>
          <button
            type="button"
            className="icon-circle"
            aria-label="Close"
            disabled={submitting}
            onClick={onCancel}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <p className="confirm-delete-desc">{description}</p>

        {loading && (
          <div className="confirm-loss-box" data-testid="confirm-delete-loading">
            <div className="skeleton-bar" style={{ width: '75%' }} />
            <div className="skeleton-bar" style={{ width: '55%' }} />
          </div>
        )}

        {!loading && lossItems.length > 0 && (
          <div className="confirm-loss-box" data-testid="confirm-delete-loss-summary">
            <div className="confirm-loss-heading">What will be permanently lost</div>
            <ul className="confirm-loss-list">
              {lossItems.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}

        {snippet && (
          <div className="confirm-snippet-box" data-testid="confirm-delete-snippet">
            {snippet}
          </div>
        )}

        {error && (
          <div className="panel-error-inline" role="alert">
            {error}
          </div>
        )}

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-neutral"
            data-testid="confirm-delete-cancel-btn"
            disabled={submitting}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-danger"
            data-testid="confirm-delete-confirm-btn"
            disabled={submitting || loading}
            onClick={() => void handleConfirm()}
          >
            {submitting ? 'Deleting...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
