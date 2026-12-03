import { useState } from 'react';
import { Check, X } from 'lucide-react';
import type { Approval } from '@sanctum/contracts';

interface ApprovalCardProps {
  readonly approval: Approval;
  readonly tainted?: boolean;
  readonly onResolve: (
    approvalId: string,
    decision: 'approved' | 'edited_approved' | 'denied',
    editedArgs?: Record<string, unknown>,
  ) => Promise<void>;
}

const CHOICE_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

function parseArgsObject(argsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argsJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return {};
}

function formatPreview(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (entries.length === 0) return 'No additional parameters.';
  return entries
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('\n');
}

function humanizeSummary(summaryText: string): string {
  const runMatch = /^Run\s+([a-z0-9_]+)(.*)$/i.exec(summaryText.trim());
  if (runMatch) {
    const words = (runMatch[1] ?? '').replace(/_/g, ' ').trim();
    const rest = runMatch[2] ?? '';
    if (words.length > 0) {
      return `${words[0]!.toUpperCase()}${words.slice(1)}${rest}`;
    }
  }
  return summaryText.replace(/\b([a-z]+_[a-z0-9_]+)\b/g, (m) => m.replace(/_/g, ' '));
}

function formatReceiptTime(iso?: string | null): string {
  const d = iso ? new Date(iso) : new Date();
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function ApprovalCard({ approval, tainted = false, onResolve }: ApprovalCardProps) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(approval.argsJson);
  const [editError, setEditError] = useState<string | null>(null);

  if (approval.status !== 'pending') {
    const label =
      approval.status === 'approved' || approval.status === 'edited_approved'
        ? approval.riskCategory === 'send'
          ? 'Sent'
          : 'Approved'
        : approval.status === 'expired'
          ? 'Expired'
          : 'Cancelled';
    return (
      <div className="approval-receipt" data-testid={`approval-receipt-${approval.id}`}>
        {approval.status === 'denied' || approval.status === 'expired' ? (
          <X size={13} strokeWidth={1.8} />
        ) : (
          <Check size={13} strokeWidth={1.8} />
        )}
        <span>
          {label} · {formatReceiptTime(approval.resolvedAt)}
        </span>
      </div>
    );
  }

  const argsObj = parseArgsObject(approval.argsJson);
  const choices = Array.isArray(argsObj.choices)
    ? argsObj.choices.map((c) => String(c))
    : null;

  const handleDecision = async (
    decision: 'approved' | 'edited_approved' | 'denied',
    editedArgs?: Record<string, unknown>,
  ) => {
    setBusy(true);
    setEditError(null);
    try {
      await onResolve(approval.id, decision, editedArgs);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async () => {
    try {
      const parsed = JSON.parse(editText) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setEditError('Please enter a valid JSON object.');
        return;
      }
      await handleDecision('edited_approved', parsed as Record<string, unknown>);
      setEditing(false);
    } catch {
      setEditError('Invalid JSON format.');
    }
  };

  // Choice variant (chat-quill.webp A/B/C/D)
  if (approval.riskCategory === 'question' && choices && choices.length > 0) {
    return (
      <div className="approval-card" data-testid={`approval-card-${approval.id}`}>
        <div className="approval-title">{humanizeSummary(approval.summaryText)}</div>
        <div className="choice-list">
          {choices.map((choice, idx) => (
            <button
              key={idx}
              type="button"
              className="choice-row"
              disabled={busy}
              data-testid={`approval-choice-${CHOICE_LETTERS[idx] ?? idx}`}
              onClick={() =>
                void handleDecision('edited_approved', { ...argsObj, selectedChoice: choice })
              }
            >
              <span className="choice-badge">{CHOICE_LETTERS[idx] ?? idx + 1}</span>
              <span>{choice}</span>
            </button>
          ))}
        </div>
      </div>
    );
  }

  const primaryLabel =
    approval.riskCategory === 'send'
      ? 'Send'
      : approval.riskCategory === 'delete'
        ? 'Delete'
        : 'Approve';
  const primaryClass =
    approval.riskCategory === 'delete' ? 'btn btn-danger' : 'btn btn-primary';

  return (
    <div className="approval-card" data-testid={`approval-card-${approval.id}`}>
      <div className="approval-title">{humanizeSummary(approval.summaryText)}</div>

      {tainted && (
        <div className="taint-note">
          Triggered after reading external content. Please review before approving.
        </div>
      )}

      {editing ? (
        <>
          <textarea
            className="approval-edit-textarea"
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            aria-label="Edit approval parameters"
          />
          {editError && (
            <div style={{ color: 'var(--status-danger)', fontSize: 12 }}>{editError}</div>
          )}
        </>
      ) : (
        <div className="approval-preview">{formatPreview(argsObj)}</div>
      )}

      <div className="approval-actions">
        {editing ? (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void handleSaveEdit()}
            >
              Save &amp; {primaryLabel}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setEditError(null);
              }}
            >
              Back
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={primaryClass}
              disabled={busy}
              data-testid="approval-approve-btn"
              onClick={() => void handleDecision('approved')}
            >
              {primaryLabel}
            </button>
            <button
              type="button"
              className="btn btn-neutral"
              disabled={busy}
              data-testid="approval-edit-btn"
              onClick={() => setEditing(true)}
            >
              Edit
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              data-testid="approval-cancel-btn"
              onClick={() => void handleDecision('denied')}
            >
              Cancel
            </button>
          </>
        )}
      </div>
    </div>
  );
}
