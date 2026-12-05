import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowRightLeft,
  ArrowUp,
  History,
  PanelLeft,
  Pencil,
  Plus,
  Square,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  Approval,
  Bot,
  BotDeletePreview,
  ChatBackground,
  Message,
  ProtocolEvent,
  ProviderId,
  RunStatus,
  SearchResult,
  Thread,
} from '@sanctum/contracts';
import { ApprovalCard } from './components/ApprovalCard.js';
import { BotAvatar } from './components/BotAvatar.js';
import { ChatTabBar } from './components/ChatTabBar.js';
import { ConfirmDeleteModal } from './components/ConfirmDeleteModal.js';
import { ContactSidebar } from './components/ContactSidebar.js';
import { CreateBotModal } from './components/CreateBotModal.js';
import { MarkdownMessage } from './components/MarkdownMessage.js';
import { OnboardingWizard } from './components/OnboardingWizard.js';
import { RightPanelShell } from './components/RightPanelShell.js';
import { SettingsModal } from './components/SettingsModal.js';
import { TransferBotModal } from './components/TransferBotModal.js';
import { UniversalSearchModal } from './components/UniversalSearchModal.js';
import {
  getBotAccent,
  type CreateBotInput,
  type SettingsTabId,
  type ThemeMode,
} from './types.js';
import {
  DEFAULT_CHAT_BACKGROUND,
  getBackgroundLayerStyle,
  getBackgroundScrimStyle,
  parseBotBackground,
} from './utils/chat-background.js';

function getInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem('sanctum-theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore storage errors
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function summarizePlain(contentMd: string): string {
  return contentMd
    .replace(/^#+\s+/gm, '')
    .replace(/[`*_~>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);
}

type DeleteConfirmState =
  | { kind: 'bot'; bot: Bot; preview: BotDeletePreview | null; loading: boolean }
  | { kind: 'tab'; thread: Thread; messageCount: number | null; loading: boolean }
  | { kind: 'message'; threadId: string; message: Message };

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [bots, setBots] = useState<Bot[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [threadsByBot, setThreadsByBot] = useState<Record<string, Thread[]>>({});
  const [activeThreadIdByBot, setActiveThreadIdByBot] = useState<Record<string, string | null>>({});
  const [messagesByThread, setMessagesByThread] = useState<Record<string, Message[]>>({});
  const [approvalsByBot, setApprovalsByBot] = useState<Record<string, Approval[]>>({});
  const [approvalThreadById, setApprovalThreadById] = useState<Record<string, string>>({});
  const [botPreviews, setBotPreviews] = useState<Record<string, string>>({});
  const [streamingByThread, setStreamingByThread] = useState<Record<string, string>>({});
  const [stepProgressByThread, setStepProgressByThread] = useState<Record<string, string>>({});
  const [activeRunByThread, setActiveRunByThread] = useState<Record<string, string | null>>({});
  const [runStatusByThread, setRunStatusByThread] = useState<Record<string, RunStatus | null>>({});
  const [systemBanner, setSystemBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<Bot | null>(null);
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [transferBannerDismissed, setTransferBannerDismissed] = useState(false);
  const [legacyPreview, setLegacyPreview] = useState<BotDeletePreview | null>(null);
  const [legacyPreviewLoading, setLegacyPreviewLoading] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('apps');
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingChecked, setOnboardingChecked] = useState(false);
  const [offlineMode, setOfflineMode] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendingThreadId, setSendingThreadId] = useState<string | null>(null);

  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingMessageDraft, setEditingMessageDraft] = useState('');
  const [editingMessageBusy, setEditingMessageBusy] = useState(false);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);

  const [globalBackground, setGlobalBackground] = useState<ChatBackground>(DEFAULT_CHAT_BACKGROUND);
  const [resolvedBgImages, setResolvedBgImages] = useState<Record<string, string>>({});

  const subscribedThreadsRef = useRef<Set<string>>(new Set());
  const runThreadByIdRef = useRef<Record<string, string>>({});
  const botsRef = useRef<Bot[]>(bots);
  botsRef.current = bots;
  const threadsByBotRef = useRef<Record<string, Thread[]>>(threadsByBot);
  threadsByBotRef.current = threadsByBot;
  const activeThreadIdByBotRef = useRef<Record<string, string | null>>(activeThreadIdByBot);
  activeThreadIdByBotRef.current = activeThreadIdByBot;
  const resolvedBgImagesRef = useRef<Record<string, string>>(resolvedBgImages);
  resolvedBgImagesRef.current = resolvedBgImages;
  const fetchingBgImagesRef = useRef<Set<string>>(new Set());
  const pendingJumpRef = useRef<{ threadId: string; messageId: string } | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const justJumpedRef = useRef<boolean>(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const selectedBot = useMemo(
    () => bots.find((b) => b.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const botThreads = useMemo(
    () => (selectedBot ? (threadsByBot[selectedBot.id] ?? []) : []),
    [selectedBot, threadsByBot],
  );
  const openTabs = useMemo(() => botThreads.filter((t) => t.tabOpen !== false), [botThreads]);
  const closedTabs = useMemo(() => botThreads.filter((t) => t.tabOpen === false), [botThreads]);

  const activeThreadId = selectedBot ? (activeThreadIdByBot[selectedBot.id] ?? null) : null;
  const activeMessages = useMemo(
    () => (activeThreadId ? (messagesByThread[activeThreadId] ?? []) : []),
    [activeThreadId, messagesByThread],
  );

  const botApprovals = useMemo(
    () => (selectedBot ? (approvalsByBot[selectedBot.id] ?? []) : []),
    [selectedBot, approvalsByBot],
  );

  const activeApprovals = useMemo(() => {
    if (!activeThreadId) return [];
    return botApprovals.filter((a) => {
      const mappedThread = approvalThreadById[a.id] ?? runThreadByIdRef.current[a.runId];
      return !mappedThread || mappedThread === activeThreadId;
    });
  }, [activeThreadId, botApprovals, approvalThreadById]);

  const waitingApprovalThreads = useMemo(() => {
    const set = new Set<string>();
    for (const [threadId, status] of Object.entries(runStatusByThread)) {
      if (status === 'waiting_approval') {
        set.add(threadId);
      }
    }
    for (const list of Object.values(approvalsByBot)) {
      for (const a of list) {
        if (a.status !== 'pending') continue;
        const tid = approvalThreadById[a.id] ?? runThreadByIdRef.current[a.runId];
        if (tid) set.add(tid);
      }
    }
    return set;
  }, [approvalsByBot, approvalThreadById, runStatusByThread]);

  const activeStreamingText = activeThreadId ? (streamingByThread[activeThreadId] ?? '') : '';
  const activeStepProgress = activeThreadId ? (stepProgressByThread[activeThreadId] ?? '') : '';
  const activeRunId = activeThreadId ? (activeRunByThread[activeThreadId] ?? null) : null;

  const hasPendingApproval = useMemo(
    () => activeApprovals.some((a) => a.status === 'pending'),
    [activeApprovals],
  );
  const lastActiveMessage = activeMessages[activeMessages.length - 1];
  const waitingForReply =
    (sending && sendingThreadId === activeThreadId) ||
    (Boolean(activeRunId) && lastActiveMessage?.senderType !== 'bot');
  const showTypingIndicator =
    Boolean(activeThreadId) &&
    waitingForReply &&
    !activeStreamingText &&
    !hasPendingApproval;

  const legacySanctumBot = useMemo(
    () => bots.find((b) => b.name.trim().toLowerCase() === 'sanctum') ?? null,
    [bots],
  );
  const transferTargetBots = useMemo(
    () => (legacySanctumBot ? bots.filter((b) => b.id !== legacySanctumBot.id) : []),
    [bots, legacySanctumBot],
  );

  const hasActiveRuns = useMemo(
    () =>
      bots.some((b) => b.status === 'working') ||
      Object.values(activeRunByThread).some((r) => Boolean(r)),
    [bots, activeRunByThread],
  );

  const defaultProviderId: ProviderId = bots[0]?.providerId ?? 'mock';
  const defaultModelId = bots[0]?.modelId ?? 'qwen3:4b';

  const effectiveBackground = useMemo(() => {
    const botBg = selectedBot ? parseBotBackground(selectedBot.backgroundJson) : null;
    return botBg ?? globalBackground;
  }, [selectedBot, globalBackground]);

  const ensureBackgroundImageUrl = useCallback((filename: string) => {
    if (!filename || !window.sanctum) return;
    if (resolvedBgImagesRef.current[filename] || fetchingBgImagesRef.current.has(filename)) return;
    fetchingBgImagesRef.current.add(filename);
    void window.sanctum
      .getBackgroundImageUrl(filename)
      .then((res) => {
        if (res.ok && res.data.dataUrl) {
          setResolvedBgImages((prev) => ({ ...prev, [filename]: res.data.dataUrl! }));
        }
      })
      .catch(() => {
        // ignore transient image load failures
      })
      .finally(() => {
        fetchingBgImagesRef.current.delete(filename);
      });
  }, []);

  useEffect(() => {
    if (effectiveBackground.kind === 'image' && effectiveBackground.imageFilename) {
      ensureBackgroundImageUrl(effectiveBackground.imageFilename);
    }
  }, [effectiveBackground, ensureBackgroundImageUrl]);

  const subscribeThreadSafe = useCallback(async (threadId: string) => {
    if (!window.sanctum || subscribedThreadsRef.current.has(threadId)) return;
    subscribedThreadsRef.current.add(threadId);
    try {
      await window.sanctum.subscribeThread(threadId, 0);
    } catch {
      subscribedThreadsRef.current.delete(threadId);
    }
  }, []);

  const unsubscribeThreadSafe = useCallback((threadId: string) => {
    if (!window.sanctum || !subscribedThreadsRef.current.has(threadId)) return;
    subscribedThreadsRef.current.delete(threadId);
    void window.sanctum.unsubscribeThread(threadId);
  }, []);

  // Sync theme and selected bot accent onto <html> and native window titlebar overlay
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem('sanctum-theme', theme);
    } catch {
      // ignore
    }
    void window.sanctum?.setWindowTheme?.(theme);
  }, [theme]);

  // Load delete-preview counts when a legacy "Sanctum" bot is present
  useEffect(() => {
    if (!legacySanctumBot || !window.sanctum || (transferBannerDismissed && !transferModalOpen)) {
      return;
    }
    let cancelled = false;
    setLegacyPreviewLoading(true);
    void window.sanctum
      .getBotDeletePreview(legacySanctumBot.id)
      .then((res) => {
        if (!cancelled && res.ok && res.data.preview) {
          setLegacyPreview(res.data.preview);
        }
      })
      .catch(() => {
        // ignore transient errors
      })
      .finally(() => {
        if (!cancelled) {
          setLegacyPreviewLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [legacySanctumBot, transferBannerDismissed, transferModalOpen]);

  useEffect(() => {
    const accent = selectedBot ? getBotAccent(selectedBot) : 'cobalt';
    document.documentElement.setAttribute('data-accent', accent);
  }, [selectedBot]);

  // Sync Glanceable Overlay pill whenever bot statuses change
  useEffect(() => {
    if (!window.sanctum) return;
    const needsYouBot = bots.find((b) => b.status === 'needs_you');
    const workingBot = bots.find((b) => b.status === 'working');
    if (needsYouBot) {
      void window.sanctum.updateOverlay({
        visible: true,
        botId: needsYouBot.id,
        botName: needsYouBot.name,
        status: 'needs_you',
        text: `${needsYouBot.name} needs a yes`,
      });
    } else if (workingBot) {
      void window.sanctum.updateOverlay({
        visible: true,
        botId: workingBot.id,
        botName: workingBot.name,
        status: 'working',
        text: `${workingBot.name} is working...`,
      });
    } else {
      void window.sanctum.updateOverlay({
        visible: false,
        botId: null,
        botName: 'Sanctum',
        status: 'idle',
        text: 'All bots idle',
      });
    }
  }, [bots]);

  const loadBots = useCallback(async () => {
    if (!window.sanctum) {
      setLoading(false);
      return;
    }
    try {
      const [res, healthRes, bgRes] = await Promise.all([
        window.sanctum.listBots(),
        window.sanctum.getHealth(),
        window.sanctum.getGlobalBackground(),
      ]);
      if (healthRes.ok && typeof healthRes.data.offlineMode === 'boolean') {
        setOfflineMode(healthRes.data.offlineMode);
      }
      if (bgRes.ok && bgRes.data.background) {
        setGlobalBackground(bgRes.data.background);
      }
      if (res.ok && Array.isArray(res.data.bots)) {
        const list = res.data.bots;
        setBots(list);
        setSelectedBotId((prev) => {
          if (prev && list.some((b) => b.id === prev)) return prev;
          return list[0]?.id ?? null;
        });
        if (!onboardingChecked) {
          setOnboardingChecked(true);
          if (list.length === 0) {
            setOnboardingOpen(true);
          }
        }
        setErrorBanner(null);
      } else {
        setErrorBanner('Could not reach the local Sanctum daemon.');
      }
    } catch {
      setErrorBanner('Could not reach the local Sanctum daemon.');
    } finally {
      setLoading(false);
    }
  }, [onboardingChecked]);

  useEffect(() => {
    void loadBots();
  }, [loadBots]);

  // Load threads for selected bot, pick/restore active tab, fetch messages + approvals, subscribe SSE
  useEffect(() => {
    if (!selectedBotId || !window.sanctum) return;
    const botSnapshot = botsRef.current.find((b) => b.id === selectedBotId);
    const botId = selectedBotId;
    const botName = botSnapshot?.name ?? 'Chat';
    let cancelled = false;

    const initBotThreads = async () => {
      try {
        const threadsRes = await window.sanctum.listThreads(botId);
        if (cancelled) return;
        let threads = threadsRes.ok && Array.isArray(threadsRes.data.threads)
          ? threadsRes.data.threads
          : [];

        if (threads.length === 0) {
          const createdRes = await window.sanctum.createThread({
            title: botName,
            primaryBotId: botId,
            kind: 'direct',
            tabOpen: true,
            isActiveTab: true,
          });
          if (cancelled) return;
          if (createdRes.ok && createdRes.data.thread) {
            threads = [createdRes.data.thread];
          }
        }

        threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: threads };
        setThreadsByBot((prev) => ({ ...prev, [botId]: threads }));

        const currentOpen = threads.filter((t) => t.tabOpen !== false);
        const existingActive = activeThreadIdByBotRef.current[botId];
        let chosenId: string | null = null;
        if (existingActive && currentOpen.some((t) => t.id === existingActive)) {
          chosenId = existingActive;
        } else {
          const persistedActive = currentOpen.find((t) => t.isActiveTab) ?? currentOpen[0] ?? null;
          chosenId = persistedActive?.id ?? null;
        }

        activeThreadIdByBotRef.current = { ...activeThreadIdByBotRef.current, [botId]: chosenId };
        setActiveThreadIdByBot((prev) => ({ ...prev, [botId]: chosenId }));

        // Subscribe to all open tabs of this bot so background tabs report working / needs_you live
        await Promise.all(currentOpen.map((t) => subscribeThreadSafe(t.id)));
        if (cancelled) return;

        const apprPromise = window.sanctum.listApprovals(botId);
        const msgsPromise = chosenId ? window.sanctum.listMessages(chosenId, 0) : Promise.resolve(null);
        const [apprRes, msgsRes] = await Promise.all([apprPromise, msgsPromise]);
        if (cancelled) return;

        if (msgsRes && msgsRes.ok && Array.isArray(msgsRes.data.messages) && chosenId) {
          const msgs = msgsRes.data.messages;
          setMessagesByThread((prev) => ({ ...prev, [chosenId!]: msgs }));
          const lastMsg = msgs[msgs.length - 1];
          if (lastMsg) {
            setBotPreviews((prev) => ({
              ...prev,
              [botId]: summarizePlain(lastMsg.contentMd),
            }));
          }
        }

        if (apprRes.ok && Array.isArray(apprRes.data.approvals)) {
          setApprovalsByBot((prev) => ({ ...prev, [botId]: apprRes.data.approvals! }));
        }
      } catch {
        if (!cancelled) {
          setErrorBanner('Could not load conversation history.');
        }
      }
    };

    void initBotThreads();

    return () => {
      cancelled = true;
    };
  }, [selectedBotId, subscribeThreadSafe]);

  // Clear inline message edit when switching tabs or bots
  useEffect(() => {
    setEditingMessageId(null);
    setEditingMessageDraft('');
  }, [activeThreadId, selectedBotId]);

  // Subscribe to daemon Protocol v1 events, Global Stop, and Overlay focus
  useEffect(() => {
    if (!window.sanctum) return;

    const unsubEvents = window.sanctum.onProtocolEvent((ev: ProtocolEvent) => {
      switch (ev.type) {
        case 'message_created': {
          const msg = ev.message;
          setMessagesByThread((prev) => {
            const list = prev[msg.threadId] ?? [];
            if (list.some((m) => m.id === msg.id)) return prev;
            return { ...prev, [msg.threadId]: [...list, msg] };
          });
          if (msg.senderType === 'bot') {
            setStreamingByThread((prev) => ({ ...prev, [msg.threadId]: '' }));
            setStepProgressByThread((prev) => ({ ...prev, [msg.threadId]: '' }));
          }
          if (msg.senderBotId) {
            setBotPreviews((prev) => ({
              ...prev,
              [msg.senderBotId!]: summarizePlain(msg.contentMd),
            }));
          }
          break;
        }
        case 'token_delta': {
          if (ev.threadId) {
            setStreamingByThread((prev) => ({
              ...prev,
              [ev.threadId!]: (prev[ev.threadId!] ?? '') + ev.text,
            }));
          }
          break;
        }
        case 'tool_call_started': {
          if (ev.threadId) {
            setStepProgressByThread((prev) => ({
              ...prev,
              [ev.threadId!]: ev.summary || `Running ${ev.toolName}...`,
            }));
          }
          break;
        }
        case 'tool_call_finished': {
          if (ev.threadId) {
            setStepProgressByThread((prev) => ({
              ...prev,
              [ev.threadId!]: ev.ok ? ev.summary : `${ev.toolName} failed`,
            }));
          }
          break;
        }
        case 'approval_requested': {
          const appr = ev.approval;
          const mappedThreadId = ev.threadId ?? runThreadByIdRef.current[appr.runId];
          if (mappedThreadId) {
            setApprovalThreadById((prev) => ({ ...prev, [appr.id]: mappedThreadId }));
          }
          setApprovalsByBot((prev) => {
            const existing = prev[appr.botId] ?? [];
            if (existing.some((a) => a.id === appr.id)) return prev;
            return { ...prev, [appr.botId]: [...existing, appr] };
          });
          setBotPreviews((prev) => ({
            ...prev,
            [appr.botId]: appr.summaryText,
          }));
          break;
        }
        case 'approval_resolved': {
          setApprovalsByBot((prev) => {
            const next: Record<string, Approval[]> = {};
            for (const [botId, list] of Object.entries(prev)) {
              next[botId] = list.map((a) =>
                a.id === ev.approvalId
                  ? { ...a, status: ev.decision, resolvedAt: ev.timestamp }
                  : a,
              );
            }
            return next;
          });
          break;
        }
        case 'bot_status_changed': {
          setBots((prev) =>
            prev.map((b) => (b.id === ev.botId ? { ...b, status: ev.status } : b)),
          );
          break;
        }
        case 'run_status_changed': {
          if (ev.threadId) {
            runThreadByIdRef.current[ev.runId] = ev.threadId;
            setRunStatusByThread((prev) => ({ ...prev, [ev.threadId!]: ev.status }));
            if (ev.status === 'running' || ev.status === 'queued' || ev.status === 'waiting_approval') {
              setActiveRunByThread((prev) => ({ ...prev, [ev.threadId!]: ev.runId }));
            } else {
              setActiveRunByThread((prev) => ({ ...prev, [ev.threadId!]: null }));
              setStepProgressByThread((prev) => ({ ...prev, [ev.threadId!]: '' }));
              setStreamingByThread((prev) => ({ ...prev, [ev.threadId!]: '' }));
              if (ev.status === 'failed' && ev.errorMessage) {
                setErrorBanner(ev.errorMessage);
              }
            }
          }
          break;
        }
        case 'global_stop': {
          setActiveRunByThread({});
          setRunStatusByThread({});
          setStreamingByThread({});
          setStepProgressByThread({});
          setBots((prev) =>
            prev.map((b) =>
              b.status === 'working' || b.status === 'needs_you' ? { ...b, status: 'idle' } : b,
            ),
          );
          setSystemBanner('Stopped all active bots.');
          break;
        }
      }
    });

    const unsubGlobalStop = window.sanctum.onGlobalStop((result) => {
      setActiveRunByThread({});
      setRunStatusByThread({});
      setStreamingByThread({});
      setStepProgressByThread({});
      setBots((prev) =>
        prev.map((b) =>
          b.status === 'working' || b.status === 'needs_you' ? { ...b, status: 'idle' } : b,
        ),
      );
      setSystemBanner(
        result.stoppedRunIds.length > 0
          ? `Stopped ${result.stoppedRunIds.length} active run(s) in ${result.elapsedMs} ms.`
          : `All bots stopped (${result.elapsedMs} ms).`,
      );
    });

    const unsubSelectBot = window.sanctum.onSelectBot(({ botId }) => {
      setSelectedBotId(botId);
    });

    return () => {
      unsubEvents();
      unsubGlobalStop();
      unsubSelectBot();
    };
  }, []);

  // Scroll to target message when jumping from Universal Search, or auto-scroll to latest
  useEffect(() => {
    const jump = pendingJumpRef.current;
    if (jump) {
      if (jump.threadId !== activeThreadId) {
        return;
      }
      const el = document.querySelector<HTMLElement>(
        `[data-message-id="${jump.messageId}"]`,
      );
      if (el) {
        pendingJumpRef.current = null;
        justJumpedRef.current = true;
        el.scrollIntoView({ behavior: 'auto', block: 'center' });
        setHighlightedMessageId(jump.messageId);
        if (highlightTimerRef.current !== null) {
          window.clearTimeout(highlightTimerRef.current);
        }
        highlightTimerRef.current = window.setTimeout(() => {
          setHighlightedMessageId((cur) => (cur === jump.messageId ? null : cur));
        }, 2600);
      }
      return;
    }

    if (justJumpedRef.current) {
      return;
    }

    chatEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [
    activeThreadId,
    activeMessages,
    activeStreamingText,
    activeApprovals.length,
    showTypingIndicator,
  ]);

  const handleGlobalStop = useCallback(async () => {
    if (!window.sanctum) return;
    await window.sanctum.stopAll();
  }, []);

  // Global keyboard shortcuts (Ctrl+B, Ctrl+K, Ctrl+Alt+S, Esc)
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleGlobalStop();
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarCollapsed((prev) => !prev);
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (e.shiftKey) {
          setCreateModalOpen(true);
        } else {
          setSearchOpen(true);
        }
        return;
      }
      if (e.key === 'Escape') {
        if (deleteConfirm) {
          setDeleteConfirm(null);
        } else if (editingBot) {
          setEditingBot(null);
        } else if (createModalOpen) {
          setCreateModalOpen(false);
        } else if (transferModalOpen) {
          setTransferModalOpen(false);
        } else if (settingsOpen) {
          setSettingsOpen(false);
        } else if (onboardingOpen && bots.length > 0) {
          setOnboardingOpen(false);
        } else if (searchOpen) {
          setSearchOpen(false);
        } else if (editingMessageId) {
          setEditingMessageId(null);
        } else if (panelOpen) {
          setPanelOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    deleteConfirm,
    settingsOpen,
    transferModalOpen,
    editingBot,
    createModalOpen,
    onboardingOpen,
    bots.length,
    searchOpen,
    editingMessageId,
    panelOpen,
    handleGlobalStop,
  ]);

  const handleCreateBot = async (input: CreateBotInput) => {
    if (!window.sanctum) return;
    const res = await window.sanctum.createBot(input);
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not create bot.');
    }
    const created = res.data.bot;
    setBots((prev) => [...prev, created]);
    if (!transferModalOpen) {
      setSelectedBotId(created.id);
    }
    setSystemBanner(null);
  };

  const handleUpdateBot = async (botId: string, patch: Partial<CreateBotInput>) => {
    if (!window.sanctum) return;
    const res = await window.sanctum.updateBot(botId, patch);
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not update bot.');
    }
    const updated = res.data.bot;
    setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
  };

  const handleRequestDeleteBot = useCallback((bot: Bot) => {
    if (!window.sanctum) return;
    setDeleteConfirm({ kind: 'bot', bot, preview: null, loading: true });
    void window.sanctum
      .getBotDeletePreview(bot.id)
      .then((res) => {
        setDeleteConfirm((cur) => {
          if (!cur || cur.kind !== 'bot' || cur.bot.id !== bot.id) return cur;
          return {
            ...cur,
            preview: res.ok && res.data.preview ? res.data.preview : null,
            loading: false,
          };
        });
      })
      .catch(() => {
        setDeleteConfirm((cur) => {
          if (!cur || cur.kind !== 'bot' || cur.bot.id !== bot.id) return cur;
          return { ...cur, loading: false };
        });
      });
  }, []);

  const handleConfirmDelete = async () => {
    if (!deleteConfirm || !window.sanctum) return;
    if (deleteConfirm.kind === 'bot') {
      const botId = deleteConfirm.bot.id;
      const res = await window.sanctum.deleteBot(botId);
      if (!res.ok) {
        throw new Error('Could not delete bot.');
      }
      const botThreadIds = (threadsByBotRef.current[botId] ?? []).map((t) => t.id);
      for (const tid of botThreadIds) {
        unsubscribeThreadSafe(tid);
      }
      setThreadsByBot((prev) => {
        const next = { ...prev };
        delete next[botId];
        return next;
      });
      setActiveThreadIdByBot((prev) => {
        const next = { ...prev };
        delete next[botId];
        return next;
      });
      const remaining = botsRef.current.filter((b) => b.id !== botId);
      setBots(remaining);
      if (selectedBotId === botId) {
        setSelectedBotId(remaining[0]?.id ?? null);
        setPanelOpen(false);
      }
      setSystemBanner(`Deleted bot "${deleteConfirm.bot.name}".`);
      setDeleteConfirm(null);
      return;
    }

    if (deleteConfirm.kind === 'tab') {
      const target = deleteConfirm.thread;
      const botId = target.primaryBotId;
      const res = await window.sanctum.deleteThread(target.id);
      if (!res.ok) {
        throw new Error(res.data.message || 'Could not delete chat.');
      }
      unsubscribeThreadSafe(target.id);
      setMessagesByThread((prev) => {
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      if (botId) {
        const prevThreads = threadsByBotRef.current[botId] ?? [];
        const remainingThreads = prevThreads.filter((t) => t.id !== target.id);
        setThreadsByBot((prev) => ({ ...prev, [botId]: remainingThreads }));

        if (activeThreadIdByBotRef.current[botId] === target.id) {
          const nextOpen = remainingThreads.find((t) => t.tabOpen !== false) ?? null;
          setActiveThreadIdByBot((prev) => ({ ...prev, [botId]: nextOpen?.id ?? null }));
          if (nextOpen) {
            void window.sanctum.updateThread(nextOpen.id, { isActiveTab: true });
            const msgsRes = await window.sanctum.listMessages(nextOpen.id, 0);
            if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
              setMessagesByThread((prev) => ({ ...prev, [nextOpen.id]: msgsRes.data.messages! }));
            }
          }
        }
      }
      setSystemBanner(`Deleted chat "${target.title}".`);
      setDeleteConfirm(null);
      return;
    }

    if (deleteConfirm.kind === 'message') {
      const { threadId, message } = deleteConfirm;
      const res = await window.sanctum.deleteUserMessage(threadId, message.id);
      if (!res.ok) {
        throw new Error(res.data.message || 'Could not delete message.');
      }
      setMessagesByThread((prev) => ({
        ...prev,
        [threadId]: (prev[threadId] ?? []).filter((m) => m.id !== message.id),
      }));
      setDeleteConfirm(null);
    }
  };

  // --- Tab Handlers ---
  const handleSelectTab = async (threadId: string) => {
    if (!selectedBot || !window.sanctum) return;
    justJumpedRef.current = false;
    const botId = selectedBot.id;
    activeThreadIdByBotRef.current = { ...activeThreadIdByBotRef.current, [botId]: threadId };
    setActiveThreadIdByBot((prev) => ({ ...prev, [botId]: threadId }));
    setThreadsByBot((prev) => ({
      ...prev,
      [botId]: (prev[botId] ?? []).map((t) => ({
        ...t,
        isActiveTab: t.id === threadId,
      })),
    }));
    await subscribeThreadSafe(threadId);
    const [, msgsRes] = await Promise.all([
      window.sanctum.updateThread(threadId, { isActiveTab: true }),
      window.sanctum.listMessages(threadId, 0),
    ]);
    if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
      setMessagesByThread((prev) => ({ ...prev, [threadId]: msgsRes.data.messages! }));
    }
  };

  const handleNewTab = async () => {
    if (!selectedBot || !window.sanctum) return;
    justJumpedRef.current = false;
    const botId = selectedBot.id;
    const existing = threadsByBotRef.current[botId] ?? [];
    const title = existing.length === 0 ? selectedBot.name : `Chat ${existing.length + 1}`;
    const res = await window.sanctum.createThread({
      title,
      primaryBotId: botId,
      kind: 'direct',
      tabOpen: true,
      isActiveTab: true,
    });
    if (!res.ok || !res.data.thread) {
      setErrorBanner('Could not create new chat tab.');
      return;
    }
    const created = res.data.thread;
    const updatedList = [
      ...existing.map((t) => ({ ...t, isActiveTab: false })),
      created,
    ];
    threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: updatedList };
    setThreadsByBot((prev) => ({ ...prev, [botId]: updatedList }));
    activeThreadIdByBotRef.current = { ...activeThreadIdByBotRef.current, [botId]: created.id };
    setActiveThreadIdByBot((prev) => ({ ...prev, [botId]: created.id }));
    setMessagesByThread((prev) => ({ ...prev, [created.id]: [] }));
    await subscribeThreadSafe(created.id);
  };

  const handleRenameTab = async (threadId: string, title: string) => {
    if (!selectedBot || !window.sanctum) return;
    const res = await window.sanctum.updateThread(threadId, { title });
    if (!res.ok || !res.data.thread) {
      setErrorBanner(res.data.message || 'Could not rename chat tab.');
      return;
    }
    const updated = res.data.thread;
    setThreadsByBot((prev) => ({
      ...prev,
      [selectedBot.id]: (prev[selectedBot.id] ?? []).map((t) =>
        t.id === updated.id ? updated : t,
      ),
    }));
  };

  const handleReorderTabs = async (orderedThreadIds: string[]) => {
    if (!selectedBot || !window.sanctum) return;
    const res = await window.sanctum.reorderThreads(selectedBot.id, orderedThreadIds);
    if (!res.ok || !Array.isArray(res.data.threads)) {
      setErrorBanner(res.data.message || 'Could not reorder tabs.');
      return;
    }
    threadsByBotRef.current = { ...threadsByBotRef.current, [selectedBot.id]: res.data.threads };
    setThreadsByBot((prev) => ({ ...prev, [selectedBot.id]: res.data.threads! }));
  };

  const handleCloseTab = async (threadId: string) => {
    if (!selectedBot || !window.sanctum) return;
    const botId = selectedBot.id;
    const currentThreads = threadsByBotRef.current[botId] ?? [];
    const currentOpen = currentThreads.filter((t) => t.tabOpen !== false);
    const closedIdx = currentOpen.findIndex((t) => t.id === threadId);
    const remainingOpen = currentOpen.filter((t) => t.id !== threadId);
    const sibling =
      activeThreadIdByBotRef.current[botId] === threadId
        ? (currentOpen[closedIdx + 1] ?? currentOpen[closedIdx - 1] ?? null)
        : null;

    const res = await window.sanctum.updateThread(threadId, {
      tabOpen: false,
      isActiveTab: false,
    });
    if (!res.ok || !res.data.thread) {
      setErrorBanner(res.data.message || 'Could not close chat tab.');
      return;
    }

    const nextThreads = currentThreads.map((t) => {
      if (t.id === threadId) return res.data.thread!;
      if (sibling && t.id === sibling.id) return { ...t, isActiveTab: true };
      return t;
    });
    threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: nextThreads };
    setThreadsByBot((prev) => ({ ...prev, [botId]: nextThreads }));

    if (activeThreadIdByBotRef.current[botId] === threadId) {
      const nextId = sibling?.id ?? remainingOpen[0]?.id ?? null;
      activeThreadIdByBotRef.current = { ...activeThreadIdByBotRef.current, [botId]: nextId };
      setActiveThreadIdByBot((prev) => ({ ...prev, [botId]: nextId }));
      if (nextId) {
        await window.sanctum.updateThread(nextId, { isActiveTab: true });
        const msgsRes = await window.sanctum.listMessages(nextId, 0);
        if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
          setMessagesByThread((prev) => ({ ...prev, [nextId]: msgsRes.data.messages! }));
        }
      }
    }
  };

  const handleReopenTab = async (threadId: string) => {
    if (!selectedBot || !window.sanctum) return;
    justJumpedRef.current = false;
    const botId = selectedBot.id;
    const res = await window.sanctum.updateThread(threadId, {
      tabOpen: true,
      isActiveTab: true,
    });
    if (!res.ok || !res.data.thread) {
      setErrorBanner(res.data.message || 'Could not reopen chat tab.');
      return;
    }
    const reopened = res.data.thread;
    setThreadsByBot((prev) => ({
      ...prev,
      [botId]: (prev[botId] ?? []).map((t) =>
        t.id === reopened.id ? reopened : { ...t, isActiveTab: false },
      ),
    }));
    activeThreadIdByBotRef.current = { ...activeThreadIdByBotRef.current, [botId]: reopened.id };
    setActiveThreadIdByBot((prev) => ({ ...prev, [botId]: reopened.id }));
    await subscribeThreadSafe(reopened.id);
    const msgsRes = await window.sanctum.listMessages(reopened.id, 0);
    if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
      setMessagesByThread((prev) => ({ ...prev, [reopened.id]: msgsRes.data.messages! }));
    }
  };

  const handleRequestDeleteTab = (thread: Thread) => {
    const cached = messagesByThread[thread.id];
    if (cached) {
      setDeleteConfirm({
        kind: 'tab',
        thread,
        messageCount: cached.length,
        loading: false,
      });
      return;
    }
    setDeleteConfirm({ kind: 'tab', thread, messageCount: null, loading: true });
    void window.sanctum
      .listMessages(thread.id, 0)
      .then((res) => {
        const count = res.ok && Array.isArray(res.data.messages) ? res.data.messages.length : 0;
        if (res.ok && Array.isArray(res.data.messages)) {
          setMessagesByThread((prev) => ({ ...prev, [thread.id]: res.data.messages! }));
        }
        setDeleteConfirm((cur) => {
          if (!cur || cur.kind !== 'tab' || cur.thread.id !== thread.id) return cur;
          return { ...cur, messageCount: count, loading: false };
        });
      })
      .catch(() => {
        setDeleteConfirm((cur) => {
          if (!cur || cur.kind !== 'tab' || cur.thread.id !== thread.id) return cur;
          return { ...cur, messageCount: 0, loading: false };
        });
      });
  };

  // --- Message Edit & Safe Rerun ---
  const handleSaveEditedMessage = async (rerun: boolean) => {
    if (!activeThreadId || !editingMessageId || !window.sanctum || editingMessageBusy) return;
    const trimmed = editingMessageDraft.trim();
    if (!trimmed) {
      setErrorBanner('Message cannot be empty.');
      return;
    }
    setEditingMessageBusy(true);
    setErrorBanner(null);
    try {
      if (rerun) {
        justJumpedRef.current = false;
        const res = await window.sanctum.rerunFromMessage(activeThreadId, editingMessageId, trimmed);
        if (!res.ok || !res.data.message) {
          setErrorBanner('Could not rerun from edited message.');
          return;
        }
        const updatedMsg = res.data.message;
        setMessagesByThread((prev) => ({
          ...prev,
          [activeThreadId]: (prev[activeThreadId] ?? [])
            .filter((m) => m.seq <= updatedMsg.seq)
            .map((m) => (m.id === updatedMsg.id ? updatedMsg : m)),
        }));
        if (res.data.run) {
          runThreadByIdRef.current[res.data.run.id] = activeThreadId;
          setActiveRunByThread((prev) => ({ ...prev, [activeThreadId]: res.data.run!.id }));
          setRunStatusByThread((prev) => ({ ...prev, [activeThreadId]: res.data.run!.status }));
        }
        setEditingMessageId(null);
        setEditingMessageDraft('');
      } else {
        const res = await window.sanctum.editUserMessage(activeThreadId, editingMessageId, trimmed);
        if (!res.ok || !res.data.message) {
          setErrorBanner(res.data.messageText || 'Could not save message edit.');
          return;
        }
        const updatedMsg = res.data.message;
        setMessagesByThread((prev) => ({
          ...prev,
          [activeThreadId]: (prev[activeThreadId] ?? []).map((m) =>
            m.id === updatedMsg.id ? updatedMsg : m,
          ),
        }));
        setEditingMessageId(null);
        setEditingMessageDraft('');
      }
    } finally {
      setEditingMessageBusy(false);
    }
  };

  // --- Background Handlers ---
  const handleUpdateGlobalBackground = async (next: ChatBackground) => {
    if (!window.sanctum) return;
    const res = await window.sanctum.setGlobalBackground(next);
    if (!res.ok || !res.data.background) {
      throw new Error(res.data.message || 'Could not save global background.');
    }
    setGlobalBackground(res.data.background);
  };

  const handleUpdateBotBackground = async (botId: string, bg: ChatBackground | null) => {
    if (!window.sanctum) return;
    const res = await window.sanctum.setBotBackground(botId, bg);
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not update bot background.');
    }
    const updatedBot = res.data.bot;
    setBots((prev) => prev.map((b) => (b.id === updatedBot.id ? updatedBot : b)));
  };

  // --- Universal Search Jump ---
  const handleSelectSearchResult = async (result: SearchResult) => {
    if (!window.sanctum) return;
    setSearchOpen(false);
    setErrorBanner(null);

    justJumpedRef.current = false;
    pendingJumpRef.current = { threadId: result.threadId, messageId: result.messageId };

    // Load bot's threads so we can reopen the tab if closed and activate it
    const threadsRes = await window.sanctum.listThreads(result.botId);
    let threads = threadsRes.ok && Array.isArray(threadsRes.data.threads)
      ? threadsRes.data.threads
      : [];
    const targetThread = threads.find((t) => t.id === result.threadId);
    if (targetThread) {
      const updateRes = await window.sanctum.updateThread(result.threadId, {
        ...(targetThread.tabOpen === false ? { tabOpen: true } : {}),
        isActiveTab: true,
      });
      if (updateRes.ok && updateRes.data.thread) {
        threads = threads.map((t) =>
          t.id === result.threadId ? updateRes.data.thread! : { ...t, isActiveTab: false },
        );
      }
    }

    threadsByBotRef.current = { ...threadsByBotRef.current, [result.botId]: threads };
    setThreadsByBot((prev) => ({ ...prev, [result.botId]: threads }));
    activeThreadIdByBotRef.current = {
      ...activeThreadIdByBotRef.current,
      [result.botId]: result.threadId,
    };
    setActiveThreadIdByBot((prev) => ({ ...prev, [result.botId]: result.threadId }));
    setSelectedBotId(result.botId);

    await subscribeThreadSafe(result.threadId);
    const msgsRes = await window.sanctum.listMessages(result.threadId, 0);
    if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
      setMessagesByThread((prev) => ({ ...prev, [result.threadId]: msgsRes.data.messages! }));
    }
  };

  const handleTransferSanctumBot = async (targetBotId: string) => {
    if (!window.sanctum || !legacySanctumBot) return;
    const sourceId = legacySanctumBot.id;
    const beforeThreadsRes = await window.sanctum.listThreads(targetBotId);
    const beforeIds = new Set(
      (beforeThreadsRes.ok ? (beforeThreadsRes.data.threads ?? []) : []).map((t) => t.id),
    );

    const res = await window.sanctum.transferBotData(sourceId, targetBotId);
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not transfer bot data.');
    }
    const movedThreads = res.data.movedThreads ?? 0;
    const movedMemories = res.data.movedMemories ?? 0;
    const targetBot = bots.find((b) => b.id === targetBotId);

    const afterThreadsRes = await window.sanctum.listThreads(targetBotId);
    const afterThreads = afterThreadsRes.ok ? (afterThreadsRes.data.threads ?? []) : [];
    const newlyMovedThread = afterThreads.find((t) => !beforeIds.has(t.id)) ?? afterThreads[0];

    for (const srcThread of threadsByBotRef.current[sourceId] ?? []) {
      unsubscribeThreadSafe(srcThread.id);
    }

    threadsByBotRef.current = { ...threadsByBotRef.current, [targetBotId]: afterThreads };
    setThreadsByBot((prev) => {
      const next = { ...prev, [targetBotId]: afterThreads };
      delete next[sourceId];
      return next;
    });

    const nextActiveByBot = { ...activeThreadIdByBotRef.current };
    delete nextActiveByBot[sourceId];
    if (newlyMovedThread) {
      nextActiveByBot[targetBotId] = newlyMovedThread.id;
    } else {
      delete nextActiveByBot[targetBotId];
    }
    activeThreadIdByBotRef.current = nextActiveByBot;
    setActiveThreadIdByBot(nextActiveByBot);

    if (newlyMovedThread) {
      await subscribeThreadSafe(newlyMovedThread.id);
      const msgsRes = await window.sanctum.listMessages(newlyMovedThread.id, 0);
      if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
        setMessagesByThread((prev) => ({
          ...prev,
          [newlyMovedThread.id]: msgsRes.data.messages!,
        }));
      }
    }

    setBots((prev) => prev.filter((b) => b.id !== sourceId));
    setSelectedBotId(targetBotId);
    setLegacyPreview(null);
    setSystemBanner(
      `Moved ${movedThreads} chat(s) and ${movedMemories} memory note(s) to ${targetBot?.name ?? 'destination bot'}.`,
    );
  };

  const handleDeleteEmptySanctumBot = async () => {
    if (!window.sanctum || !legacySanctumBot) return;
    const sourceId = legacySanctumBot.id;
    const res = await window.sanctum.deleteBot(sourceId);
    if (!res.ok) {
      throw new Error('Could not remove bot.');
    }
    const remaining = bots.filter((b) => b.id !== sourceId);
    setBots(remaining);
    if (selectedBotId === sourceId) {
      setSelectedBotId(remaining[0]?.id ?? null);
    }
    setLegacyPreview(null);
    setSystemBanner('Removed empty "Sanctum" bot.');
  };

  const handleSendMessage = async () => {
    const text = draft.trim();
    if (!text || !activeThreadId || !window.sanctum || sending) return;
    justJumpedRef.current = false;
    setSending(true);
    setSendingThreadId(activeThreadId);
    setErrorBanner(null);
    setSystemBanner(null);
    setDraft('');
    try {
      const idempotencyKey = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await window.sanctum.sendMessage(activeThreadId, text, idempotencyKey);
      if (!res.ok) {
        setErrorBanner('Message could not be sent.');
        setDraft(text);
        return;
      }
      if (res.data.message) {
        const createdMsg = res.data.message;
        setMessagesByThread((prev) => {
          const list = prev[activeThreadId] ?? [];
          if (list.some((m) => m.id === createdMsg.id)) return prev;
          return { ...prev, [activeThreadId]: [...list, createdMsg] };
        });
      }
      if (res.data.run) {
        runThreadByIdRef.current[res.data.run.id] = activeThreadId;
        setActiveRunByThread((prev) => ({ ...prev, [activeThreadId]: res.data.run!.id }));
        setRunStatusByThread((prev) => ({ ...prev, [activeThreadId]: res.data.run!.status }));
      }
    } catch {
      setErrorBanner('Could not reach the local daemon.');
      setDraft(text);
    } finally {
      setSending(false);
      setSendingThreadId(null);
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendMessage();
    }
  };

  const handleStopActiveRun = async () => {
    if (!window.sanctum) return;
    if (activeRunId) {
      await window.sanctum.stopRun(activeRunId);
      setActiveRunByThread((prev) => (activeThreadId ? { ...prev, [activeThreadId]: null } : prev));
    } else {
      await handleGlobalStop();
    }
  };

  const handleResolveApproval = async (
    approvalId: string,
    decision: 'approved' | 'edited_approved' | 'denied',
    editedArgs?: Record<string, unknown>,
  ) => {
    if (!window.sanctum) return;
    const res = await window.sanctum.resolveApproval(approvalId, decision, editedArgs);
    if (!res.ok) {
      setErrorBanner(res.data.message || 'Could not resolve approval.');
      return;
    }
    if (res.data.approval && selectedBot) {
      const updated = res.data.approval;
      setApprovalsByBot((prev) => ({
        ...prev,
        [selectedBot.id]: (prev[selectedBot.id] ?? []).map((a) =>
          a.id === updated.id ? updated : a,
        ),
      }));
    }
  };

  const shellClasses = [
    'app-shell',
    panelOpen ? 'panel-open' : '',
    sidebarCollapsed ? 'sidebar-collapsed' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const resolvedImageUrl =
    effectiveBackground.kind === 'image' && effectiveBackground.imageFilename
      ? resolvedBgImages[effectiveBackground.imageFilename]
      : null;

  return (
    <div className={shellClasses}>
      <ContactSidebar
        bots={bots}
        selectedBotId={selectedBotId}
        botPreviews={botPreviews}
        theme={theme}
        hasActiveRuns={hasActiveRuns}
        onOpenSearch={() => setSearchOpen(true)}
        onSelectBot={(id) => {
          setSelectedBotId(id);
          setErrorBanner(null);
        }}
        onOpenCreateBot={() => setCreateModalOpen(true)}
        onEditBot={(bot) => setEditingBot(bot)}
        onRequestDeleteBot={handleRequestDeleteBot}
        onOpenSettings={(tab) => {
          setSettingsTab(tab);
          setSettingsOpen(true);
        }}
        onToggleTheme={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
        onGlobalStop={() => void handleGlobalStop()}
      />

      <main className="chat-pane" aria-label="Conversation">
        {!selectedBot && <div className="window-drag-strip" aria-hidden="true" />}
        {selectedBot && (
          <>
            <div className="chat-header-bar">
              {sidebarCollapsed && (
                <div className="chat-header-left">
                  <button
                    type="button"
                    className="icon-circle"
                    aria-label="Show sidebar"
                    title="Show sidebar (Ctrl+B)"
                    onClick={() => setSidebarCollapsed(false)}
                  >
                    <PanelLeft size={16} strokeWidth={1.6} />
                  </button>
                </div>
              )}
              <button
                type="button"
                className="chat-header-pill"
                data-testid="chat-header-pill"
                aria-expanded={panelOpen}
                onClick={() => setPanelOpen((prev) => !prev)}
              >
                <BotAvatar bot={selectedBot} theme={theme} size={24} />
                <span>{selectedBot.name}</span>
                {selectedBot.status === 'working' && (
                  <>
                    <span className="status-dot working" aria-label="Working" />
                    <span className="header-status-text">Working...</span>
                  </>
                )}
                {selectedBot.status === 'needs_you' && (
                  <>
                    <span className="status-dot amber" aria-label="Needs you" />
                    <span className="header-status-text">Needs you</span>
                  </>
                )}
              </button>
              {offlineMode && (
                <button
                  type="button"
                  className="offline-pill"
                  data-testid="header-offline-pill"
                  title="Offline Mode is active — click to open Privacy settings"
                  onClick={() => {
                    setSettingsTab('privacy');
                    setSettingsOpen(true);
                  }}
                >
                  <WifiOff size={13} strokeWidth={1.8} />
                  <span>Offline</span>
                </button>
              )}
            </div>

            <ChatTabBar
              threads={botThreads}
              activeThreadId={activeThreadId}
              activeRunByThread={activeRunByThread}
              waitingApprovalThreads={waitingApprovalThreads}
              onSelectTab={(tid) => void handleSelectTab(tid)}
              onNewTab={() => void handleNewTab()}
              onRenameTab={handleRenameTab}
              onReorderTabs={handleReorderTabs}
              onCloseTab={handleCloseTab}
              onReopenTab={handleReopenTab}
              onRequestDeleteTab={handleRequestDeleteTab}
            />
          </>
        )}

        {loading ? (
          <div className="chat-scroll">
            <div className="chat-col" style={{ gap: 14, paddingTop: 24 }}>
              <div className="skeleton-bar" style={{ width: '48%' }} />
              <div className="skeleton-bar" style={{ width: '72%' }} />
              <div className="skeleton-bar" style={{ width: '36%' }} />
            </div>
          </div>
        ) : !selectedBot ? (
          <div className="empty-state">
            <div className="empty-state-title">Welcome to Sanctum</div>
            <div className="empty-state-sub">
              Create your first local bot to start chatting, running tasks, and automating routines.
            </div>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setCreateModalOpen(true)}
            >
              <Plus size={15} strokeWidth={1.8} />
              <span>New bot</span>
            </button>
          </div>
        ) : (
          <div className="chat-stage">
            <div
              className="chat-bg-layer"
              data-testid="chat-bg-layer"
              data-bg-kind={effectiveBackground.kind}
              data-bg-preset={effectiveBackground.presetId ?? ''}
              data-bg-image={effectiveBackground.imageFilename ?? ''}
              style={getBackgroundLayerStyle(effectiveBackground, theme, resolvedImageUrl)}
              aria-hidden="true"
            />
            <div
              className="chat-bg-scrim"
              data-testid="chat-bg-scrim"
              data-bg-dim={String(effectiveBackground.dim ?? 0)}
              style={getBackgroundScrimStyle(effectiveBackground, theme)}
              aria-hidden="true"
            />

            <div className="chat-scroll" data-testid="chat-stream">
              <div className="chat-col">
                {legacySanctumBot && !transferBannerDismissed && (
                  <div className="legacy-transfer-banner" data-testid="legacy-sanctum-banner">
                    <div className="legacy-transfer-copy">
                      <div className="legacy-transfer-title">
                        Transfer &ldquo;{legacySanctumBot.name}&rdquo; bot chats &amp; memory
                      </div>
                      <div className="legacy-transfer-sub">
                        {legacyPreview
                          ? `${legacyPreview.threadCount} chat(s), ${legacyPreview.messageCount} message(s), ${legacyPreview.memoryCount} memory note(s) can be moved to another bot.`
                          : 'Move existing chats and memories to another bot before removing the legacy "Sanctum" bot.'}
                      </div>
                    </div>
                    <div className="legacy-transfer-actions">
                      <button
                        type="button"
                        className="btn btn-neutral btn-sm"
                        data-testid="open-sanctum-transfer-btn"
                        onClick={() => setTransferModalOpen(true)}
                      >
                        <ArrowRightLeft size={13} strokeWidth={1.8} />
                        <span>Transfer...</span>
                      </button>
                      <button
                        type="button"
                        className="icon-mini"
                        data-testid="dismiss-sanctum-banner-btn"
                        aria-label="Dismiss transfer notice"
                        onClick={() => setTransferBannerDismissed(true)}
                      >
                        <X size={14} strokeWidth={1.7} />
                      </button>
                    </div>
                  </div>
                )}

                {openTabs.length === 0 && (
                  <div className="empty-state" style={{ paddingTop: 72 }} data-testid="all-tabs-closed-state">
                    <div className="empty-state-title">No open tabs</div>
                    <div className="empty-state-sub">
                      Closed chats keep all their history. Start a new tab or reopen a closed one.
                    </div>
                    <div className="empty-state-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        data-testid="empty-new-tab-btn"
                        onClick={() => void handleNewTab()}
                      >
                        <Plus size={15} strokeWidth={1.8} />
                        <span>New chat</span>
                      </button>
                      {closedTabs.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-neutral"
                          data-testid="empty-reopen-tab-btn"
                          onClick={() => void handleReopenTab(closedTabs[0]!.id)}
                        >
                          <History size={14} strokeWidth={1.7} />
                          <span>Reopen &ldquo;{closedTabs[0]!.title}&rdquo;</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {activeThreadId &&
                  activeMessages.length === 0 &&
                  activeApprovals.length === 0 &&
                  !activeStreamingText &&
                  !showTypingIndicator && (
                  <div className="empty-state" style={{ paddingTop: 72 }}>
                    <BotAvatar bot={selectedBot} theme={theme} size={48} />
                    <div className="empty-state-title">{selectedBot.name}</div>
                    <div className="empty-state-sub">
                      {selectedBot.job || 'Send a message below to get started.'}
                    </div>
                  </div>
                )}

                {activeThreadId &&
                  activeMessages.map((msg) => {
                    const isHighlighted = highlightedMessageId === msg.id;
                    if (msg.senderType === 'user') {
                      const isEditing = editingMessageId === msg.id;
                      return (
                        <div
                          key={msg.id}
                          data-message-id={msg.id}
                          className={`msg-user-wrap ${isHighlighted ? 'msg-search-highlight' : ''}`.trim()}
                        >
                          {isEditing ? (
                            <div className="msg-edit-card" data-testid={`edit-msg-form-${msg.id}`}>
                              <textarea
                                className="msg-edit-textarea"
                                data-testid={`edit-msg-input-${msg.id}`}
                                value={editingMessageDraft}
                                onChange={(e) => setEditingMessageDraft(e.target.value)}
                                disabled={editingMessageBusy}
                                rows={3}
                                aria-label="Edit your message"
                              />
                              <div className="msg-edit-actions">
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  data-testid="edit-msg-cancel-btn"
                                  disabled={editingMessageBusy}
                                  onClick={() => {
                                    setEditingMessageId(null);
                                    setEditingMessageDraft('');
                                  }}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-neutral btn-sm"
                                  data-testid="edit-msg-save-btn"
                                  disabled={editingMessageBusy || !editingMessageDraft.trim()}
                                  onClick={() => void handleSaveEditedMessage(false)}
                                >
                                  Save
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  data-testid="edit-msg-rerun-btn"
                                  disabled={editingMessageBusy || !editingMessageDraft.trim()}
                                  onClick={() => void handleSaveEditedMessage(true)}
                                >
                                  Save &amp; rerun from here
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="msg-user-actions">
                                <button
                                  type="button"
                                  className="icon-mini"
                                  data-testid={`edit-msg-btn-${msg.id}`}
                                  aria-label="Edit message"
                                  title="Edit or rerun"
                                  onClick={() => {
                                    setEditingMessageId(msg.id);
                                    setEditingMessageDraft(msg.contentMd);
                                  }}
                                >
                                  <Pencil size={12} strokeWidth={1.7} />
                                </button>
                                <button
                                  type="button"
                                  className="icon-mini icon-mini-danger"
                                  data-testid={`delete-msg-btn-${msg.id}`}
                                  aria-label="Delete message"
                                  title="Delete message"
                                  onClick={() =>
                                    setDeleteConfirm({
                                      kind: 'message',
                                      threadId: activeThreadId,
                                      message: msg,
                                    })
                                  }
                                >
                                  <Trash2 size={12} strokeWidth={1.7} />
                                </button>
                              </div>
                              <div className="msg-user" data-testid="user-message">
                                {msg.contentMd}
                              </div>
                            </>
                          )}
                        </div>
                      );
                    }
                    if (msg.senderType === 'system') {
                      return (
                        <div
                          key={msg.id}
                          data-message-id={msg.id}
                          className={`msg-system-note ${isHighlighted ? 'msg-search-highlight' : ''}`.trim()}
                        >
                          {msg.contentMd}
                        </div>
                      );
                    }
                    return (
                      <div
                        key={msg.id}
                        data-testid="bot-message"
                        data-message-id={msg.id}
                        className={isHighlighted ? 'msg-search-highlight' : undefined}
                      >
                        <MarkdownMessage
                          content={msg.contentMd}
                          attachmentsJson={msg.attachmentsJson}
                        />
                      </div>
                    );
                  })}

                {activeStepProgress && (
                  <div className="step-progress" data-testid="step-progress">
                    <span className="status-dot working" aria-hidden="true" />
                    <span>{activeStepProgress}</span>
                  </div>
                )}

                {activeStreamingText &&
                  activeRunId &&
                  activeMessages[activeMessages.length - 1]?.contentMd.trim() !==
                    activeStreamingText.trim() && (
                    <div data-testid="streaming-message">
                      <MarkdownMessage content={activeStreamingText} />
                    </div>
                  )}

                {showTypingIndicator && (
                  <div
                    className="msg-bot typing-bubble"
                    data-testid="typing-indicator"
                    role="status"
                    aria-label={`${selectedBot.name} is typing`}
                  >
                    <span className="typing-dots" aria-hidden="true">
                      <span className="typing-dot" />
                      <span className="typing-dot" />
                      <span className="typing-dot" />
                    </span>
                  </div>
                )}

                {activeApprovals.map((approval) => (
                  <ApprovalCard
                    key={approval.id}
                    approval={approval}
                    onResolve={handleResolveApproval}
                  />
                ))}

                {systemBanner && (
                  <div className="msg-system-note" data-testid="system-banner">
                    {systemBanner}
                  </div>
                )}

                {errorBanner && (
                  <div className="msg-error-banner" role="alert" data-testid="error-banner">
                    <span>{errorBanner}</span>
                    <button
                      type="button"
                      className="btn btn-neutral"
                      onClick={() => {
                        setErrorBanner(null);
                        void loadBots();
                      }}
                    >
                      Retry
                    </button>
                  </div>
                )}

                <div ref={chatEndRef} />
              </div>
            </div>

            {activeThreadId && (
              <div className="composer-wrap">
                <div className="composer">
                  <textarea
                    rows={1}
                    className="composer-input"
                    data-testid="composer-input"
                    placeholder={`Message ${selectedBot.name}`}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={handleComposerKeyDown}
                    aria-label={`Message ${selectedBot.name}`}
                  />
                  {activeRunId || selectedBot.status === 'working' ? (
                    <button
                      type="button"
                      className="send-circle stop-mode"
                      data-testid="composer-stop-btn"
                      aria-label="Stop"
                      title="Stop active run"
                      onClick={() => void handleStopActiveRun()}
                    >
                      <Square size={14} strokeWidth={2} fill="currentColor" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="send-circle"
                      data-testid="composer-send-btn"
                      aria-label="Send message"
                      disabled={!draft.trim() || sending}
                      onClick={() => void handleSendMessage()}
                    >
                      <ArrowUp size={17} strokeWidth={2} />
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      <RightPanelShell
        bot={selectedBot}
        theme={theme}
        open={panelOpen}
        globalBackground={globalBackground}
        resolvedImageUrls={resolvedBgImages}
        onEnsureImageUrl={ensureBackgroundImageUrl}
        onUpdateBotBackground={handleUpdateBotBackground}
        onClose={() => setPanelOpen(false)}
        onEditBot={(bot) => setEditingBot(bot)}
        onRequestDeleteBot={handleRequestDeleteBot}
        onBotUpdated={(updated) => {
          setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
        }}
      />

      {searchOpen && (
        <UniversalSearchModal
          bots={bots}
          theme={theme}
          onClose={() => setSearchOpen(false)}
          onSelectResult={handleSelectSearchResult}
        />
      )}

      {deleteConfirm && deleteConfirm.kind === 'bot' && (
        <ConfirmDeleteModal
          title={`Delete "${deleteConfirm.bot.name}"?`}
          description="This permanently removes the bot and all of its local conversations, memories, and routines."
          loading={deleteConfirm.loading}
          lossItems={
            deleteConfirm.preview
              ? [
                  `${deleteConfirm.preview.threadCount} chat(s)`,
                  `${deleteConfirm.preview.messageCount} message(s)`,
                  `${deleteConfirm.preview.memoryCount} memory note(s)`,
                  `${deleteConfirm.preview.routineCount} routine(s)`,
                ]
              : []
          }
          confirmLabel="Delete bot"
          testId="confirm-delete-bot-modal"
          onCancel={() => setDeleteConfirm(null)}
          onConfirm={handleConfirmDelete}
        />
      )}

      {deleteConfirm && deleteConfirm.kind === 'tab' && (
        <ConfirmDeleteModal
          title={`Delete chat "${deleteConfirm.thread.title}"?`}
          description="Closing a tab keeps its chat history. Deleting permanently removes this conversation."
          loading={deleteConfirm.loading}
          lossItems={
            deleteConfirm.messageCount !== null
              ? [`${deleteConfirm.messageCount} message(s) in "${deleteConfirm.thread.title}"`]
              : []
          }
          confirmLabel="Delete chat"
          testId="confirm-delete-tab-modal"
          onCancel={() => setDeleteConfirm(null)}
          onConfirm={handleConfirmDelete}
        />
      )}

      {deleteConfirm && deleteConfirm.kind === 'message' && (
        <ConfirmDeleteModal
          title="Delete message?"
          description="This permanently removes your message from this conversation and search history."
          snippet={deleteConfirm.message.contentMd.slice(0, 180)}
          confirmLabel="Delete message"
          testId="confirm-delete-message-modal"
          onCancel={() => setDeleteConfirm(null)}
          onConfirm={handleConfirmDelete}
        />
      )}

      {transferModalOpen && legacySanctumBot && (
        <TransferBotModal
          sourceBot={legacySanctumBot}
          targetBots={transferTargetBots}
          preview={legacyPreview}
          loadingPreview={legacyPreviewLoading}
          onClose={() => setTransferModalOpen(false)}
          onCreateTargetBot={() => setCreateModalOpen(true)}
          onTransfer={handleTransferSanctumBot}
          onDeleteEmpty={handleDeleteEmptySanctumBot}
        />
      )}

      {(createModalOpen || editingBot) && (
        <CreateBotModal
          theme={theme}
          defaultProviderId={defaultProviderId}
          defaultModelId={defaultModelId}
          initialBot={editingBot}
          onClose={() => {
            setCreateModalOpen(false);
            setEditingBot(null);
          }}
          onCreate={handleCreateBot}
          onUpdate={handleUpdateBot}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          initialTab={settingsTab}
          theme={theme}
          bots={bots}
          offlineMode={offlineMode}
          defaultProviderId={defaultProviderId}
          defaultModelId={defaultModelId}
          globalBackground={globalBackground}
          resolvedImageUrls={resolvedBgImages}
          onEnsureImageUrl={ensureBackgroundImageUrl}
          onUpdateGlobalBackground={handleUpdateGlobalBackground}
          onClose={() => setSettingsOpen(false)}
          onOfflineModeChanged={setOfflineMode}
          onBotCreated={(created) => {
            setBots((prev) => (prev.some((b) => b.id === created.id) ? prev : [...prev, created]));
            setSelectedBotId(created.id);
          }}
          onOpenOnboarding={() => setOnboardingOpen(true)}
        />
      )}

      {onboardingOpen && (
        <OnboardingWizard
          allowDismiss={bots.length > 0}
          onClose={() => setOnboardingOpen(false)}
          onBotCreated={(created) => {
            setBots((prev) => (prev.some((b) => b.id === created.id) ? prev : [...prev, created]));
            setSelectedBotId(created.id);
            setSystemBanner(null);
          }}
        />
      )}
    </div>
  );
}
