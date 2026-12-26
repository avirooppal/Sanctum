import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type WheelEvent,
} from 'react';
import { Download, History, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { Thread } from '@sanctum/contracts';

const WORKSPACE_SLOTS = [1, 2, 3, 4, 5] as const;

interface WorkspaceIndicatorProps {
  readonly activeSlot: number;
  readonly threads: readonly Thread[];
  readonly activeRunByThread: Readonly<Record<string, string | null>>;
  readonly waitingApprovalThreads: ReadonlySet<string>;
  readonly unreadThreadIds: ReadonlySet<string>;
  readonly onSelectSlot: (
    slot: number,
    options?: { createIfEmpty?: boolean },
  ) => Promise<void> | void;
  readonly onRenameThread: (threadId: string, title: string) => Promise<void>;
  readonly onClearSlot: (slot: number, thread: Thread) => Promise<void>;
  readonly onOpenHistoryThread: (threadId: string) => Promise<void>;
  readonly onRequestDeleteThread: (thread: Thread) => void;
  readonly onExportThread?: (threadId: string, format: 'markdown' | 'html') => Promise<void>;
}

type SlotStatus = 'idle' | 'working' | 'needs_you' | 'unread';

function formatHistoryDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function getSlotStatusLabel(
  hasThread: boolean,
  isActive: boolean,
  status: SlotStatus,
): string {
  if (!hasThread) {
    return isActive ? 'Active · Type below to start' : 'Click to start a new chat';
  }
  if (status === 'needs_you') return 'Waiting for you';
  if (status === 'working') return 'Working...';
  if (status === 'unread') return 'Unread reply';
  return isActive ? 'Active' : 'Idle';
}

export function WorkspaceIndicator({
  activeSlot,
  threads,
  activeRunByThread,
  waitingApprovalThreads,
  unreadThreadIds,
  onSelectSlot,
  onRenameThread,
  onClearSlot,
  onOpenHistoryThread,
  onRequestDeleteThread,
  onExportThread,
}: WorkspaceIndicatorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const cancelRenameRef = useRef(false);
  const tooltipId = useId();

  const [tooltipSlot, setTooltipSlot] = useState<number | null>(null);
  const [menuSlot, setMenuSlot] = useState<number | null>(null);
  const [renamingSlot, setRenamingSlot] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);

  const threadBySlot = useMemo(() => {
    const map = new Map<number, Thread>();
    for (const t of threads) {
      if (t.workspaceSlot != null && t.workspaceSlot >= 1 && t.workspaceSlot <= 5) {
        map.set(t.workspaceSlot, t);
      }
    }
    return map;
  }, [threads]);

  const historyThreads = useMemo(
    () =>
      threads
        .filter((t) => t.workspaceSlot == null)
        .slice()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [threads],
  );

  // Focus inline rename input when opened
  useEffect(() => {
    if (renamingSlot !== null) {
      cancelRenameRef.current = false;
      window.setTimeout(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      }, 0);
    }
  }, [renamingSlot]);

  // Dismiss menus / tooltip on outside click or Escape
  useEffect(() => {
    if (menuSlot === null && !historyOpen && tooltipSlot === null) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setMenuSlot(null);
        setHistoryOpen(false);
        setTooltipSlot(null);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (menuSlot !== null || historyOpen || tooltipSlot !== null) {
          setMenuSlot(null);
          setHistoryOpen(false);
          setTooltipSlot(null);
        }
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuSlot, historyOpen, tooltipSlot]);

  const getSlotMeta = (slot: number) => {
    const thread = threadBySlot.get(slot) ?? null;
    const isActive = slot === activeSlot;
    const needsYou = thread ? waitingApprovalThreads.has(thread.id) : false;
    const isWorking = thread ? !needsYou && Boolean(activeRunByThread[thread.id]) : false;
    const hasUnread = thread
      ? !isActive && !needsYou && !isWorking && unreadThreadIds.has(thread.id)
      : false;
    const status: SlotStatus = needsYou
      ? 'needs_you'
      : isWorking
        ? 'working'
        : hasUnread
          ? 'unread'
          : 'idle';
    const statusLabel = getSlotStatusLabel(Boolean(thread), isActive, status);
    return { thread, isActive, needsYou, isWorking, hasUnread, status, statusLabel };
  };

  const openContextMenu = (slot: number) => {
    setHistoryOpen(false);
    setTooltipSlot(null);
    setRenamingSlot(null);
    setMenuSlot((prev) => (prev === slot ? null : slot));
  };

  const startRename = (slot: number, thread: Thread) => {
    setMenuSlot(null);
    setHistoryOpen(false);
    setTooltipSlot(null);
    setRenamingSlot(slot);
    setRenameDraft(thread.title);
  };

  const commitRename = async (thread: Thread) => {
    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      setRenamingSlot(null);
      return;
    }
    const trimmed = renameDraft.trim();
    setRenamingSlot(null);
    if (!trimmed || trimmed === thread.title) return;
    await onRenameThread(thread.id, trimmed);
  };

  const handleRenameKeyDown = (e: KeyboardEvent<HTMLInputElement>, thread: Thread) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void commitRename(thread);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelRenameRef.current = true;
      setRenamingSlot(null);
    }
  };

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (menuSlot !== null || renamingSlot !== null || historyOpen) return;
    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (delta === 0) return;
    e.preventDefault();
    const step = delta > 0 ? 1 : -1;
    const nextSlot = ((activeSlot - 1 + step + 5) % 5) + 1;
    setTooltipSlot(null);
    void onSelectSlot(nextSlot, { createIfEmpty: false });
  };

  const menuThread = menuSlot !== null ? (threadBySlot.get(menuSlot) ?? null) : null;
  const renamingThread = renamingSlot !== null ? (threadBySlot.get(renamingSlot) ?? null) : null;
  const tooltipMeta =
    tooltipSlot !== null && menuSlot === null && renamingSlot === null && !historyOpen
      ? getSlotMeta(tooltipSlot)
      : null;

  return (
    <div className="workspace-float-wrap" ref={containerRef} data-testid="workspace-float-wrap">
      <div className="workspace-float-inner">
        <div
          className="workspace-pill"
          data-testid="workspace-indicator-pill"
          role="toolbar"
          aria-label="Workspace slots"
          onWheel={handleWheel}
        >
          {WORKSPACE_SLOTS.map((slot) => {
            const { thread, isActive, needsYou, hasUnread, status, statusLabel } =
              getSlotMeta(slot);
            const ariaLabel = thread
              ? `Workspace ${slot}: ${thread.title} — ${statusLabel}`
              : `Workspace ${slot}: Empty`;

            return (
              <button
                key={slot}
                type="button"
                className={`workspace-slot-btn ${isActive ? 'active' : ''} ${thread ? 'used' : 'empty'} status-${status}`.trim()}
                data-testid={`workspace-slot-${slot}`}
                data-slot={slot}
                data-slot-active={isActive ? 'true' : 'false'}
                data-slot-used={thread ? 'true' : 'false'}
                data-slot-status={status}
                data-thread-id={thread?.id ?? ''}
                data-thread-title={thread?.title ?? ''}
                aria-label={ariaLabel}
                aria-current={isActive ? 'true' : undefined}
                aria-describedby={tooltipMeta && tooltipSlot === slot ? tooltipId : undefined}
                onClick={() => {
                  setMenuSlot(null);
                  setHistoryOpen(false);
                  void onSelectSlot(slot, { createIfEmpty: true });
                }}
                onMouseEnter={() => setTooltipSlot(slot)}
                onMouseLeave={() => setTooltipSlot((cur) => (cur === slot ? null : cur))}
                onFocus={() => setTooltipSlot(slot)}
                onBlur={() => setTooltipSlot((cur) => (cur === slot ? null : cur))}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openContextMenu(slot);
                }}
                onKeyDown={(e) => {
                  if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                    e.preventDefault();
                    openContextMenu(slot);
                  } else if (e.key === 'Escape') {
                    setTooltipSlot(null);
                  }
                }}
              >
                {isActive ? (
                  <span className="workspace-slot-active-sq" aria-hidden="true" />
                ) : (
                  <span
                    className={`workspace-slot-num ${thread ? 'used' : 'empty'}`}
                    aria-hidden="true"
                  >
                    {slot}
                  </span>
                )}

                {needsYou && (
                  <span
                    className="workspace-slot-badge diamond"
                    data-testid={`workspace-slot-badge-${slot}`}
                    data-badge-shape="diamond"
                    aria-hidden="true"
                  />
                )}
                {!needsYou && hasUnread && (
                  <span
                    className="workspace-slot-badge circle"
                    data-testid={`workspace-slot-badge-${slot}`}
                    data-badge-shape="circle"
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="workspace-history-anchor">
          <button
            type="button"
            className={`workspace-history-btn ${historyOpen ? 'open' : ''}`.trim()}
            data-testid="workspace-history-btn"
            aria-label={
              historyThreads.length > 0
                ? `Chat history (${historyThreads.length})`
                : 'Chat history'
            }
            aria-expanded={historyOpen}
            title="Chat history"
            onClick={() => {
              setMenuSlot(null);
              setTooltipSlot(null);
              setRenamingSlot(null);
              setHistoryOpen((prev) => !prev);
            }}
          >
            <History size={14} strokeWidth={1.7} />
            {historyThreads.length > 0 && (
              <span className="workspace-history-count" data-testid="workspace-history-count">
                {historyThreads.length}
              </span>
            )}
          </button>

          {historyOpen && (
            <div
              className="workspace-popover workspace-history-popover"
              role="menu"
              aria-label="Chat history"
              data-testid="workspace-history-popover"
            >
              <div className="workspace-popover-heading">Chat history</div>
              {historyThreads.length === 0 ? (
                <div className="workspace-popover-empty" data-testid="workspace-history-empty">
                  No older chats yet
                </div>
              ) : (
                historyThreads.map((t) => (
                  <div key={t.id} className="workspace-history-row">
                    <button
                      type="button"
                      role="menuitem"
                      className="workspace-popover-item"
                      data-testid={`history-thread-${t.id}`}
                      onClick={() => {
                        setHistoryOpen(false);
                        void onOpenHistoryThread(t.id);
                      }}
                    >
                      <span className="row-truncate">{t.title}</span>
                      <span className="workspace-history-date">{formatHistoryDate(t.updatedAt)}</span>
                    </button>
                    <button
                      type="button"
                      className="icon-mini icon-mini-danger"
                      data-testid={`delete-history-thread-${t.id}`}
                      aria-label={`Delete ${t.title}`}
                      title={`Delete ${t.title} permanently`}
                      onClick={() => {
                        setHistoryOpen(false);
                        onRequestDeleteThread(t);
                      }}
                    >
                      <Trash2 size={13} strokeWidth={1.7} />
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        {tooltipMeta && tooltipSlot !== null && (
          <div
            id={tooltipId}
            role="tooltip"
            className="workspace-slot-tooltip"
            data-testid="workspace-slot-tooltip"
          >
            <span className="workspace-tooltip-title">
              {tooltipMeta.thread ? tooltipMeta.thread.title : 'Empty workspace'}
            </span>
            <span className="workspace-tooltip-sep" aria-hidden="true">
              ·
            </span>
            <span className={`workspace-tooltip-status status-${tooltipMeta.status}`}>
              {tooltipMeta.statusLabel}
            </span>
          </div>
        )}

        {menuSlot !== null && (
          <div
            className="workspace-popover"
            role="menu"
            aria-label={`Workspace ${menuSlot} actions`}
            data-testid="workspace-slot-menu"
          >
            <div className="workspace-popover-heading">
              Workspace {menuSlot}
              {menuThread ? ` · ${menuThread.title}` : ' · Empty'}
            </div>
            {menuThread ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="workspace-popover-item"
                  data-testid={`workspace-slot-rename-${menuSlot}`}
                  onClick={() => startRename(menuSlot, menuThread)}
                >
                  <Pencil size={13} strokeWidth={1.7} />
                  <span>Rename</span>
                </button>
                {onExportThread && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="workspace-popover-item"
                      data-testid={`workspace-slot-export-md-${menuSlot}`}
                      onClick={() => {
                        const tid = menuThread.id;
                        setMenuSlot(null);
                        void onExportThread(tid, 'markdown');
                      }}
                    >
                      <Download size={13} strokeWidth={1.7} />
                      <span>Export Markdown</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="workspace-popover-item"
                      data-testid={`workspace-slot-export-html-${menuSlot}`}
                      onClick={() => {
                        const tid = menuThread.id;
                        setMenuSlot(null);
                        void onExportThread(tid, 'html');
                      }}
                    >
                      <Download size={13} strokeWidth={1.7} />
                      <span>Export HTML</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="workspace-popover-item"
                  data-testid={`workspace-slot-clear-${menuSlot}`}
                  onClick={() => {
                    const targetSlot = menuSlot;
                    const targetThread = menuThread;
                    setMenuSlot(null);
                    void onClearSlot(targetSlot, targetThread);
                  }}
                >
                  <X size={13} strokeWidth={1.7} />
                  <span>Clear slot</span>
                </button>
                <div className="workspace-popover-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="workspace-popover-item danger"
                  data-testid={`workspace-slot-delete-${menuSlot}`}
                  onClick={() => {
                    const targetThread = menuThread;
                    setMenuSlot(null);
                    onRequestDeleteThread(targetThread);
                  }}
                >
                  <Trash2 size={13} strokeWidth={1.7} />
                  <span>Delete chat...</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                role="menuitem"
                className="workspace-popover-item"
                data-testid={`workspace-slot-new-${menuSlot}`}
                onClick={() => {
                  const targetSlot = menuSlot;
                  setMenuSlot(null);
                  void onSelectSlot(targetSlot, { createIfEmpty: true });
                }}
              >
                <Plus size={13} strokeWidth={1.7} />
                <span>Start new chat here</span>
              </button>
            )}
          </div>
        )}

        {renamingSlot !== null && renamingThread && (
          <div className="workspace-popover workspace-rename-popover" data-testid="workspace-rename-popover">
            <label className="workspace-popover-heading" htmlFor="workspace-rename-input">
              Rename Workspace {renamingSlot}
            </label>
            <input
              id="workspace-rename-input"
              ref={renameInputRef}
              type="text"
              className="workspace-rename-input"
              data-testid="workspace-rename-input"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void commitRename(renamingThread)}
              onKeyDown={(e) => handleRenameKeyDown(e, renamingThread)}
              aria-label={`Rename workspace ${renamingSlot}`}
            />
          </div>
        )}
      </div>
    </div>
  );
}
