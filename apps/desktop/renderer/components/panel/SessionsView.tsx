import { Trash2, X } from 'lucide-react';
import type { Thread } from '@sanctum/contracts';

interface SessionsViewProps {
  readonly botName: string;
  readonly activeSlot: number;
  readonly threads: ReadonlyArray<Thread>;
  readonly onSelectSlot: (slot: number) => void;
  readonly onClearSlot: (slot: number) => void;
  readonly onOpenThread: (thread: Thread) => void;
  readonly onDeleteThread: (thread: Thread) => void;
}

const SLOTS = [1, 2, 3, 4, 5] as const;

export function SessionsView({
  botName,
  activeSlot,
  threads,
  onSelectSlot,
  onClearSlot,
  onOpenThread,
  onDeleteThread,
}: SessionsViewProps) {
  const slotMap = new Map<number, Thread>();
  for (const t of threads) {
    if (t.workspaceSlot !== null && t.workspaceSlot >= 1 && t.workspaceSlot <= 5) {
      slotMap.set(t.workspaceSlot, t);
    }
  }
  const historyThreads = threads.filter(
    (t) => t.workspaceSlot === null || t.workspaceSlot < 1 || t.workspaceSlot > 5,
  );

  return (
    <div className="panel-stack" data-testid="panel-sessions">
      <div>
        <div className="panel-section-label">Active slots</div>
        <div className="panel-card">
          {SLOTS.map((slot) => {
            const thread = slotMap.get(slot) ?? null;
            const isActive = activeSlot === slot;
            return (
              <div key={slot} className="panel-row" data-testid={`session-slot-${slot}`}>
                <button
                  type="button"
                  className="panel-row-main"
                  onClick={() => onSelectSlot(slot)}
                >
                  <div className="row-title">
                    Slot {slot}
                    {isActive ? ' · Current' : ''}
                  </div>
                  <div className="row-sub row-truncate">
                    {thread ? thread.title : 'Empty'}
                  </div>
                </button>
                {thread && (
                  <button
                    type="button"
                    className="icon-circle"
                    aria-label={`Clear slot ${slot}`}
                    title="Clear slot"
                    data-testid={`session-clear-slot-${slot}`}
                    onClick={() => onClearSlot(slot)}
                  >
                    <X size={14} strokeWidth={1.6} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div>
        <div className="panel-section-label">History</div>
        <div className="panel-card">
          {historyThreads.length === 0 ? (
            <div className="panel-row">
              <div className="row-sub">No past conversations for {botName}.</div>
            </div>
          ) : (
            historyThreads.map((thread) => (
              <div key={thread.id} className="panel-row" data-testid={`session-history-${thread.id}`}>
                <button
                  type="button"
                  className="panel-row-main"
                  onClick={() => onOpenThread(thread)}
                >
                  <div className="row-title row-truncate">{thread.title}</div>
                  <div className="row-sub">
                    {new Date(thread.updatedAt).toLocaleDateString()}
                  </div>
                </button>
                <button
                  type="button"
                  className="icon-circle"
                  aria-label={`Delete ${thread.title}`}
                  title="Delete conversation"
                  data-testid={`session-delete-${thread.id}`}
                  onClick={() => onDeleteThread(thread)}
                >
                  <Trash2 size={14} strokeWidth={1.6} />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="panel-hint">
        Up to 5 conversations can stay open in slots at once. Older chats stay in History.
      </div>
    </div>
  );
}
