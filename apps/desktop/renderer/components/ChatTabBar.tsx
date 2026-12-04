import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  History,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import type { Thread } from '@sanctum/contracts';

interface ChatTabBarProps {
  readonly threads: readonly Thread[];
  readonly activeThreadId: string | null;
  readonly activeRunByThread: Readonly<Record<string, string | null>>;
  readonly waitingApprovalThreads: ReadonlySet<string>;
  readonly onSelectTab: (threadId: string) => void;
  readonly onNewTab: () => void;
  readonly onRenameTab: (threadId: string, title: string) => Promise<void>;
  readonly onReorderTabs: (orderedThreadIds: string[]) => Promise<void>;
  readonly onCloseTab: (threadId: string) => Promise<void>;
  readonly onReopenTab: (threadId: string) => Promise<void>;
  readonly onRequestDeleteTab: (thread: Thread) => void;
}

export function ChatTabBar({
  threads,
  activeThreadId,
  activeRunByThread,
  waitingApprovalThreads,
  onSelectTab,
  onNewTab,
  onRenameTab,
  onReorderTabs,
  onCloseTab,
  onReopenTab,
  onRequestDeleteTab,
}: ChatTabBarProps) {
  const openTabs = threads.filter((t) => t.tabOpen !== false);
  const closedTabs = threads.filter((t) => t.tabOpen === false);

  const stripRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [menuTabId, setMenuTabId] = useState<string | null>(null);
  const [closedMenuOpen, setClosedMenuOpen] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollButtons = useCallback(() => {
    const el = stripRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    updateScrollButtons();
    const el = stripRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(() => updateScrollButtons());
    obs.observe(el);
    return () => obs.disconnect();
  }, [openTabs.length, updateScrollButtons]);

  // Keep active tab scrolled into view when switched
  useEffect(() => {
    if (!activeThreadId || !stripRef.current) return;
    const activeEl = stripRef.current.querySelector<HTMLElement>(
      `[data-testid="chat-tab-${activeThreadId}"]`,
    );
    activeEl?.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
  }, [activeThreadId]);

  useEffect(() => {
    if (renamingId) {
      window.setTimeout(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      }, 0);
    }
  }, [renamingId]);

  // Dismiss popovers on outside click or Escape
  useEffect(() => {
    if (!menuTabId && !closedMenuOpen && !overflowMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setMenuTabId(null);
        setClosedMenuOpen(false);
        setOverflowMenuOpen(false);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuTabId(null);
        setClosedMenuOpen(false);
        setOverflowMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuTabId, closedMenuOpen, overflowMenuOpen]);

  const startRename = (tab: Thread) => {
    setMenuTabId(null);
    setRenamingId(tab.id);
    setRenameDraft(tab.title);
  };

  const commitRename = async (tab: Thread) => {
    const trimmed = renameDraft.trim();
    setRenamingId(null);
    if (!trimmed || trimmed === tab.title) return;
    await onRenameTab(tab.id, trimmed);
  };

  const handleRenameKeyDown = (e: KeyboardEvent<HTMLInputElement>, tab: Thread) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void commitRename(tab);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setRenamingId(null);
    }
  };

  const moveTabByOffset = async (tabId: string, delta: -1 | 1) => {
    const idx = openTabs.findIndex((t) => t.id === tabId);
    const nextIdx = idx + delta;
    if (idx === -1 || nextIdx < 0 || nextIdx >= openTabs.length) return;
    const reorderedOpen = [...openTabs];
    const [moved] = reorderedOpen.splice(idx, 1);
    reorderedOpen.splice(nextIdx, 0, moved!);
    const orderedIds = [
      ...reorderedOpen.map((t) => t.id),
      ...closedTabs.map((t) => t.id),
    ];
    setMenuTabId(null);
    await onReorderTabs(orderedIds);
  };

  const handleDropOnTab = async (e: DragEvent<HTMLDivElement>, targetTabId: string) => {
    e.preventDefault();
    const sourceId = draggedId;
    setDraggedId(null);
    setDragOverId(null);
    if (!sourceId || sourceId === targetTabId) return;
    const fromIdx = openTabs.findIndex((t) => t.id === sourceId);
    const toIdx = openTabs.findIndex((t) => t.id === targetTabId);
    if (fromIdx === -1 || toIdx === -1) return;
    const reorderedOpen = [...openTabs];
    const [moved] = reorderedOpen.splice(fromIdx, 1);
    reorderedOpen.splice(toIdx, 0, moved!);
    const orderedIds = [
      ...reorderedOpen.map((t) => t.id),
      ...closedTabs.map((t) => t.id),
    ];
    await onReorderTabs(orderedIds);
  };

  const menuTab = menuTabId ? openTabs.find((t) => t.id === menuTabId) ?? null : null;
  const menuTabIndex = menuTab ? openTabs.findIndex((t) => t.id === menuTab.id) : -1;

  return (
    <div className="chat-tab-bar" ref={containerRef} data-testid="chat-tab-bar">
      {canScrollLeft && (
        <button
          type="button"
          className="tab-scroll-btn"
          data-testid="chat-tabs-scroll-left"
          aria-label="Scroll tabs left"
          onClick={() => stripRef.current?.scrollBy({ left: -160, behavior: 'smooth' })}
        >
          <ChevronLeft size={14} strokeWidth={1.8} />
        </button>
      )}

      <div
        ref={stripRef}
        className="chat-tab-strip"
        role="tablist"
        aria-label="Conversation tabs"
        onScroll={updateScrollButtons}
      >
        {openTabs.map((tab) => {
          const isActive = tab.id === activeThreadId;
          const isRenaming = renamingId === tab.id;
          const needsYou = waitingApprovalThreads.has(tab.id);
          const isWorking = !needsYou && Boolean(activeRunByThread[tab.id]);
          const tabStatus = needsYou ? 'needs_you' : isWorking ? 'working' : 'idle';

          return (
            <div
              key={tab.id}
              data-testid={`chat-tab-${tab.id}`}
              data-tab-title={tab.title}
              data-tab-status={tabStatus}
              data-active={isActive ? 'true' : 'false'}
              className={`chat-tab ${isActive ? 'active' : ''} ${dragOverId === tab.id ? 'drag-over' : ''}`}
              draggable={!isRenaming}
              onDragStart={() => setDraggedId(tab.id)}
              onDragOver={(e) => {
                if (draggedId && draggedId !== tab.id) {
                  e.preventDefault();
                  setDragOverId(tab.id);
                }
              }}
              onDragLeave={() => {
                if (dragOverId === tab.id) setDragOverId(null);
              }}
              onDrop={(e) => void handleDropOnTab(e, tab.id)}
              onDragEnd={() => {
                setDraggedId(null);
                setDragOverId(null);
              }}
            >
              {isRenaming ? (
                <input
                  ref={renameInputRef}
                  type="text"
                  className="chat-tab-rename-input"
                  data-testid={`chat-tab-rename-input-${tab.id}`}
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={() => void commitRename(tab)}
                  onKeyDown={(e) => handleRenameKeyDown(e, tab)}
                  aria-label="Rename tab"
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="chat-tab-trigger"
                  data-testid={`chat-tab-trigger-${tab.id}`}
                  onClick={() => onSelectTab(tab.id)}
                  onDoubleClick={() => startRename(tab)}
                  title={tab.title}
                >
                  {needsYou && (
                    <span
                      className="status-dot amber chat-tab-status-dot"
                      data-testid={`chat-tab-status-${tab.id}`}
                      aria-label="Waiting for approval"
                      title="Waiting for your approval"
                    />
                  )}
                  {isWorking && (
                    <span
                      className="status-dot working chat-tab-status-dot"
                      data-testid={`chat-tab-status-${tab.id}`}
                      aria-label="Working in background"
                      title="Working"
                    />
                  )}
                  <span className="chat-tab-title">{tab.title}</span>
                </button>
              )}

              {!isRenaming && (
                <div className="chat-tab-actions">
                  <button
                    type="button"
                    className="chat-tab-icon-btn"
                    data-testid={`chat-tab-menu-btn-${tab.id}`}
                    aria-label={`Tab actions for ${tab.title}`}
                    title="Tab options"
                    onClick={(e) => {
                      e.stopPropagation();
                      setClosedMenuOpen(false);
                      setOverflowMenuOpen(false);
                      setMenuTabId((prev) => (prev === tab.id ? null : tab.id));
                    }}
                  >
                    <MoreHorizontal size={12} strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    className="chat-tab-icon-btn"
                    data-testid={`chat-tab-close-${tab.id}`}
                    aria-label={`Close ${tab.title}`}
                    title="Close tab (keeps chat history)"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuTabId(null);
                      void onCloseTab(tab.id);
                    }}
                  >
                    <X size={12} strokeWidth={1.8} />
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {canScrollRight && (
        <button
          type="button"
          className="tab-scroll-btn"
          data-testid="chat-tabs-scroll-right"
          aria-label="Scroll tabs right"
          onClick={() => stripRef.current?.scrollBy({ left: 160, behavior: 'smooth' })}
        >
          <ChevronRight size={14} strokeWidth={1.8} />
        </button>
      )}

      <div className="chat-tab-bar-controls">
        <button
          type="button"
          className="tab-bar-action-btn"
          data-testid="new-chat-tab-btn"
          aria-label="New chat tab"
          title="New chat tab"
          onClick={onNewTab}
        >
          <Plus size={14} strokeWidth={1.9} />
        </button>

        {openTabs.length > 1 && (
          <button
            type="button"
            className="tab-bar-action-btn"
            data-testid="chat-tabs-overflow-btn"
            aria-label="All open tabs"
            aria-expanded={overflowMenuOpen}
            title="All open tabs"
            onClick={() => {
              setMenuTabId(null);
              setClosedMenuOpen(false);
              setOverflowMenuOpen((prev) => !prev);
            }}
          >
            <ChevronDown size={14} strokeWidth={1.8} />
          </button>
        )}

        <button
          type="button"
          className="tab-bar-action-btn tab-bar-history-btn"
          data-testid="closed-tabs-btn"
          aria-label="Closed chats"
          aria-expanded={closedMenuOpen}
          title="Closed chats"
          onClick={() => {
            setMenuTabId(null);
            setOverflowMenuOpen(false);
            setClosedMenuOpen((prev) => !prev);
          }}
        >
          <History size={14} strokeWidth={1.7} />
          {closedTabs.length > 0 && (
            <span className="tab-history-count" data-testid="closed-tabs-count">
              {closedTabs.length}
            </span>
          )}
        </button>
      </div>

      {menuTab && (
        <div
          className="tab-popover-menu"
          role="menu"
          data-testid={`chat-tab-menu-${menuTab.id}`}
        >
          <button
            type="button"
            role="menuitem"
            className="tab-popover-item"
            data-testid={`chat-tab-rename-action-${menuTab.id}`}
            onClick={() => startRename(menuTab)}
          >
            <Pencil size={13} strokeWidth={1.7} />
            <span>Rename</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="tab-popover-item"
            data-testid={`chat-tab-move-left-${menuTab.id}`}
            disabled={menuTabIndex <= 0}
            onClick={() => void moveTabByOffset(menuTab.id, -1)}
          >
            <ChevronLeft size={13} strokeWidth={1.7} />
            <span>Move left</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="tab-popover-item"
            data-testid={`chat-tab-move-right-${menuTab.id}`}
            disabled={menuTabIndex === -1 || menuTabIndex >= openTabs.length - 1}
            onClick={() => void moveTabByOffset(menuTab.id, 1)}
          >
            <ChevronRight size={13} strokeWidth={1.7} />
            <span>Move right</span>
          </button>
          <div className="tab-popover-divider" />
          <button
            type="button"
            role="menuitem"
            className="tab-popover-item"
            data-testid={`chat-tab-close-action-${menuTab.id}`}
            onClick={() => {
              setMenuTabId(null);
              void onCloseTab(menuTab.id);
            }}
          >
            <X size={13} strokeWidth={1.7} />
            <span>Close tab</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="tab-popover-item danger"
            data-testid={`chat-tab-delete-action-${menuTab.id}`}
            onClick={() => {
              setMenuTabId(null);
              onRequestDeleteTab(menuTab);
            }}
          >
            <Trash2 size={13} strokeWidth={1.7} />
            <span>Delete chat...</span>
          </button>
        </div>
      )}

      {overflowMenuOpen && (
        <div
          className="tab-popover-menu tab-popover-right"
          role="menu"
          data-testid="chat-tabs-overflow-menu"
        >
          <div className="tab-popover-heading">Open tabs ({openTabs.length})</div>
          {openTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="menuitem"
              className={`tab-popover-item ${t.id === activeThreadId ? 'active' : ''}`}
              data-testid={`overflow-tab-item-${t.id}`}
              onClick={() => {
                setOverflowMenuOpen(false);
                onSelectTab(t.id);
              }}
            >
              <span className="row-truncate">{t.title}</span>
            </button>
          ))}
        </div>
      )}

      {closedMenuOpen && (
        <div
          className="tab-popover-menu tab-popover-right"
          role="menu"
          data-testid="closed-tabs-popover"
        >
          <div className="tab-popover-heading">Closed chats</div>
          {closedTabs.length === 0 ? (
            <div className="tab-popover-empty">No closed chats</div>
          ) : (
            closedTabs.map((t) => (
              <div key={t.id} className="closed-tab-row">
                <button
                  type="button"
                  className="tab-popover-item"
                  data-testid={`reopen-tab-${t.id}`}
                  onClick={() => {
                    setClosedMenuOpen(false);
                    void onReopenTab(t.id);
                  }}
                >
                  <span className="row-truncate">{t.title}</span>
                </button>
                <button
                  type="button"
                  className="icon-mini icon-mini-danger"
                  data-testid={`delete-closed-tab-${t.id}`}
                  aria-label={`Delete ${t.title}`}
                  title={`Delete ${t.title} permanently`}
                  onClick={() => {
                    setClosedMenuOpen(false);
                    onRequestDeleteTab(t);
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
  );
}
