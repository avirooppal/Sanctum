import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowRightLeft, ArrowUp, PanelLeft, Plus, Square, WifiOff, X } from 'lucide-react';
import type {
  Approval,
  Bot,
  BotDeletePreview,
  Message,
  ProtocolEvent,
  ProviderId,
} from '@sanctum/contracts';
import { ApprovalCard } from './components/ApprovalCard.js';
import { BotAvatar } from './components/BotAvatar.js';
import { ContactSidebar } from './components/ContactSidebar.js';
import { CreateBotModal } from './components/CreateBotModal.js';
import { MarkdownMessage } from './components/MarkdownMessage.js';
import { OnboardingWizard } from './components/OnboardingWizard.js';
import { RightPanelShell } from './components/RightPanelShell.js';
import { SettingsModal } from './components/SettingsModal.js';
import { TransferBotModal } from './components/TransferBotModal.js';
import {
  getBotAccent,
  type CreateBotInput,
  type SettingsTabId,
  type ThemeMode,
} from './types.js';

function getInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem('sanctum-theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore storage errors
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [bots, setBots] = useState<Bot[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [threadIdByBot, setThreadIdByBot] = useState<Record<string, string>>({});
  const [messagesByThread, setMessagesByThread] = useState<Record<string, Message[]>>({});
  const [approvalsByBot, setApprovalsByBot] = useState<Record<string, Approval[]>>({});
  const [botPreviews, setBotPreviews] = useState<Record<string, string>>({});
  const [streamingByThread, setStreamingByThread] = useState<Record<string, string>>({});
  const [stepProgressByThread, setStepProgressByThread] = useState<Record<string, string>>({});
  const [activeRunByThread, setActiveRunByThread] = useState<Record<string, string | null>>({});
  const [systemBanner, setSystemBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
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

  const subscribedThreadRef = useRef<string | null>(null);
  const botsRef = useRef<Bot[]>(bots);
  botsRef.current = bots;
  const threadIdByBotRef = useRef<Record<string, string>>(threadIdByBot);
  threadIdByBotRef.current = threadIdByBot;
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const selectedBot = useMemo(
    () => bots.find((b) => b.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const activeThreadId = selectedBot ? (threadIdByBot[selectedBot.id] ?? null) : null;
  const activeMessages = useMemo(
    () => (activeThreadId ? (messagesByThread[activeThreadId] ?? []) : []),
    [activeThreadId, messagesByThread],
  );
  const activeApprovals = useMemo(
    () => (selectedBot ? (approvalsByBot[selectedBot.id] ?? []) : []),
    [selectedBot, approvalsByBot],
  );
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
      const [res, healthRes] = await Promise.all([
        window.sanctum.listBots(),
        window.sanctum.getHealth(),
      ]);
      if (healthRes.ok && typeof healthRes.data.offlineMode === 'boolean') {
        setOfflineMode(healthRes.data.offlineMode);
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

  // Load or create thread for selected bot, fetch messages + pending approvals, subscribe SSE
  useEffect(() => {
    if (!selectedBotId || !window.sanctum) return;
    const botSnapshot = botsRef.current.find((b) => b.id === selectedBotId);
    const botId = selectedBotId;
    const botName = botSnapshot?.name ?? 'Sanctum';
    let cancelled = false;

    const initBotThread = async () => {
      try {
        let threadId = threadIdByBotRef.current[botId];
        if (!threadId) {
          const threadsRes = await window.sanctum.listThreads(botId);
          const existing = threadsRes.ok ? threadsRes.data.threads?.[0] : undefined;
          if (existing) {
            threadId = existing.id;
          } else {
            const createdRes = await window.sanctum.createThread({
              title: botName,
              primaryBotId: botId,
              kind: 'direct',
            });
            threadId = createdRes.data.thread?.id;
          }
          if (!threadId || cancelled) return;
          threadIdByBotRef.current = { ...threadIdByBotRef.current, [botId]: threadId };
          setThreadIdByBot((prev) => ({ ...prev, [botId]: threadId! }));
        }

        const [msgsRes, apprRes] = await Promise.all([
          window.sanctum.listMessages(threadId, 0),
          window.sanctum.listApprovals(botId),
        ]);
        if (cancelled) return;

        if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
          const msgs = msgsRes.data.messages;
          setMessagesByThread((prev) => ({ ...prev, [threadId!]: msgs }));
          const lastMsg = msgs[msgs.length - 1];
          if (lastMsg) {
            const plain = lastMsg.contentMd
              .replace(/^#+\s+/gm, '')
              .replace(/[`*_~>#]/g, '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 72);
            setBotPreviews((prev) => ({
              ...prev,
              [botId]: plain,
            }));
          }
        }

        if (apprRes.ok && Array.isArray(apprRes.data.approvals)) {
          setApprovalsByBot((prev) => ({ ...prev, [botId]: apprRes.data.approvals! }));
        }

        if (subscribedThreadRef.current !== threadId) {
          if (subscribedThreadRef.current) {
            void window.sanctum.unsubscribeThread(subscribedThreadRef.current);
          }
          subscribedThreadRef.current = threadId;
          await window.sanctum.subscribeThread(threadId, 0);
        }
      } catch {
        if (!cancelled) {
          setErrorBanner('Could not load conversation history.');
        }
      }
    };

    void initBotThread();

    return () => {
      cancelled = true;
    };
  }, [selectedBotId]);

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
            const plain = msg.contentMd
              .replace(/^#+\s+/gm, '')
              .replace(/[`*_~>#]/g, '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 72);
            setBotPreviews((prev) => ({
              ...prev,
              [msg.senderBotId!]: plain,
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

  // Auto-scroll to latest message or typing indicator
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [activeMessages.length, activeStreamingText, activeApprovals.length, showTypingIndicator]);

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
          setSidebarCollapsed(false);
          setSearchOpen(true);
        }
        return;
      }
      if (e.key === 'Escape') {
        if (settingsOpen) {
          setSettingsOpen(false);
        } else if (transferModalOpen) {
          setTransferModalOpen(false);
        } else if (editingBot) {
          setEditingBot(null);
        } else if (createModalOpen) {
          setCreateModalOpen(false);
        } else if (onboardingOpen && bots.length > 0) {
          setOnboardingOpen(false);
        } else if (searchOpen) {
          setSearchOpen(false);
          setSearchQuery('');
        } else if (panelOpen) {
          setPanelOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    settingsOpen,
    transferModalOpen,
    editingBot,
    createModalOpen,
    onboardingOpen,
    bots.length,
    searchOpen,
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

    const sourceThreadId = threadIdByBotRef.current[sourceId];
    if (sourceThreadId && subscribedThreadRef.current === sourceThreadId) {
      void window.sanctum.unsubscribeThread(sourceThreadId);
      subscribedThreadRef.current = null;
    }

    const nextThreadByBot = { ...threadIdByBotRef.current };
    delete nextThreadByBot[sourceId];
    if (newlyMovedThread) {
      nextThreadByBot[targetBotId] = newlyMovedThread.id;
    } else {
      delete nextThreadByBot[targetBotId];
    }
    threadIdByBotRef.current = nextThreadByBot;
    setThreadIdByBot(nextThreadByBot);

    if (newlyMovedThread) {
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
        setActiveRunByThread((prev) => ({ ...prev, [activeThreadId]: res.data.run!.id }));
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

  return (
    <div className={shellClasses}>
      <ContactSidebar
        bots={bots}
        selectedBotId={selectedBotId}
        botPreviews={botPreviews}
        theme={theme}
        searchOpen={searchOpen}
        searchQuery={searchQuery}
        hasActiveRuns={hasActiveRuns}
        onToggleSearch={() => setSearchOpen((prev) => !prev)}
        onSearchChange={setSearchQuery}
        onSelectBot={(id) => {
          setSelectedBotId(id);
          setErrorBanner(null);
        }}
        onOpenCreateBot={() => setCreateModalOpen(true)}
        onEditBot={(bot) => setEditingBot(bot)}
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
          <>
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

                {activeMessages.length === 0 &&
                  activeApprovals.length === 0 &&
                  !activeStreamingText &&
                  !showTypingIndicator && (
                  <div className="empty-state" style={{ paddingTop: 80 }}>
                    <BotAvatar bot={selectedBot} theme={theme} size={48} />
                    <div className="empty-state-title">{selectedBot.name}</div>
                    <div className="empty-state-sub">
                      {selectedBot.job || 'Send a message below to get started.'}
                    </div>
                  </div>
                )}

                {activeMessages.map((msg) => {
                  if (msg.senderType === 'user') {
                    return (
                      <div key={msg.id} className="msg-user" data-testid="user-message">
                        {msg.contentMd}
                      </div>
                    );
                  }
                  if (msg.senderType === 'system') {
                    return (
                      <div key={msg.id} className="msg-system-note">
                        {msg.contentMd}
                      </div>
                    );
                  }
                  return (
                    <div key={msg.id} data-testid="bot-message">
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
          </>
        )}
      </main>

      <RightPanelShell
        bot={selectedBot}
        theme={theme}
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        onEditBot={(bot) => setEditingBot(bot)}
        onBotUpdated={(updated) => {
          setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
        }}
      />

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
          bots={bots}
          offlineMode={offlineMode}
          defaultProviderId={defaultProviderId}
          defaultModelId={defaultModelId}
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
