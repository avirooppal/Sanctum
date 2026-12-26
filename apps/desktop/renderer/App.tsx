import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowRightLeft,
  ArrowUp,
  PanelLeft,
  Paperclip,
  Pencil,
  Plus,
  Square,
  Trash2,
  Users,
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
  RoomSummary,
  RunStatus,
  SearchResult,
  SourceCitation,
  Thread,
  ToolInvocation,
} from '@sanctum/contracts';
import { ApprovalCard } from './components/ApprovalCard.js';
import { BotAvatar } from './components/BotAvatar.js';
import { getRoleProfile, type CodeMode, type ResearchDepth } from '@sanctum/contracts';
import { ConfirmDeleteModal } from './components/ConfirmDeleteModal.js';
import { ContactSidebar } from './components/ContactSidebar.js';
import { CreateBotModal } from './components/CreateBotModal.js';
import { CreateRoomModal } from './components/CreateRoomModal.js';
import { MarkdownMessage, SentImageAttachmentsFromJson } from './components/MarkdownMessage.js';
import { OnboardingWizard } from './components/OnboardingWizard.js';
import { RightPanelShell } from './components/RightPanelShell.js';
import { SettingsModal } from './components/SettingsModal.js';
import { SlotReplaceModal, type SlotReplaceOption } from './components/SlotReplaceModal.js';
import {
  SourceLinksStrip,
  deduplicateCitations,
  parseCitationsJson,
} from './components/SourceLinksStrip.js';
import { ToolActionLine } from './components/ToolActionLine.js';
import { TransferBotModal } from './components/TransferBotModal.js';
import { UniversalSearchModal } from './components/UniversalSearchModal.js';
import { LockScreen } from './components/LockScreen.js';
import { HeaderModelSwitcher } from './components/HeaderModelSwitcher.js';
import { MemoryRecallPill } from './components/MemoryRecallPill.js';
import {
  ComposerMediaBar,
  fileToPendingImage,
  type PendingComposerImage,
} from './components/ComposerMediaBar.js';
import type { AppLockStatus } from '@sanctum/contracts';
import { WorkspaceIndicator } from './components/WorkspaceIndicator.js';
import { isModelBelowChiefMinimum } from './utils/chief-model.js';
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

function slotKey(botId: string, slot: number): string {
  return `${botId}:${slot}`;
}

type DeleteConfirmState =
  | { kind: 'bot'; bot: Bot; preview: BotDeletePreview | null; loading: boolean }
  | { kind: 'tab'; thread: Thread; messageCount: number | null; loading: boolean }
  | { kind: 'message'; threadId: string; message: Message };

interface ReplaceSlotModalState {
  readonly botId: string;
  readonly targetThread: Thread;
  readonly pendingJumpMessageId?: string;
}

const UNTRUSTED_POWER_IDS = new Set([
  'web_search',
  'web_read',
  'browser_control',
  'documents',
  'apps_mcp',
]);

function mergeToolInvocation(
  list: ReadonlyArray<ToolInvocation>,
  incoming: ToolInvocation,
): ToolInvocation[] {
  const idx = list.findIndex((item) => item.callId === incoming.callId);
  if (idx === -1) {
    return [...list, incoming];
  }
  const next = [...list];
  next[idx] = { ...next[idx]!, ...incoming };
  return next;
}

function mergeHydratedInvocations(
  existing: ReadonlyArray<ToolInvocation>,
  hydrated: ReadonlyArray<ToolInvocation>,
): ToolInvocation[] {
  const byCallId = new Map<string, ToolInvocation>();
  for (const item of hydrated) {
    byCallId.set(item.callId, item);
  }
  for (const item of existing) {
    if (!byCallId.has(item.callId)) {
      byCallId.set(item.callId, item);
    }
  }
  return Array.from(byCallId.values()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

interface PendingAttachment {
  readonly name: string;
  readonly path: string;
  readonly workspaceRelPath?: string | null;
  readonly sizeBytes: number;
  readonly isText: boolean;
  readonly textExcerpt: string | null;
  readonly truncated: boolean;
}

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildMessageWithAttachments(text: string, files: ReadonlyArray<PendingAttachment>): string {
  if (files.length === 0) return text;
  const blocks = files.map((file) => {
    const location = file.workspaceRelPath ?? file.path;
    const header = `Attached file: \`${file.name}\` (${formatAttachmentSize(file.sizeBytes)}) — \`${location}\``;
    if (file.isText && file.textExcerpt !== null) {
      const fence = file.textExcerpt.includes('```') ? '~~~~' : '```';
      const suffix = file.truncated ? '\n... (truncated)' : '';
      return `${header}\n${fence}\n${file.textExcerpt}${suffix}\n${fence}`;
    }
    return header;
  });
  return text ? `${text}\n\n${blocks.join('\n\n')}` : blocks.join('\n\n');
}

interface SlashCommandSpec {
  readonly command: string;
  readonly usage: string;
  readonly description: string;
}

const SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
  { command: '/search', usage: '/search <query>', description: 'Search the internet for your query' },
  { command: '/read', usage: '/read <url>', description: 'Read and summarize a webpage' },
  { command: '/files', usage: '/files <query>', description: 'Search files in this workspace' },
  { command: '/memory', usage: '/memory <note>', description: 'Save a note to bot memory' },
  { command: '/help', usage: '/help', description: 'Show available slash commands' },
];

function getMatchingSlashCommands(value: string): readonly SlashCommandSpec[] {
  if (!value.startsWith('/')) return [];
  if (/\s/.test(value)) return [];
  const query = value.toLowerCase();
  return SLASH_COMMANDS.filter((item) => item.command.startsWith(query));
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [bots, setBots] = useState<Bot[]>([]);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [roomModalOpen, setRoomModalOpen] = useState(false);
  const [editingRoom, setEditingRoom] = useState<RoomSummary | null>(null);
  const [roomDraft, setRoomDraft] = useState('');
  const [roomSending, setRoomSending] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<PendingAttachment[]>([]);
  const [pendingImages, setPendingImages] = useState<PendingComposerImage[]>([]);
  const [appLockStatus, setAppLockStatus] = useState<AppLockStatus | null>(null);
  const streamPendingRef = useRef<Record<string, string>>({});
  const streamRafRef = useRef<number | null>(null);
  const [roomPendingFiles, setRoomPendingFiles] = useState<PendingAttachment[]>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [threadsByBot, setThreadsByBot] = useState<Record<string, Thread[]>>({});
  const [activeSlotByBot, setActiveSlotByBot] = useState<Record<string, number>>({});
  const [messagesByThread, setMessagesByThread] = useState<Record<string, Message[]>>({});
  const [toolInvocationsByThread, setToolInvocationsByThread] = useState<
    Record<string, ToolInvocation[]>
  >({});
  const [rewoundCheckpoints, setRewoundCheckpoints] = useState<Record<string, string>>({});
  const [taintedRunIds, setTaintedRunIds] = useState<Set<string>>(() => new Set());
  const [approvalsByBot, setApprovalsByBot] = useState<Record<string, Approval[]>>({});
  const [approvalThreadById, setApprovalThreadById] = useState<Record<string, string>>({});
  const [unreadThreadIds, setUnreadThreadIds] = useState<Set<string>>(() => new Set());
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
  const [draftBySlot, setDraftBySlot] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [researchDepth, setResearchDepth] = useState<ResearchDepth>('quick');
  const [codeMode, setCodeMode] = useState<CodeMode>('build');
  const [sendingThreadId, setSendingThreadId] = useState<string | null>(null);

  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const [replaceSlotModal, setReplaceSlotModal] = useState<ReplaceSlotModalState | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingMessageDraft, setEditingMessageDraft] = useState('');
  const [editingMessageBusy, setEditingMessageBusy] = useState(false);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);

  const [globalBackground, setGlobalBackground] = useState<ChatBackground>(DEFAULT_CHAT_BACKGROUND);
  const [resolvedBgImages, setResolvedBgImages] = useState<Record<string, string>>({});

  const subscribedThreadsRef = useRef<Set<string>>(new Set());
  const baselineMsgIdsRef = useRef<Map<string, Set<string>>>(new Map());
  const loadedThreadsRef = useRef<Set<string>>(new Set());
  const runThreadByIdRef = useRef<Record<string, string>>({});
  const botsRef = useRef<Bot[]>(bots);
  botsRef.current = bots;
  const selectedBotIdRef = useRef<string | null>(selectedBotId);
  selectedBotIdRef.current = selectedBotId;
  const threadsByBotRef = useRef<Record<string, Thread[]>>(threadsByBot);
  threadsByBotRef.current = threadsByBot;
  const activeSlotByBotRef = useRef<Record<string, number>>(activeSlotByBot);
  activeSlotByBotRef.current = activeSlotByBot;
  const resolvedBgImagesRef = useRef<Record<string, string>>(resolvedBgImages);
  resolvedBgImagesRef.current = resolvedBgImages;
  const fetchingBgImagesRef = useRef<Set<string>>(new Set());
  const pendingJumpRef = useRef<{ threadId: string; messageId: string } | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const justJumpedRef = useRef<boolean>(false);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollBySlotRef = useRef<Record<string, { top: number; atBottom: boolean }>>({});
  const pendingScrollRestoreKeyRef = useRef<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const selectedRoom = useMemo(
    () => rooms.find((r) => r.id === selectedRoomId) ?? null,
    [rooms, selectedRoomId],
  );

  const selectedBot = useMemo(
    () => bots.find((b) => b.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const botThreads = useMemo(
    () => (selectedBot ? (threadsByBot[selectedBot.id] ?? []) : []),
    [selectedBot, threadsByBot],
  );

  const activeSlot = selectedBot
    ? (activeSlotByBot[selectedBot.id] ?? selectedBot.activeWorkspaceSlot ?? 1)
    : 1;

  const activeThread = useMemo(
    () => botThreads.find((t) => t.workspaceSlot === activeSlot) ?? null,
    [botThreads, activeSlot],
  );
  const activeThreadId = activeThread?.id ?? null;

  const currentSlotKey = selectedBot ? slotKey(selectedBot.id, activeSlot) : null;
  const draft = currentSlotKey ? (draftBySlot[currentSlotKey] ?? '') : '';

  const setDraftForSlot = useCallback((botId: string, slot: number, value: string) => {
    const key = slotKey(botId, slot);
    setDraftBySlot((prev) => ({ ...prev, [key]: value }));
  }, []);

  const clearUnreadThread = useCallback((threadId: string | null) => {
    if (!threadId) return;
    setUnreadThreadIds((prev) => {
      if (!prev.has(threadId)) return prev;
      const next = new Set(prev);
      next.delete(threadId);
      return next;
    });
  }, []);

  const snapshotScrollFor = useCallback((botId: string | null, slot: number | null) => {
    if (!botId || !slot) return;
    const el = chatScrollRef.current;
    if (!el) return;
    const key = slotKey(botId, slot);
    if (pendingScrollRestoreKeyRef.current === key) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    scrollBySlotRef.current[key] = {
      top: el.scrollTop,
      atBottom: distanceFromBottom <= 24,
    };
  }, []);

  const handleChatScroll = useCallback(() => {
    if (!selectedBotId || !chatScrollRef.current) return;
    const slot = activeSlotByBotRef.current[selectedBotId] ?? 1;
    const key = slotKey(selectedBotId, slot);
    if (pendingScrollRestoreKeyRef.current === key) return;
    const el = chatScrollRef.current;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    scrollBySlotRef.current[key] = {
      top: el.scrollTop,
      atBottom: distanceFromBottom <= 24,
    };
  }, [selectedBotId]);
  const activeMessages = useMemo(
    () => (activeThreadId ? (messagesByThread[activeThreadId] ?? []) : []),
    [activeThreadId, messagesByThread],
  );

  const activeToolInvocations = useMemo(
    () => (activeThreadId ? (toolInvocationsByThread[activeThreadId] ?? []) : []),
    [activeThreadId, toolInvocationsByThread],
  );

  const invocationsByRunId = useMemo(() => {
    const map = new Map<string, ToolInvocation[]>();
    for (const inv of activeToolInvocations) {
      const list = map.get(inv.runId) ?? [];
      list.push(inv);
      map.set(inv.runId, list);
    }
    return map;
  }, [activeToolInvocations]);

  const botMessageRunIds = useMemo(() => {
    const set = new Set<string>();
    for (const m of activeMessages) {
      if (m.senderType === 'bot' && m.runId) {
        set.add(m.runId);
      }
    }
    return set;
  }, [activeMessages]);

  const unattachedToolInvocations = useMemo(
    () => activeToolInvocations.filter((inv) => !botMessageRunIds.has(inv.runId)),
    [activeToolInvocations, botMessageRunIds],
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

  const waitingOnWorkerName = useMemo(() => {
    for (let i = activeToolInvocations.length - 1; i >= 0; i -= 1) {
      const inv = activeToolInvocations[i];
      if (!inv || inv.status !== 'running' || inv.toolName.toLowerCase() !== 'delegate_task') {
        continue;
      }
      if (inv.detailJson) {
        try {
          const parsed = JSON.parse(inv.detailJson) as { args?: Record<string, unknown> };
          const args = parsed?.args ?? {};
          const directName =
            typeof args.botName === 'string'
              ? args.botName
              : typeof args.workerName === 'string'
                ? args.workerName
                : typeof args.targetBotName === 'string'
                  ? args.targetBotName
                  : typeof args.bot === 'string'
                    ? args.bot
                    : '';
          if (directName.trim()) return directName.trim();
          const targetId =
            typeof args.targetBotId === 'string'
              ? args.targetBotId
              : typeof args.botId === 'string'
                ? args.botId
                : '';
          if (targetId) {
            const matchedBot = bots.find((b) => b.id === targetId);
            if (matchedBot) return matchedBot.name;
          }
        } catch {
          // ignore malformed JSON
        }
      }
      const summaryMatch = /^Asked\s+(.+?)\s+to\b/i.exec(inv.summary?.trim() ?? '');
      if (summaryMatch && summaryMatch[1]) {
        return summaryMatch[1].trim();
      }
    }
    return null;
  }, [activeToolInvocations, bots]);

  const hasPendingApproval = useMemo(
    () => activeApprovals.some((a) => a.status === 'pending'),
    [activeApprovals],
  );
  const lastActiveMessage = activeMessages[activeMessages.length - 1];
  const waitingForReply =
    (sending && sendingThreadId === activeThreadId) ||
    (Boolean(activeRunId) && lastActiveMessage?.senderType !== 'bot') ||
    Boolean(waitingOnWorkerName);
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
      // Seed baseline historical message IDs BEFORE opening SSE (?after=0) so initial
      // backlog replay on startup/reload never marks pre-existing idle threads as unread.
      if (!baselineMsgIdsRef.current.has(threadId)) {
        const msgsRes = await window.sanctum.listMessages(threadId, 0);
        const ids = new Set<string>(
          msgsRes.ok && Array.isArray(msgsRes.data.messages)
            ? msgsRes.data.messages.map((m) => m.id)
            : [],
        );
        baselineMsgIdsRef.current.set(threadId, ids);
        if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
          loadedThreadsRef.current.add(threadId);
          setMessagesByThread((prev) =>
            prev[threadId] ? prev : { ...prev, [threadId]: msgsRes.data.messages! },
          );
        }
      }
      await window.sanctum.subscribeThread(threadId, 0);
    } catch {
      subscribedThreadsRef.current.delete(threadId);
    }
  }, []);

  const unsubscribeThreadSafe = useCallback((threadId: string) => {
    if (!window.sanctum || !subscribedThreadsRef.current.has(threadId)) return;
    subscribedThreadsRef.current.delete(threadId);
    baselineMsgIdsRef.current.delete(threadId);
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
      const [res, healthRes, bgRes, allThreadsRes, roomsRes] = await Promise.all([
        window.sanctum.listBots(),
        window.sanctum.getHealth(),
        window.sanctum.getGlobalBackground(),
        window.sanctum.listThreads(),
        window.sanctum.listRooms ? window.sanctum.listRooms() : Promise.resolve({ ok: false, data: {} }),
      ]);
      if (roomsRes.ok && Array.isArray((roomsRes.data as { rooms?: RoomSummary[] }).rooms)) {
        setRooms((roomsRes.data as { rooms: RoomSummary[] }).rooms);
      }
      if (healthRes.ok && typeof healthRes.data.offlineMode === 'boolean') {
        setOfflineMode(healthRes.data.offlineMode);
      }
      if (bgRes.ok && bgRes.data.background) {
        setGlobalBackground(bgRes.data.background);
      }
      if (res.ok && Array.isArray(res.data.bots)) {
        const list = res.data.bots;
        setBots(list);
        setActiveSlotByBot((prev) => {
          const next = { ...prev };
          for (const b of list) {
            if (next[b.id] === undefined) {
              next[b.id] = b.activeWorkspaceSlot ?? 1;
            }
          }
          activeSlotByBotRef.current = next;
          return next;
        });

        if (allThreadsRes.ok && Array.isArray(allThreadsRes.data.threads)) {
          const grouped: Record<string, Thread[]> = {};
          const slottedIds: string[] = [];
          for (const t of allThreadsRes.data.threads) {
            if (!t.primaryBotId) continue;
            if (!grouped[t.primaryBotId]) grouped[t.primaryBotId] = [];
            grouped[t.primaryBotId]!.push(t);
            if (t.workspaceSlot != null) {
              slottedIds.push(t.id);
            }
          }
          threadsByBotRef.current = grouped;
          setThreadsByBot(grouped);
          for (const tid of slottedIds) {
            void subscribeThreadSafe(tid);
          }
        }

        // Fetch pending approvals across all bots so background slots show amber diamond on load
        void Promise.all(
          list.map((b) =>
            window.sanctum.listApprovals(b.id).then((apprRes) => {
              if (apprRes.ok && Array.isArray(apprRes.data.approvals)) {
                setApprovalsByBot((prev) => ({ ...prev, [b.id]: apprRes.data.approvals! }));
              }
            }),
          ),
        ).catch(() => {
          // ignore transient approval fetch errors
        });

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
  }, [onboardingChecked, subscribeThreadSafe]);

  useEffect(() => {
    void loadBots();
  }, [loadBots]);

  // Load threads for selected bot, hydrate active workspace slot, fetch messages + approvals, subscribe SSE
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

        const slot =
          activeSlotByBotRef.current[botId] ?? botSnapshot?.activeWorkspaceSlot ?? 1;

        if (threads.length === 0) {
          const createdRes = await window.sanctum.createThread({
            title: botName,
            primaryBotId: botId,
            kind: 'direct',
            workspaceSlot: slot,
            isActiveTab: true,
          });
          if (cancelled) return;
          if (createdRes.ok && createdRes.data.thread) {
            threads = [createdRes.data.thread];
            loadedThreadsRef.current.add(createdRes.data.thread.id);
          }
        }

        threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: threads };
        setThreadsByBot((prev) => ({ ...prev, [botId]: threads }));

        if (activeSlotByBotRef.current[botId] !== slot) {
          activeSlotByBotRef.current = { ...activeSlotByBotRef.current, [botId]: slot };
          setActiveSlotByBot((prev) => ({ ...prev, [botId]: slot }));
        }

        const slottedThreads = threads.filter((t) => t.workspaceSlot != null);
        const chosenThread = slottedThreads.find((t) => t.workspaceSlot === slot) ?? null;
        if (chosenThread) {
          clearUnreadThread(chosenThread.id);
        }

        // Subscribe to all slotted threads of this bot so background slots report working / needs_you / unread live
        await Promise.all(slottedThreads.map((t) => subscribeThreadSafe(t.id)));
        if (cancelled) return;

        const apprPromise = window.sanctum.listApprovals(botId);
        const msgsPromise = chosenThread
          ? window.sanctum.listMessages(chosenThread.id, 0)
          : Promise.resolve(null);
        const [apprRes, msgsRes] = await Promise.all([apprPromise, msgsPromise]);
        if (cancelled) return;

        if (msgsRes && msgsRes.ok && Array.isArray(msgsRes.data.messages) && chosenThread) {
          const msgs = msgsRes.data.messages;
          loadedThreadsRef.current.add(chosenThread.id);
          setMessagesByThread((prev) => ({ ...prev, [chosenThread.id]: msgs }));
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
  }, [selectedBotId, subscribeThreadSafe, clearUnreadThread]);

  // Hydrate persisted tool invocations whenever the active thread changes (persists across reloads & slot switches)
  useEffect(() => {
    if (!activeThreadId || !window.sanctum?.listToolInvocations) return;
    let cancelled = false;
    void window.sanctum
      .listToolInvocations(activeThreadId)
      .then((res) => {
        if (cancelled || !res.ok || !Array.isArray(res.data.invocations)) return;
        const hydrated = res.data.invocations;
        setToolInvocationsByThread((prev) => ({
          ...prev,
          [activeThreadId]: mergeHydratedInvocations(prev[activeThreadId] ?? [], hydrated),
        }));
        const newlyTainted: string[] = [];
        for (const inv of hydrated) {
          if (
            UNTRUSTED_POWER_IDS.has(inv.powerId) ||
            (inv.detailJson && inv.detailJson.includes('<untrusted_'))
          ) {
            newlyTainted.push(inv.runId);
          }
        }
        if (newlyTainted.length > 0) {
          setTaintedRunIds((prev) => {
            const next = new Set(prev);
            for (const rid of newlyTainted) next.add(rid);
            return next;
          });
        }
      })
      .catch(() => {
        // ignore transient hydration errors
      });
    return () => {
      cancelled = true;
    };
  }, [activeThreadId]);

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
          const wasHistorical = baselineMsgIdsRef.current.get(msg.threadId)?.has(msg.id) ?? false;
          setMessagesByThread((prev) => {
            const list = prev[msg.threadId] ?? [];
            if (list.some((m) => m.id === msg.id)) return prev;
            return { ...prev, [msg.threadId]: [...list, msg] };
          });
          if (msg.senderType === 'bot') {
            setStreamingByThread((prev) => ({ ...prev, [msg.threadId]: '' }));
            setStepProgressByThread((prev) => ({ ...prev, [msg.threadId]: '' }));
            const curBotId = selectedBotIdRef.current;
            const curSlot = curBotId ? (activeSlotByBotRef.current[curBotId] ?? 1) : null;
            const curThread =
              curBotId && curSlot
                ? (threadsByBotRef.current[curBotId] ?? []).find(
                    (t) => t.workspaceSlot === curSlot,
                  )
                : null;
            if (!wasHistorical && curThread?.id !== msg.threadId) {
              setUnreadThreadIds((prev) => {
                if (prev.has(msg.threadId)) return prev;
                const next = new Set(prev);
                next.add(msg.threadId);
                return next;
              });
            }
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
            const tid = ev.threadId;
            streamPendingRef.current[tid] = (streamPendingRef.current[tid] ?? '') + ev.text;
            if (streamRafRef.current === null) {
              streamRafRef.current = window.requestAnimationFrame(() => {
                streamRafRef.current = null;
                const batch = streamPendingRef.current;
                streamPendingRef.current = {};
                if (Object.keys(batch).length === 0) return;
                setStreamingByThread((prev) => {
                  const next = { ...prev };
                  for (const [k, delta] of Object.entries(batch)) {
                    next[k] = (next[k] ?? '') + delta;
                  }
                  return next;
                });
              });
            }
          }
          break;
        }
        case 'stage.update': {
          if (ev.threadId) {
            const label = ev.stage.replace(/_/g, ' ');
            const text = ev.message ? `${label}: ${ev.message}` : `${label} (${ev.status})`;
            setStepProgressByThread((prev) => ({
              ...prev,
              [ev.threadId!]: text,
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
            const liveInv: ToolInvocation = {
              id: `live-${ev.callId}`,
              callId: ev.callId,
              runId: ev.runId,
              threadId: ev.threadId,
              botId: ev.botId ?? selectedBotIdRef.current ?? '',
              toolName: ev.toolName,
              powerId: ev.powerId ?? 'read_files',
              summary: ev.summary || `Running ${ev.toolName}`,
              status: 'running',
              detailJson: null,
              diffText: null,
              checkpointId: null,
              citationsJson: null,
              createdAt: ev.timestamp,
              finishedAt: null,
            };
            setToolInvocationsByThread((prev) => ({
              ...prev,
              [ev.threadId!]: mergeToolInvocation(prev[ev.threadId!] ?? [], liveInv),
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
            const finishedStatus = ev.status ?? (ev.ok ? 'completed' : 'failed');
            const finishedInv: ToolInvocation = {
              id: `live-${ev.callId}`,
              callId: ev.callId,
              runId: ev.runId,
              threadId: ev.threadId,
              botId: ev.botId ?? selectedBotIdRef.current ?? '',
              toolName: ev.toolName,
              powerId: ev.powerId ?? 'read_files',
              summary: ev.summary || ev.toolName,
              status: finishedStatus,
              detailJson: ev.detailJson ?? null,
              diffText: ev.diffText ?? null,
              checkpointId: ev.checkpointId ?? null,
              citationsJson: ev.citationsJson ?? null,
              createdAt: ev.timestamp,
              finishedAt: ev.timestamp,
            };
            setToolInvocationsByThread((prev) => ({
              ...prev,
              [ev.threadId!]: mergeToolInvocation(prev[ev.threadId!] ?? [], finishedInv),
            }));
            if (
              (ev.powerId && UNTRUSTED_POWER_IDS.has(ev.powerId)) ||
              (ev.detailJson && ev.detailJson.includes('<untrusted_'))
            ) {
              setTaintedRunIds((prev) => {
                if (prev.has(ev.runId)) return prev;
                const next = new Set(prev);
                next.add(ev.runId);
                return next;
              });
            }
          }
          break;
        }
        case 'takeover_requested': {
          setSystemBanner(
            `Human takeover requested: ${ev.reason}. Open the Computer tab to take control.`,
          );
          break;
        }
        case 'takeover_resumed': {
          setSystemBanner('Control handed back — bot resumed.');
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
              if (ev.status === 'stopped') {
                setToolInvocationsByThread((prev) => {
                  const list = prev[ev.threadId!];
                  if (!list || !list.some((i) => i.runId === ev.runId && i.status === 'running')) {
                    return prev;
                  }
                  return {
                    ...prev,
                    [ev.threadId!]: list.map((i) =>
                      i.runId === ev.runId && i.status === 'running'
                        ? { ...i, status: 'stopped' as const }
                        : i,
                    ),
                  };
                });
              }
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
          setToolInvocationsByThread((prev) => {
            let changed = false;
            const next: Record<string, ToolInvocation[]> = {};
            for (const [tid, list] of Object.entries(prev)) {
              if (list.some((i) => i.status === 'running')) {
                changed = true;
                next[tid] = list.map((i) =>
                  i.status === 'running' ? { ...i, status: 'stopped' as const } : i,
                );
              } else {
                next[tid] = list;
              }
            }
            return changed ? next : prev;
          });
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
      setToolInvocationsByThread((prev) => {
        let changed = false;
        const next: Record<string, ToolInvocation[]> = {};
        for (const [tid, list] of Object.entries(prev)) {
          if (list.some((i) => i.status === 'running')) {
            changed = true;
            next[tid] = list.map((i) =>
              i.status === 'running' ? { ...i, status: 'stopped' as const } : i,
            );
          } else {
            next[tid] = list;
          }
        }
        return changed ? next : prev;
      });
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
      const curBotId = selectedBotIdRef.current;
      if (curBotId) {
        snapshotScrollFor(curBotId, activeSlotByBotRef.current[curBotId] ?? 1);
      }
      const nextSlot =
        activeSlotByBotRef.current[botId] ??
        botsRef.current.find((b) => b.id === botId)?.activeWorkspaceSlot ??
        1;
      pendingScrollRestoreKeyRef.current = slotKey(botId, nextSlot);
      justJumpedRef.current = false;
      const targetThread = (threadsByBotRef.current[botId] ?? []).find(
        (t) => t.workspaceSlot === nextSlot,
      );
      if (targetThread) {
        clearUnreadThread(targetThread.id);
      }
      setSelectedBotId(botId);
    });

    return () => {
      unsubEvents();
      unsubGlobalStop();
      unsubSelectBot();
    };
  }, [snapshotScrollFor, clearUnreadThread]);

  // Scroll to target message when jumping from Universal Search, restore per-slot scroll, or auto-scroll to latest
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
        pendingScrollRestoreKeyRef.current = null;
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

    const scrollEl = chatScrollRef.current;
    if (currentSlotKey && pendingScrollRestoreKeyRef.current === currentSlotKey) {
      if (activeThreadId && !loadedThreadsRef.current.has(activeThreadId) && activeMessages.length === 0) {
        return;
      }
      const saved = scrollBySlotRef.current[currentSlotKey];
      pendingScrollRestoreKeyRef.current = null;
      if (scrollEl && saved && !saved.atBottom) {
        scrollEl.scrollTop = saved.top;
      } else {
        chatEndRef.current?.scrollIntoView({ behavior: 'auto' });
      }
      return;
    }

    const saved = currentSlotKey ? scrollBySlotRef.current[currentSlotKey] : undefined;
    if (saved && !saved.atBottom) {
      return;
    }

    chatEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [
    currentSlotKey,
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

  const handleSelectBot = useCallback(
    (botId: string) => {
      const curBotId = selectedBotIdRef.current;
      if (curBotId && curBotId !== botId) {
        snapshotScrollFor(curBotId, activeSlotByBotRef.current[curBotId] ?? 1);
      }
      const nextSlot =
        activeSlotByBotRef.current[botId] ??
        botsRef.current.find((b) => b.id === botId)?.activeWorkspaceSlot ??
        1;
      pendingScrollRestoreKeyRef.current = slotKey(botId, nextSlot);
      justJumpedRef.current = false;
      const targetThread = (threadsByBotRef.current[botId] ?? []).find(
        (t) => t.workspaceSlot === nextSlot,
      );
      if (targetThread) {
        clearUnreadThread(targetThread.id);
      }
      setSelectedBotId(botId);
      setErrorBanner(null);
    },
    [snapshotScrollFor, clearUnreadThread],
  );

  // --- Workspace Slot Handlers ---
  const handleSelectSlot = useCallback(
    async (slot: number, options?: { createIfEmpty?: boolean }) => {
      const curBotId = selectedBotIdRef.current;
      const botSnapshot = botsRef.current.find((b) => b.id === curBotId);
      if (!curBotId || !botSnapshot || !window.sanctum) return;
      if (slot < 1 || slot > 5) return;

      const createIfEmpty = options?.createIfEmpty !== false;
      const prevSlot = activeSlotByBotRef.current[curBotId] ?? botSnapshot.activeWorkspaceSlot ?? 1;
      if (prevSlot !== slot) {
        snapshotScrollFor(curBotId, prevSlot);
        justJumpedRef.current = false;
        pendingScrollRestoreKeyRef.current = slotKey(curBotId, slot);
      }

      activeSlotByBotRef.current = { ...activeSlotByBotRef.current, [curBotId]: slot };
      setActiveSlotByBot((prev) => ({ ...prev, [curBotId]: slot }));

      const existing = threadsByBotRef.current[curBotId] ?? [];
      const existingThread = existing.find((t) => t.workspaceSlot === slot) ?? null;

      if (existingThread) {
        clearUnreadThread(existingThread.id);
        setThreadsByBot((prev) => ({
          ...prev,
          [curBotId]: (prev[curBotId] ?? []).map((t) => ({
            ...t,
            isActiveTab: t.id === existingThread.id,
          })),
        }));
        const [slotRes, , msgsRes] = await Promise.all([
          window.sanctum.setActiveWorkspaceSlot(curBotId, slot),
          subscribeThreadSafe(existingThread.id),
          window.sanctum.listMessages(existingThread.id, 0),
        ]);
        if (slotRes.ok && slotRes.data.bot) {
          setBots((prev) => prev.map((b) => (b.id === slotRes.data.bot!.id ? slotRes.data.bot! : b)));
        }
        if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
          loadedThreadsRef.current.add(existingThread.id);
          setMessagesByThread((prev) => ({
            ...prev,
            [existingThread.id]: msgsRes.data.messages!,
          }));
        }
        return;
      }

      const slotRes = await window.sanctum.setActiveWorkspaceSlot(curBotId, slot);
      if (slotRes.ok && slotRes.data.bot) {
        setBots((prev) => prev.map((b) => (b.id === slotRes.data.bot!.id ? slotRes.data.bot! : b)));
      }

      if (!createIfEmpty) {
        setThreadsByBot((prev) => ({
          ...prev,
          [curBotId]: (prev[curBotId] ?? []).map((t) => ({ ...t, isActiveTab: false })),
        }));
        return;
      }

      const title = existing.length === 0 ? botSnapshot.name : `Workspace ${slot}`;
      const createdRes = await window.sanctum.createThread({
        title,
        primaryBotId: curBotId,
        kind: 'direct',
        workspaceSlot: slot,
        isActiveTab: true,
      });
      if (!createdRes.ok || !createdRes.data.thread) {
        setErrorBanner('Could not start a new workspace chat.');
        return;
      }
      const created = createdRes.data.thread;
      const updatedList = [
        ...(threadsByBotRef.current[curBotId] ?? []).map((t) => ({ ...t, isActiveTab: false })),
        created,
      ];
      threadsByBotRef.current = { ...threadsByBotRef.current, [curBotId]: updatedList };
      setThreadsByBot((prev) => ({ ...prev, [curBotId]: updatedList }));
      loadedThreadsRef.current.add(created.id);
      setMessagesByThread((prev) => ({ ...prev, [created.id]: [] }));
      await subscribeThreadSafe(created.id);
    },
    [snapshotScrollFor, clearUnreadThread, subscribeThreadSafe],
  );

  const handleSelectRoom = useCallback(
    async (roomId: string) => {
      setSelectedRoomId(roomId);
      setPanelOpen(false);
      if (!window.sanctum) return;
      void subscribeThreadSafe(roomId);
      const msgRes = await window.sanctum.listMessages(roomId);
      if (msgRes.ok && Array.isArray(msgRes.data.messages)) {
        setMessagesByThread((prev) => ({ ...prev, [roomId]: msgRes.data.messages! }));
      }
    },
    [subscribeThreadSafe],
  );

  const handlePickFiles = async (target: 'bot' | 'room') => {
    if (!window.sanctum) return;
    const botIds =
      target === 'room'
        ? selectedRoom?.participantBotIds ?? []
        : selectedBot
          ? [selectedBot.id]
          : [];
    const res = await window.sanctum.pickFiles(botIds);
    if (res.canceled || res.files.length === 0) return;
    const setter = target === 'room' ? setRoomPendingFiles : setPendingFiles;
    setter((prev) => {
      const seen = new Set(prev.map((f) => f.path));
      const merged = [...prev];
      for (const file of res.files) {
        if (!seen.has(file.path) && merged.length < 5) {
          seen.add(file.path);
          merged.push(file);
        }
      }
      return merged;
    });
  };

  const handleSendRoomMessage = async () => {
    if (!selectedRoom || !window.sanctum) return;
    const text = roomDraft.trim();
    const filesToSend = roomPendingFiles;
    if ((!text && filesToSend.length === 0) || roomSending) return;
    const payload = buildMessageWithAttachments(text, filesToSend);
    setRoomSending(true);
    setRoomDraft('');
    setRoomPendingFiles([]);
    try {
      const res = await window.sanctum.sendRoomMessage(selectedRoom.id, payload);
      if (!res.ok) {
        setErrorBanner(res.data.error ?? 'Could not send room message.');
        setRoomDraft(text);
        setRoomPendingFiles(filesToSend);
      }
      const roomsRes = await window.sanctum.listRooms();
      if (roomsRes.ok && Array.isArray(roomsRes.data.rooms)) {
        setRooms(roomsRes.data.rooms);
      }
    } finally {
      setRoomSending(false);
    }
  };

  const handleDeleteRoom = async (room: RoomSummary) => {
    if (!window.sanctum) return;
    const res = await window.sanctum.deleteRoom(room.id);
    if (res.ok) {
      setRooms((prev) => prev.filter((r) => r.id !== room.id));
      if (selectedRoomId === room.id) {
        setSelectedRoomId(null);
      }
    }
  };

  // Global keyboard shortcuts (Ctrl+1..5, Ctrl+B, Ctrl+K, Ctrl+. / Ctrl+Alt+S, Esc)
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if ((mod && e.altKey && e.key.toLowerCase() === 's') || (mod && !e.altKey && e.key === '.')) {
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
      if (
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        !e.repeat &&
        (e.key === '1' || e.key === '2' || e.key === '3' || e.key === '4' || e.key === '5')
      ) {
        const modalOpen =
          Boolean(deleteConfirm) ||
          Boolean(replaceSlotModal) ||
          Boolean(editingBot) ||
          createModalOpen ||
          transferModalOpen ||
          settingsOpen ||
          onboardingOpen ||
          searchOpen;
        const inlineRenameActive = Boolean(
          document.querySelector('[data-testid="workspace-rename-input"]'),
        );
        if (!modalOpen && !inlineRenameActive && selectedBotIdRef.current) {
          e.preventDefault();
          void handleSelectSlot(Number(e.key), { createIfEmpty: true });
        }
        return;
      }
      if (e.key === 'Escape') {
        if (deleteConfirm) {
          setDeleteConfirm(null);
        } else if (replaceSlotModal) {
          setReplaceSlotModal(null);
          pendingJumpRef.current = null;
        } else if (editingRoom || roomModalOpen) {
          setEditingRoom(null);
          setRoomModalOpen(false);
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
    replaceSlotModal,
    settingsOpen,
    transferModalOpen,
    editingRoom,
    roomModalOpen,
    editingBot,
    createModalOpen,
    onboardingOpen,
    bots.length,
    searchOpen,
    editingMessageId,
    panelOpen,
    handleGlobalStop,
    handleSelectSlot,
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

  const handleDuplicateBot = async (bot: Bot) => {
    if (!window.sanctum) return;
    const res = await window.sanctum.duplicateBot(bot.id);
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not duplicate bot.');
    }
    const copy = res.data.bot;
    setBots((prev) => [...prev, copy]);
    setSelectedBotId(copy.id);
  };

  const handleDeleteAllConversations = async (bot: Bot) => {
    if (!window.sanctum) return;
    const res = await window.sanctum.deleteAllConversations(bot.id);
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not delete conversations.');
    }
    setThreadsByBot((prev) => ({ ...prev, [bot.id]: [] }));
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
      setActiveSlotByBot((prev) => {
        const next = { ...prev };
        delete next[botId];
        activeSlotByBotRef.current = next;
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
      loadedThreadsRef.current.delete(target.id);
      clearUnreadThread(target.id);
      setMessagesByThread((prev) => {
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      if (botId) {
        const prevThreads = threadsByBotRef.current[botId] ?? [];
        const remainingThreads = prevThreads.filter((t) => t.id !== target.id);
        threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: remainingThreads };
        setThreadsByBot((prev) => ({ ...prev, [botId]: remainingThreads }));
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

  const handleRenameThread = async (threadId: string, title: string) => {
    if (!selectedBot || !window.sanctum) return;
    const res = await window.sanctum.updateThread(threadId, { title });
    if (!res.ok || !res.data.thread) {
      setErrorBanner(res.data.message || 'Could not rename chat.');
      return;
    }
    const updated = res.data.thread;
    const botId = selectedBot.id;
    const nextList = (threadsByBotRef.current[botId] ?? []).map((t) =>
      t.id === updated.id ? updated : t,
    );
    threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: nextList };
    setThreadsByBot((prev) => ({ ...prev, [botId]: nextList }));
  };

  const handleClearSlot = async (_slot: number, thread: Thread) => {
    if (!selectedBot || !window.sanctum) return;
    const botId = selectedBot.id;
    const res = await window.sanctum.updateThread(thread.id, {
      workspaceSlot: null,
      tabOpen: false,
      isActiveTab: false,
    });
    if (!res.ok || !res.data.thread) {
      setErrorBanner(res.data.message || 'Could not clear workspace slot.');
      return;
    }
    const cleared = res.data.thread;
    const nextList = (threadsByBotRef.current[botId] ?? []).map((t) =>
      t.id === cleared.id ? cleared : t,
    );
    threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: nextList };
    setThreadsByBot((prev) => ({ ...prev, [botId]: nextList }));
    clearUnreadThread(thread.id);
  };

  const assignThreadAndActivateSlot = useCallback(
    async (
      botId: string,
      targetThread: Thread,
      slot: number,
      displaceToHistory: boolean,
      pendingJumpMessageId?: string,
    ) => {
      if (!window.sanctum) return;
      const curBotId = selectedBotIdRef.current;
      if (curBotId) {
        snapshotScrollFor(curBotId, activeSlotByBotRef.current[curBotId] ?? 1);
      }

      const res = await window.sanctum.assignThreadToWorkspaceSlot(
        botId,
        targetThread.id,
        slot,
        displaceToHistory,
      );
      if (!res.ok || !res.data.thread) {
        throw new Error(res.data.message || 'Could not open chat in workspace slot.');
      }
      const assigned = res.data.thread;
      const displaced = res.data.displacedThread ?? null;

      const existing = threadsByBotRef.current[botId] ?? [];
      const hasAssigned = existing.some((t) => t.id === assigned.id);
      const nextList = existing.map((t) => {
        if (t.id === assigned.id) return assigned;
        if (displaced && t.id === displaced.id) return displaced;
        return { ...t, isActiveTab: false };
      });
      if (!hasAssigned) {
        nextList.push(assigned);
      }

      threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: nextList };
      setThreadsByBot((prev) => ({ ...prev, [botId]: nextList }));
      setBots((prev) =>
        prev.map((b) => (b.id === botId ? { ...b, activeWorkspaceSlot: slot } : b)),
      );
      activeSlotByBotRef.current = { ...activeSlotByBotRef.current, [botId]: slot };
      setActiveSlotByBot((prev) => ({ ...prev, [botId]: slot }));
      clearUnreadThread(assigned.id);

      if (pendingJumpMessageId) {
        justJumpedRef.current = false;
        pendingJumpRef.current = { threadId: assigned.id, messageId: pendingJumpMessageId };
        pendingScrollRestoreKeyRef.current = null;
      } else {
        justJumpedRef.current = false;
        pendingScrollRestoreKeyRef.current = slotKey(botId, slot);
      }

      setSelectedBotId(botId);
      await subscribeThreadSafe(assigned.id);
      const msgsRes = await window.sanctum.listMessages(assigned.id, 0);
      if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
        loadedThreadsRef.current.add(assigned.id);
        setMessagesByThread((prev) => ({ ...prev, [assigned.id]: msgsRes.data.messages! }));
      }
    },
    [snapshotScrollFor, clearUnreadThread, subscribeThreadSafe],
  );

  const handleOpenHistoryThread = async (threadId: string) => {
    if (!selectedBot || !window.sanctum) return;
    const botId = selectedBot.id;
    const botThreadList = threadsByBotRef.current[botId] ?? [];
    const targetThread = botThreadList.find((t) => t.id === threadId);
    if (!targetThread) return;

    const freeSlot = [1, 2, 3, 4, 5].find(
      (s) => !botThreadList.some((t) => t.workspaceSlot === s),
    );
    if (freeSlot !== undefined) {
      await assignThreadAndActivateSlot(botId, targetThread, freeSlot, false);
      return;
    }

    setReplaceSlotModal({ botId, targetThread });
  };

  const handleRequestDeleteThread = (thread: Thread) => {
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

    const threadsRes = await window.sanctum.listThreads(result.botId);
    const threads = threadsRes.ok && Array.isArray(threadsRes.data.threads)
      ? threadsRes.data.threads
      : [];
    threadsByBotRef.current = { ...threadsByBotRef.current, [result.botId]: threads };
    setThreadsByBot((prev) => ({ ...prev, [result.botId]: threads }));

    const targetThread = threads.find((t) => t.id === result.threadId);
    if (!targetThread) {
      setErrorBanner('Could not locate conversation.');
      return;
    }

    if (targetThread.workspaceSlot != null) {
      const targetSlot = targetThread.workspaceSlot;
      const curBotId = selectedBotIdRef.current;
      if (curBotId) {
        snapshotScrollFor(curBotId, activeSlotByBotRef.current[curBotId] ?? 1);
      }

      justJumpedRef.current = false;
      pendingJumpRef.current = { threadId: result.threadId, messageId: result.messageId };
      pendingScrollRestoreKeyRef.current = null;

      const slotRes = await window.sanctum.setActiveWorkspaceSlot(result.botId, targetSlot);
      if (slotRes.ok && slotRes.data.bot) {
        setBots((prev) => prev.map((b) => (b.id === slotRes.data.bot!.id ? slotRes.data.bot! : b)));
      }
      activeSlotByBotRef.current = { ...activeSlotByBotRef.current, [result.botId]: targetSlot };
      setActiveSlotByBot((prev) => ({ ...prev, [result.botId]: targetSlot }));
      clearUnreadThread(result.threadId);
      setSelectedBotId(result.botId);

      await subscribeThreadSafe(result.threadId);
      const msgsRes = await window.sanctum.listMessages(result.threadId, 0);
      if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
        loadedThreadsRef.current.add(result.threadId);
        setMessagesByThread((prev) => ({ ...prev, [result.threadId]: msgsRes.data.messages! }));
      }
      return;
    }

    // Chat is in History (workspaceSlot === null)
    const freeSlot = [1, 2, 3, 4, 5].find(
      (s) => !threads.some((t) => t.workspaceSlot === s),
    );
    if (freeSlot !== undefined) {
      await assignThreadAndActivateSlot(
        result.botId,
        targetThread,
        freeSlot,
        false,
        result.messageId,
      );
      return;
    }

    // All 5 slots are full on result.botId — ask which slot to replace
    pendingJumpRef.current = { threadId: result.threadId, messageId: result.messageId };
    setReplaceSlotModal({
      botId: result.botId,
      targetThread,
      pendingJumpMessageId: result.messageId,
    });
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

    const nextSlot = newlyMovedThread?.workspaceSlot ?? targetBot?.activeWorkspaceSlot ?? 1;
    const nextSlotByBot = { ...activeSlotByBotRef.current };
    delete nextSlotByBot[sourceId];
    nextSlotByBot[targetBotId] = nextSlot;
    activeSlotByBotRef.current = nextSlotByBot;
    setActiveSlotByBot(nextSlotByBot);

    if (newlyMovedThread) {
      if (newlyMovedThread.workspaceSlot != null) {
        await window.sanctum.setActiveWorkspaceSlot(targetBotId, newlyMovedThread.workspaceSlot);
      }
      await subscribeThreadSafe(newlyMovedThread.id);
      const msgsRes = await window.sanctum.listMessages(newlyMovedThread.id, 0);
      if (msgsRes.ok && Array.isArray(msgsRes.data.messages)) {
        loadedThreadsRef.current.add(newlyMovedThread.id);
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
    const filesToSend = pendingFiles;
    const imagesToSend = pendingImages;
    if ((!text && filesToSend.length === 0 && imagesToSend.length === 0) || !selectedBot || !window.sanctum || sending) return;
    const payload = buildMessageWithAttachments(text, filesToSend);
    const botId = selectedBot.id;
    const slot = activeSlotByBotRef.current[botId] ?? selectedBot.activeWorkspaceSlot ?? 1;

    justJumpedRef.current = false;
    pendingScrollRestoreKeyRef.current = null;
    scrollBySlotRef.current[slotKey(botId, slot)] = {
      top: Number.MAX_SAFE_INTEGER,
      atBottom: true,
    };
    setErrorBanner(null);
    setSystemBanner(null);
    setDraftForSlot(botId, slot, '');
    setPendingFiles([]);
    setPendingImages([]);

    let targetThreadId = activeThreadId;
    if (!targetThreadId) {
      setSending(true);
      try {
        const titleSeed = text || filesToSend[0]?.name || `Workspace ${slot}`;
        const createdRes = await window.sanctum.createThread({
          title: summarizePlain(titleSeed).slice(0, 32) || `Workspace ${slot}`,
          primaryBotId: botId,
          kind: 'direct',
          workspaceSlot: slot,
          isActiveTab: true,
        });
        if (!createdRes.ok || !createdRes.data.thread) {
          setErrorBanner('Could not start chat in this workspace slot.');
          setDraftForSlot(botId, slot, text);
          setPendingFiles(filesToSend);
          setSending(false);
          return;
        }
        const created = createdRes.data.thread;
        targetThreadId = created.id;
        const updatedList = [
          ...(threadsByBotRef.current[botId] ?? []).map((t) => ({ ...t, isActiveTab: false })),
          created,
        ];
        threadsByBotRef.current = { ...threadsByBotRef.current, [botId]: updatedList };
        setThreadsByBot((prev) => ({ ...prev, [botId]: updatedList }));
        loadedThreadsRef.current.add(created.id);
        setMessagesByThread((prev) => ({ ...prev, [created.id]: [] }));
        await subscribeThreadSafe(created.id);
      } catch {
        setErrorBanner('Could not reach the local daemon.');
        setDraftForSlot(botId, slot, text);
        setPendingFiles(filesToSend);
        setSending(false);
        return;
      }
    }

    setSending(true);
    setSendingThreadId(targetThreadId);
    try {
      const idempotencyKey = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const roleOptions =
        selectedBot?.roleId === 'researcher'
          ? { research: { depth: researchDepth } }
          : selectedBot?.roleId === 'coding_buddy'
            ? { coding: { mode: codeMode } }
            : undefined;
      const res =
        imagesToSend.length > 0 && window.sanctum.sendMessageWithImages
          ? await window.sanctum.sendMessageWithImages(
              targetThreadId,
              payload || '(Image attached)',
              imagesToSend.map((img) => ({
                mimeType: img.mimeType,
                base64: img.base64,
                filename: img.filename,
              })),
              idempotencyKey,
            )
          : await window.sanctum.sendMessage(
              targetThreadId,
              payload,
              idempotencyKey,
              roleOptions,
            );
      if (!res.ok) {
        const errData = res.data as { error?: string; message?: string };
        setErrorBanner(errData.error ?? errData.message ?? 'Message could not be sent.');
        setDraftForSlot(botId, slot, text);
        setPendingFiles(filesToSend);
        setPendingImages(imagesToSend);
        return;
      }
      if (res.data.message) {
        const createdMsg = res.data.message;
        setMessagesByThread((prev) => {
          const list = prev[targetThreadId!] ?? [];
          if (list.some((m) => m.id === createdMsg.id)) return prev;
          return { ...prev, [targetThreadId!]: [...list, createdMsg] };
        });
      }
      if (res.data.run) {
        runThreadByIdRef.current[res.data.run.id] = targetThreadId;
        setActiveRunByThread((prev) => ({ ...prev, [targetThreadId!]: res.data.run!.id }));
        setRunStatusByThread((prev) => ({ ...prev, [targetThreadId!]: res.data.run!.status }));
      }
    } catch {
      setErrorBanner('Could not reach the local daemon.');
      setDraftForSlot(botId, slot, text);
      setPendingFiles(filesToSend);
    } finally {
      setSending(false);
      setSendingThreadId(null);
    }
  };

  const slashMatches = useMemo(() => getMatchingSlashCommands(draft), [draft]);
  const roomSlashMatches = useMemo(() => getMatchingSlashCommands(roomDraft), [roomDraft]);

  const applySlashCommand = (cmd: SlashCommandSpec, target: 'bot' | 'room') => {
    const nextValue = cmd.command === '/help' ? '/help' : `${cmd.command} `;
    if (target === 'room') {
      setRoomDraft(nextValue);
    } else if (selectedBot) {
      setDraftForSlot(selectedBot.id, activeSlot, nextValue);
    }
    setSlashIndex(0);
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((prev) => (prev + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((prev) => (prev - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        const chosen = slashMatches[slashIndex % slashMatches.length];
        if (chosen) applySlashCommand(chosen, 'bot');
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (selectedBot) setDraftForSlot(selectedBot.id, activeSlot, '');
        return;
      }
    }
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

  const handleRewindCheckpoint = useCallback(
    async (
      botId: string,
      checkpointId: string,
    ): Promise<{ ok: boolean; restoredPath?: string; message?: string }> => {
      if (!window.sanctum?.rewindCheckpoint) {
        return { ok: false, message: 'Undo is not available.' };
      }
      const res = await window.sanctum.rewindCheckpoint(botId, checkpointId);
      if (!res.ok) {
        return { ok: false, message: res.data.message || 'Could not undo this edit.' };
      }
      const restoredPath = res.data.result?.restoredPath ?? 'restored';
      setRewoundCheckpoints((prev) => ({ ...prev, [checkpointId]: restoredPath }));
      return { ok: true, restoredPath };
    },
    [],
  );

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

  const replaceSlotOptions: SlotReplaceOption[] = useMemo(() => {
    if (!replaceSlotModal) return [];
    const list = threadsByBot[replaceSlotModal.botId] ?? [];
    return [1, 2, 3, 4, 5]
      .map((slot) => {
        const thread = list.find((t) => t.workspaceSlot === slot);
        if (!thread) return null;
        const needsYou = waitingApprovalThreads.has(thread.id);
        const isWorking = !needsYou && Boolean(activeRunByThread[thread.id]);
        return { slot, thread, isWorking, needsYou };
      })
      .filter((x): x is SlotReplaceOption => x !== null);
  }, [replaceSlotModal, threadsByBot, waitingApprovalThreads, activeRunByThread]);

  useEffect(() => {
    let cancelled = false;
    void window.sanctum?.getLockStatus().then((res) => {
      if (!cancelled && res.ok && res.data.status) {
        setAppLockStatus(res.data.status);
      }
    });
    const onLockKey = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        void window.sanctum?.lockApp().then((res) => {
          if (res.ok && res.data.status) {
            setAppLockStatus(res.data.status);
          }
        });
      }
    };
    window.addEventListener('keydown', onLockKey);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onLockKey);
    };
  }, []);

  const handleExportThread = async (threadId: string, format: 'markdown' | 'html') => {
    if (!window.sanctum?.exportThread) return;
    const res = await window.sanctum.exportThread(threadId, {
      format,
      includeTools: false,
      includeCitations: true,
    });
    if (res.ok && res.savedPath) {
      setSystemBanner(`Exported chat to ${res.savedPath}`);
    } else if (!res.canceled && res.message) {
      setErrorBanner(res.message);
    }
  };

  if (appLockStatus?.locked) {
    return (
      <LockScreen
        status={appLockStatus}
        onUnlocked={(nextStatus) => {
          setAppLockStatus(nextStatus);
          window.location.reload();
        }}
      />
    );
  }

  return (
    <div className={shellClasses}>
      <ContactSidebar
        bots={bots}
        rooms={rooms}
        selectedBotId={selectedBotId}
        selectedRoomId={selectedRoomId}
        botPreviews={botPreviews}
        theme={theme}
        hasActiveRuns={hasActiveRuns}
        onOpenSearch={() => setSearchOpen(true)}
        onSelectBot={(botId) => {
          setSelectedRoomId(null);
          handleSelectBot(botId);
        }}
        onSelectRoom={(roomId) => void handleSelectRoom(roomId)}
        onOpenCreateBot={() => setCreateModalOpen(true)}
        onOpenCreateRoom={() => setRoomModalOpen(true)}
        onEditBot={(bot) => setEditingBot(bot)}
        onEditRoom={(room) => setEditingRoom(room)}
        onDeleteRoom={(room) => void handleDeleteRoom(room)}
        onRequestDeleteBot={handleRequestDeleteBot}
        onOpenSettings={(tab) => {
          setSettingsTab(tab);
          setSettingsOpen(true);
        }}
        onToggleTheme={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
        onGlobalStop={() => void handleGlobalStop()}
      />

      <main className="chat-pane" aria-label="Conversation">
        {selectedRoom ? (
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
              <div className="chat-header-pill" data-testid="room-header-pill">
                <Users size={16} strokeWidth={1.7} />
                <span>{selectedRoom.title}</span>
                <span className="room-count-pill">{selectedRoom.participantBotIds.length} bots</span>
              </div>
              <div className="room-header-members">
                {selectedRoom.participantBotIds
                  .map((id) => bots.find((b) => b.id === id))
                  .filter((b): b is Bot => Boolean(b))
                  .map((b) => (
                    <span key={b.id} className="room-member-chip" title={b.name}>
                      <BotAvatar bot={b} theme={theme} size={20} />
                      <span>{b.name}</span>
                    </span>
                  ))}
                <button
                  type="button"
                  className="btn btn-neutral btn-xs"
                  onClick={() => setEditingRoom(selectedRoom)}
                >
                  Edit members
                </button>
              </div>
            </div>

            <div className="chat-stage">
              <div className="chat-scroll" data-testid="room-chat-stream">
                <div className="chat-col">
                  {(messagesByThread[selectedRoom.id] ?? []).length === 0 && (
                    <div className="empty-state" style={{ paddingTop: 56 }}>
                      <Users size={36} strokeWidth={1.5} />
                      <div className="empty-state-title">{selectedRoom.title}</div>
                      <div className="empty-state-sub">
                        Mention @BotName to target one bot, or send a prompt for the team to collaborate.
                      </div>
                    </div>
                  )}

                  {(messagesByThread[selectedRoom.id] ?? []).map((msg) => {
                    if (msg.senderType === 'user') {
                      return (
                        <div key={msg.id} className="msg-user-wrap">
                          <div className="msg-user">{msg.contentMd}</div>
                        </div>
                      );
                    }
                    const senderBot = bots.find((b) => b.id === msg.senderBotId);
                    return (
                      <div key={msg.id} className="msg-bot">
                        {senderBot && (
                          <div className="room-sender-badge">
                            <BotAvatar bot={senderBot} theme={theme} size={18} />
                            <span>{senderBot.name}</span>
                          </div>
                        )}
                        <MarkdownMessage content={msg.contentMd} />
                      </div>
                    );
                  })}

                  {streamingByThread[selectedRoom.id] && (
                    <div className="msg-bot">
                      <MarkdownMessage content={streamingByThread[selectedRoom.id]!} />
                    </div>
                  )}

                  {activeRunByThread[selectedRoom.id] && !streamingByThread[selectedRoom.id] && (
                    <div className="typing-bubble" aria-label="Room bots working">
                      <span className="typing-dots" aria-hidden="true">
                        <span className="typing-dot" />
                        <span className="typing-dot" />
                        <span className="typing-dot" />
                      </span>
                    </div>
                  )}

                  {selectedRoom.participantBotIds
                    .flatMap((bid) => approvalsByBot[bid] ?? [])
                    .filter((a) => approvalThreadById[a.id] === selectedRoom.id || a.status === 'pending')
                    .map((approval) => (
                      <ApprovalCard
                        key={approval.id}
                        approval={approval}
                        tainted={taintedRunIds.has(approval.runId)}
                        onResolve={handleResolveApproval}
                      />
                    ))}

                  <div ref={chatEndRef} />
                </div>
              </div>

              <div className="composer-wrap">
                <div className="room-mention-bar">
                  {selectedRoom.participantBotIds
                    .map((id) => bots.find((b) => b.id === id))
                    .filter((b): b is Bot => Boolean(b))
                    .map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        className="room-mention-chip"
                        onClick={() =>
                          setRoomDraft((prev) =>
                            prev.trim().length > 0 ? `${prev.trimEnd()} @${b.name} ` : `@${b.name} `,
                          )
                        }
                      >
                        @{b.name}
                      </button>
                    ))}
                </div>
                {roomSlashMatches.length > 0 && (
                  <div className="slash-menu" role="listbox" aria-label="Slash commands" data-testid="room-slash-menu">
                    {roomSlashMatches.map((item, idx) => (
                      <button
                        key={item.command}
                        type="button"
                        role="option"
                        aria-selected={idx === slashIndex % roomSlashMatches.length}
                        className={`slash-menu-item ${idx === slashIndex % roomSlashMatches.length ? 'active' : ''}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applySlashCommand(item, 'room');
                        }}
                      >
                        <span className="slash-menu-cmd">{item.usage}</span>
                        <span className="slash-menu-desc">{item.description}</span>
                      </button>
                    ))}
                  </div>
                )}
                {roomPendingFiles.length > 0 && (
                  <div className="composer-attachments" data-testid="room-composer-attachments">
                    {roomPendingFiles.map((file) => (
                      <span key={file.path} className="composer-attachment-chip">
                        <Paperclip size={12} strokeWidth={1.8} aria-hidden="true" />
                        <span className="composer-attachment-name" title={file.path}>
                          {file.name}
                        </span>
                        <span className="composer-attachment-size">
                          {formatAttachmentSize(file.sizeBytes)}
                        </span>
                        <button
                          type="button"
                          className="composer-attachment-remove"
                          aria-label={`Remove ${file.name}`}
                          onClick={() =>
                            setRoomPendingFiles((prev) => prev.filter((f) => f.path !== file.path))
                          }
                        >
                          <X size={12} strokeWidth={2} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="composer">
                  <button
                    type="button"
                    className="composer-attach-btn"
                    data-testid="room-composer-attach-btn"
                    aria-label="Attach files"
                    title="Attach files (up to 5)"
                    disabled={roomSending || roomPendingFiles.length >= 5}
                    onClick={() => void handlePickFiles('room')}
                  >
                    <Paperclip size={16} strokeWidth={1.7} />
                  </button>
                  <textarea
                    rows={1}
                    className="composer-input"
                    data-testid="room-composer-input"
                    placeholder={`Message ${selectedRoom.title} (@BotName or /search)`}
                    value={roomDraft}
                    onChange={(e) => {
                      setRoomDraft(e.target.value);
                      setSlashIndex(0);
                    }}
                    onKeyDown={(e) => {
                      if (roomSlashMatches.length > 0) {
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setSlashIndex((prev) => (prev + 1) % roomSlashMatches.length);
                          return;
                        }
                        if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setSlashIndex((prev) => (prev - 1 + roomSlashMatches.length) % roomSlashMatches.length);
                          return;
                        }
                        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                          e.preventDefault();
                          const chosen = roomSlashMatches[slashIndex % roomSlashMatches.length];
                          if (chosen) applySlashCommand(chosen, 'room');
                          return;
                        }
                      }
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void handleSendRoomMessage();
                      }
                    }}
                  />
                  {activeRunByThread[selectedRoom.id] ? (
                    <button
                      type="button"
                      className="send-circle stop-mode"
                      aria-label="Stop room runs"
                      onClick={() => void handleGlobalStop()}
                    >
                      <Square size={14} strokeWidth={2} fill="currentColor" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="send-circle"
                      data-testid="room-composer-send-btn"
                      aria-label="Send room message"
                      disabled={(!roomDraft.trim() && roomPendingFiles.length === 0) || roomSending}
                      onClick={() => void handleSendRoomMessage()}
                    >
                      <ArrowUp size={17} strokeWidth={2} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
        {!selectedBot && <div className="window-drag-strip" aria-hidden="true" />}
        {selectedBot && (
          <>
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
          </>
        )}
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
            <HeaderModelSwitcher
              bot={selectedBot}
              onBotUpdated={(updated) => {
                setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
              }}
            />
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

        {selectedBot &&
          selectedBot.isChiefOfStaff &&
          isModelBelowChiefMinimum(selectedBot.modelId, minChiefParamsB) && (
            <div className="chief-chat-warning-bar">
              <div
                className="chief-small-model-warning"
                data-testid="chief-small-model-warning-chat"
                role="status"
              >
                This model (&lt; {minChiefParamsB}B) may struggle to delegate reliably. Consider a{' '}
                {minChiefParamsB}B+ local model.
              </div>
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
          <div className="chat-stage">
            <WorkspaceIndicator
              activeSlot={activeSlot}
              threads={botThreads}
              activeRunByThread={activeRunByThread}
              waitingApprovalThreads={waitingApprovalThreads}
              unreadThreadIds={unreadThreadIds}
              onSelectSlot={handleSelectSlot}
              onRenameThread={handleRenameThread}
              onClearSlot={handleClearSlot}
              onOpenHistoryThread={handleOpenHistoryThread}
              onRequestDeleteThread={handleRequestDeleteThread}
              onExportThread={handleExportThread}
            />

            <div
              className="chat-scroll"
              ref={chatScrollRef}
              onScroll={handleChatScroll}
              data-testid="chat-stream"
            >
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

                {!activeThreadId && (
                  <div className="empty-state" style={{ paddingTop: 56 }} data-testid="empty-slot-state">
                    <BotAvatar bot={selectedBot} theme={theme} size={48} />
                    <div className="empty-state-title">
                      {selectedBot.name} · Workspace {activeSlot}
                    </div>
                    <div className="empty-state-sub">
                      {getRoleProfile(selectedBot.roleId ?? 'custom')?.ui.emptyState ||
                        selectedBot.job ||
                        'Send a message below to start a new chat in this slot.'}
                    </div>
                    {selectedBot.roleId === 'assistant' && (
                      <div className="role-quick-chips" data-testid="sage-quick-chips">
                        {['Rewrite this clearly: ', 'Explain simply: ', 'Brainstorm ideas for '].map(
                          (prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              className="role-quick-chip"
                              onClick={() => setDraftForSlot(selectedBot.id, activeSlot, prompt)}
                            >
                              {prompt.replace(/[: ]+$/, '')}
                            </button>
                          ),
                        )}
                      </div>
                    )}
                    {selectedBot.roleId === 'inbox_helper' && (
                      <div className="role-quick-chips" data-testid="dawn-quick-chips">
                        <button
                          type="button"
                          className="role-quick-chip"
                          onClick={() =>
                            setDraftForSlot(selectedBot.id, activeSlot, 'Run my morning inbox digest')
                          }
                        >
                          Run morning digest
                        </button>
                      </div>
                    )}
                    {selectedBot.roleId === 'coding_buddy' && (
                      <div className="role-quick-chips" data-testid="forge-quick-chips">
                        <button
                          type="button"
                          className="role-quick-chip"
                          onClick={() => {
                            setCodeMode('review');
                            setDraftForSlot(selectedBot.id, activeSlot, 'Review my changes');
                          }}
                        >
                          Review my changes
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {activeThreadId &&
                  activeMessages.length === 0 &&
                  activeToolInvocations.length === 0 &&
                  activeApprovals.length === 0 &&
                  !activeStreamingText &&
                  !showTypingIndicator && (
                  <div className="empty-state" style={{ paddingTop: 56 }} data-testid="empty-thread-state">
                    <BotAvatar bot={selectedBot} theme={theme} size={48} />
                    <div className="empty-state-title">{selectedBot.name}</div>
                    <div className="empty-state-sub">
                      {getRoleProfile(selectedBot.roleId ?? 'custom')?.ui.emptyState ||
                        selectedBot.job ||
                        'Send a message below to get started.'}
                    </div>
                    {selectedBot.roleId === 'assistant' && (
                      <div className="role-quick-chips" data-testid="sage-quick-chips">
                        {['Rewrite this clearly: ', 'Explain simply: ', 'Brainstorm ideas for '].map(
                          (prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              className="role-quick-chip"
                              onClick={() => setDraftForSlot(selectedBot.id, activeSlot, prompt)}
                            >
                              {prompt.replace(/[: ]+$/, '')}
                            </button>
                          ),
                        )}
                      </div>
                    )}
                    {selectedBot.roleId === 'inbox_helper' && (
                      <div className="role-quick-chips" data-testid="dawn-quick-chips">
                        <button
                          type="button"
                          className="role-quick-chip"
                          onClick={() =>
                            setDraftForSlot(selectedBot.id, activeSlot, 'Run my morning inbox digest')
                          }
                        >
                          Run morning digest
                        </button>
                      </div>
                    )}
                    {selectedBot.roleId === 'coding_buddy' && (
                      <div className="role-quick-chips" data-testid="forge-quick-chips">
                        <button
                          type="button"
                          className="role-quick-chip"
                          onClick={() => {
                            setCodeMode('review');
                            setDraftForSlot(selectedBot.id, activeSlot, 'Review my changes');
                          }}
                        >
                          Review my changes
                        </button>
                      </div>
                    )}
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
                                <SentImageAttachmentsFromJson attachmentsJson={msg.attachmentsJson} />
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
                    const runInvocations = msg.runId
                      ? (invocationsByRunId.get(msg.runId) ?? [])
                      : [];
                    const runCitations: SourceCitation[] = deduplicateCitations([
                      parseCitationsJson(msg.attachmentsJson),
                      ...runInvocations.map((inv) => parseCitationsJson(inv.citationsJson)),
                    ]);
                    return (
                      <div
                        key={msg.id}
                        data-testid="bot-message"
                        data-message-id={msg.id}
                        className={`bot-turn-group ${isHighlighted ? 'msg-search-highlight' : ''}`.trim()}
                      >
                        {runInvocations.length > 0 && (
                          <div className="tool-action-stack" data-testid="tool-action-stack">
                            {runInvocations.map((inv) => (
                              <ToolActionLine
                                key={inv.callId}
                                invocation={inv}
                                botId={selectedBot.id}
                                undonePath={
                                  inv.checkpointId ? (rewoundCheckpoints[inv.checkpointId] ?? null) : null
                                }
                                onRewind={handleRewindCheckpoint}
                              />
                            ))}
                          </div>
                        )}
                        <MarkdownMessage
                          content={msg.contentMd}
                          attachmentsJson={msg.attachmentsJson}
                        />
                        {msg.senderType === 'bot' && msg.recalledContextJson && (
                          <MemoryRecallPill
                            recalledContextJson={msg.recalledContextJson}
                            botId={selectedBot?.id ?? null}
                          />
                        )}
                        {runCitations.length > 0 && <SourceLinksStrip citations={runCitations} />}
                      </div>
                    );
                  })}

                {unattachedToolInvocations.length > 0 && (
                  <div className="tool-action-stack" data-testid="live-tool-action-stack">
                    {unattachedToolInvocations.map((inv) => (
                      <ToolActionLine
                        key={inv.callId}
                        invocation={inv}
                        botId={selectedBot.id}
                        undonePath={
                          inv.checkpointId ? (rewoundCheckpoints[inv.checkpointId] ?? null) : null
                        }
                        onRewind={handleRewindCheckpoint}
                      />
                    ))}
                  </div>
                )}

                {activeStepProgress && unattachedToolInvocations.length === 0 && (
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
                    aria-label={
                      waitingOnWorkerName
                        ? `${selectedBot.name} is waiting on ${waitingOnWorkerName}`
                        : `${selectedBot.name} is typing`
                    }
                  >
                    <span className="typing-dots" aria-hidden="true">
                      <span className="typing-dot" />
                      <span className="typing-dot" />
                      <span className="typing-dot" />
                    </span>
                    {waitingOnWorkerName && (
                      <span className="typing-waiting-text" data-testid="typing-waiting-on">
                        Waiting on {waitingOnWorkerName}...
                      </span>
                    )}
                  </div>
                )}

                {activeApprovals.map((approval) => (
                  <ApprovalCard
                    key={approval.id}
                    approval={approval}
                    tainted={taintedRunIds.has(approval.runId)}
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
              {selectedBot.roleId === 'researcher' && (
                <div className="role-composer-bar" data-testid="research-composer-bar">
                  <span className="role-composer-label">Depth</span>
                  <div className="role-segmented" role="radiogroup" aria-label="Research depth">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={researchDepth === 'quick'}
                      data-testid="research-depth-quick"
                      className={`role-seg-btn ${researchDepth === 'quick' ? 'active' : ''}`}
                      onClick={() => setResearchDepth('quick')}
                    >
                      Quick
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={researchDepth === 'deep'}
                      data-testid="research-depth-deep"
                      className={`role-seg-btn ${researchDepth === 'deep' ? 'active' : ''}`}
                      onClick={() => setResearchDepth('deep')}
                    >
                      Deep
                    </button>
                  </div>
                </div>
              )}
              {selectedBot.roleId === 'coding_buddy' && (
                <div className="role-composer-bar" data-testid="coding-composer-bar">
                  <span className="role-composer-label">Mode</span>
                  <div className="role-segmented" role="radiogroup" aria-label="Coding mode">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={codeMode === 'build'}
                      data-testid="coding-mode-build"
                      className={`role-seg-btn ${codeMode === 'build' ? 'active' : ''}`}
                      onClick={() => setCodeMode('build')}
                    >
                      Build
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={codeMode === 'review'}
                      data-testid="coding-mode-review"
                      className={`role-seg-btn ${codeMode === 'review' ? 'active' : ''}`}
                      onClick={() => setCodeMode('review')}
                    >
                      Review
                    </button>
                  </div>
                  <button
                    type="button"
                    className="role-quick-chip"
                    onClick={() => {
                      setCodeMode('review');
                      setDraftForSlot(selectedBot.id, activeSlot, 'Review my changes');
                    }}
                  >
                    Review my changes
                  </button>
                </div>
              )}
              {slashMatches.length > 0 && (
                <div className="slash-menu" role="listbox" aria-label="Slash commands" data-testid="slash-menu">
                  {slashMatches.map((item, idx) => (
                    <button
                      key={item.command}
                      type="button"
                      role="option"
                      aria-selected={idx === slashIndex % slashMatches.length}
                      data-testid={`slash-option-${item.command.slice(1)}`}
                      className={`slash-menu-item ${idx === slashIndex % slashMatches.length ? 'active' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySlashCommand(item, 'bot');
                      }}
                    >
                      <span className="slash-menu-cmd">{item.usage}</span>
                      <span className="slash-menu-desc">{item.description}</span>
                    </button>
                  ))}
                </div>
              )}
              {pendingFiles.length > 0 && (
                <div className="composer-attachments" data-testid="composer-attachments">
                  {pendingFiles.map((file) => (
                    <span key={file.path} className="composer-attachment-chip">
                      <Paperclip size={12} strokeWidth={1.8} aria-hidden="true" />
                      <span className="composer-attachment-name" title={file.path}>
                        {file.name}
                      </span>
                      <span className="composer-attachment-size">
                        {formatAttachmentSize(file.sizeBytes)}
                      </span>
                      <button
                        type="button"
                        className="composer-attachment-remove"
                        aria-label={`Remove ${file.name}`}
                        onClick={() =>
                          setPendingFiles((prev) => prev.filter((f) => f.path !== file.path))
                        }
                      >
                        <X size={12} strokeWidth={2} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <ComposerMediaBar
                images={pendingImages}
                disabled={sending}
                onAddImages={(items) => setPendingImages((prev) => [...prev, ...items])}
                onRemoveImage={(localId) =>
                  setPendingImages((prev) => prev.filter((img) => img.localId !== localId))
                }
                onTranscriptReady={(text) => {
                  const next = draft ? `${draft.trimEnd()} ${text}` : text;
                  setDraftForSlot(selectedBot.id, activeSlot, next);
                }}
                onMediaError={(msg) => setErrorBanner(msg)}
              />
              <div className="composer">
                <button
                  type="button"
                  className="composer-attach-btn"
                  data-testid="composer-attach-btn"
                  aria-label="Attach files"
                  title="Attach files (up to 5)"
                  disabled={sending || pendingFiles.length >= 5}
                  onClick={() => void handlePickFiles('bot')}
                >
                  <Paperclip size={16} strokeWidth={1.7} />
                </button>
                <textarea
                  rows={1}
                  className="composer-input"
                  data-testid="composer-input"
                  placeholder={`Message ${selectedBot.name} (type / for commands)`}
                  value={draft}
                  onChange={(e) => {
                    setDraftForSlot(selectedBot.id, activeSlot, e.target.value);
                    setSlashIndex(0);
                  }}
                  onKeyDown={handleComposerKeyDown}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData?.files ?? []).filter((f) =>
                      f.type.startsWith('image/'),
                    );
                    if (files.length === 0) return;
                    e.preventDefault();
                    void Promise.all(files.map((f) => fileToPendingImage(f)))
                      .then((items) => {
                        const valid = items.filter((x): x is PendingComposerImage => x !== null);
                        if (valid.length > 0) setPendingImages((prev) => [...prev, ...valid]);
                      })
                      .catch((err) =>
                        setErrorBanner(err instanceof Error ? err.message : 'Invalid pasted image.'),
                      );
                  }}
                  aria-label={`Message ${selectedBot.name}`}
                />
                {activeRunId || (activeThreadId && selectedBot.status === 'working' && activeRunByThread[activeThreadId]) ? (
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
                    disabled={(!draft.trim() && pendingFiles.length === 0 && pendingImages.length === 0) || sending}
                    onClick={() => void handleSendMessage()}
                  >
                    <ArrowUp size={17} strokeWidth={2} />
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
          </>
        )}
      </main>

      <RightPanelShell
        bot={selectedBot}
        bots={bots}
        theme={theme}
        open={panelOpen}
        offlineMode={offlineMode}
        threads={botThreads}
        activeThreadId={activeThreadId}
        globalBackground={globalBackground}
        resolvedImageUrls={resolvedBgImages}
        onEnsureImageUrl={ensureBackgroundImageUrl}
        onUpdateBotBackground={handleUpdateBotBackground}
        onClose={() => setPanelOpen(false)}
        onEditBot={(bot) => setEditingBot(bot)}
        onSelectSlot={(slot) => void handleSelectSlot(slot)}
        onClearSlot={(slot) => {
          const t = botThreads.find((th) => th.workspaceSlot === slot);
          if (t) void handleClearSlot(slot, t);
        }}
        onOpenThread={(thread) => void handleOpenHistoryThread(thread.id)}
        onDeleteThread={handleRequestDeleteThread}
        onDuplicateBot={handleDuplicateBot}
        onDeleteAllConversations={handleDeleteAllConversations}
        onRequestDeleteBot={handleRequestDeleteBot}
        onBotUpdated={(updated) => {
          setBots((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
        }}
        onChiefChanged={(chiefBot, previousChiefBotId) => {
          setBots((prev) =>
            prev.map((b) => {
              if (b.id === chiefBot.id) return chiefBot;
              if (previousChiefBotId && b.id === previousChiefBotId) {
                return { ...b, isChiefOfStaff: false };
              }
              return b;
            }),
          );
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
          description="Clearing a workspace slot keeps its chat history. Deleting permanently removes this conversation."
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

      {replaceSlotModal && (
        <SlotReplaceModal
          targetThread={replaceSlotModal.targetThread}
          slotOptions={replaceSlotOptions}
          onCancel={() => {
            setReplaceSlotModal(null);
            pendingJumpRef.current = null;
          }}
          onConfirmReplace={async (slot) => {
            const modal = replaceSlotModal;
            await assignThreadAndActivateSlot(
              modal.botId,
              modal.targetThread,
              slot,
              true,
              modal.pendingJumpMessageId,
            );
            setReplaceSlotModal(null);
          }}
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
            setBots((prev) =>
              prev.some((b) => b.id === created.id)
                ? prev.map((b) => (b.id === created.id ? created : b))
                : [...prev, created],
            );
            setSelectedBotId(created.id);
          }}
          onDataErased={() => {
            try {
              window.localStorage.clear();
            } catch {
              // ignore storage errors
            }
            setBots([]);
            setSelectedBotId(null);
            setThreadsByBot({});
            setMessagesByThread({});
            setToolInvocationsByThread({});
            setApprovalThreadById({});
            setOfflineMode(false);
            setGlobalBackground({ kind: 'none', dim: 0 });
            setPanelOpen(false);
            setSystemBanner('All local data erased.');
          }}
          onOpenOnboarding={() => setOnboardingOpen(true)}
        />
      )}

      {(roomModalOpen || editingRoom) && (
        <CreateRoomModal
          bots={bots}
          theme={theme}
          existingRoom={editingRoom}
          onClose={() => {
            setRoomModalOpen(false);
            setEditingRoom(null);
          }}
          onSaved={(savedRoom) => {
            setRooms((prev) => {
              const exists = prev.some((r) => r.id === savedRoom.id);
              return exists ? prev.map((r) => (r.id === savedRoom.id ? savedRoom : r)) : [savedRoom, ...prev];
            });
            void handleSelectRoom(savedRoom.id);
          }}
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
