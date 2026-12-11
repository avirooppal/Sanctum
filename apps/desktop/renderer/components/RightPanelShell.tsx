import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, Clock, Pencil, X } from 'lucide-react';
import type {
  ActivityEvent,
  Bot,
  BotIntegration,
  BotMemory,
  BotSkill,
  ChatBackground,
  CompanionName,
  CompanionStatus,
  ComputerSession,
  InstalledSkill,
  Integration,
  ModelInfo,
  ProviderId,
  Routine,
  Thread,
  UsageDaily,
  WorkingFolderMode,
} from '@sanctum/contracts';
import type {
  CreateMemoryInput,
  CreateRoutineInput,
  ThemeMode,
  UpdateMemoryInput,
  UpdateRoutineInput,
} from '../types.js';
import { parseBotBackground } from '../utils/chat-background.js';
import { BackgroundSettingsPanel } from './BackgroundSettingsPanel.js';
import { BotAvatar } from './BotAvatar.js';
import { ActivityLogView } from './panel/ActivityLogView.js';
import { BackupModelView } from './panel/BackupModelView.js';
import { ComputerTab } from './panel/ComputerTab.js';
import { InstructionsView } from './panel/InstructionsView.js';
import { MemoryView } from './panel/MemoryView.js';
import { ModelView } from './panel/ModelView.js';
import { OverviewTab, type PanelDrillView } from './panel/OverviewTab.js';
import { PermissionsView, type PermissionsPatch } from './panel/PermissionsView.js';
import { RoutinesView } from './panel/RoutinesView.js';
import { SessionsView } from './panel/SessionsView.js';
import { SettingsTab } from './panel/SettingsTab.js';
import { SkillsView } from './panel/SkillsView.js';
import { ToolsView } from './panel/ToolsView.js';
import { UsageView } from './panel/UsageView.js';
import { WorkingFolderView } from './panel/WorkingFolderView.js';

interface RightPanelShellProps {
  readonly bot: Bot | null;
  readonly bots: ReadonlyArray<Bot>;
  readonly theme: ThemeMode;
  readonly open: boolean;
  readonly offlineMode: boolean;
  readonly threads: ReadonlyArray<Thread>;
  readonly globalBackground: ChatBackground;
  readonly resolvedImageUrls: Readonly<Record<string, string>>;
  readonly onEnsureImageUrl: (filename: string) => void;
  readonly onUpdateBotBackground: (botId: string, bg: ChatBackground | null) => Promise<void>;
  readonly onClose: () => void;
  readonly onEditBot: (bot: Bot) => void;
  readonly onSelectSlot: (slot: number) => void;
  readonly onClearSlot: (slot: number) => void;
  readonly onOpenThread: (thread: Thread) => void;
  readonly onDeleteThread: (thread: Thread) => void;
  readonly onDuplicateBot: (bot: Bot) => Promise<void>;
  readonly onDeleteAllConversations: (bot: Bot) => Promise<void>;
  readonly onRequestDeleteBot: (bot: Bot) => void;
  readonly onBotUpdated: (updated: Bot) => void;
  readonly onChiefChanged: (chiefBot: Bot, previousChiefBotId: string | null) => void;
}

type PanelTab = 'overview' | 'computer' | 'settings';

function drillTitle(drill: Exclude<PanelDrillView, null>): string {
  switch (drill) {
    case 'routines':
      return 'Routines';
    case 'memory':
      return 'What it remembers';
    case 'permissions':
      return 'Permissions';
    case 'usage':
      return 'Usage';
    case 'activity':
      return 'Activity log';
    case 'instructions':
      return 'Instructions';
    case 'skills':
      return 'Skills';
    case 'sessions':
      return 'Sessions';
    case 'tools':
      return 'Tools';
    case 'working-folder':
      return 'Working folder';
    case 'backup-model':
      return 'Backup model';
    case 'model':
      return 'Model';
    case 'background':
      return 'Chat background';
  }
}

function botStatusLabel(status: Bot['status']): string {
  switch (status) {
    case 'idle':
      return 'Ready';
    case 'working':
      return 'Working';
    case 'needs_you':
      return 'Waiting for you';
    case 'failed':
      return 'Needs attention';
    case 'offline':
      return 'Offline';
  }
}

export function RightPanelShell({
  bot,
  bots,
  theme,
  open,
  offlineMode,
  threads,
  globalBackground,
  resolvedImageUrls,
  onEnsureImageUrl,
  onUpdateBotBackground,
  onClose,
  onEditBot,
  onSelectSlot,
  onClearSlot,
  onOpenThread,
  onDeleteThread,
  onDuplicateBot,
  onDeleteAllConversations,
  onRequestDeleteBot,
  onBotUpdated,
  onChiefChanged,
}: RightPanelShellProps) {
  const [tab, setTab] = useState<PanelTab>('overview');
  const [drill, setDrill] = useState<PanelDrillView>(null);

  const [routines, setRoutines] = useState<Routine[]>([]);
  const [memories, setMemories] = useState<BotMemory[]>([]);
  const [skills, setSkills] = useState<BotSkill[]>([]);
  const [installedSkills, setInstalledSkills] = useState<InstalledSkill[]>([]);
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [botIntegrations, setBotIntegrations] = useState<BotIntegration[]>([]);
  const [companions, setCompanions] = useState<CompanionStatus[]>([]);
  const [usage, setUsage] = useState<UsageDaily[]>([]);
  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);

  const [computerAvailable, setComputerAvailable] = useState(false);
  const [computerSession, setComputerSession] = useState<ComputerSession | null>(null);
  const [computerStatus, setComputerStatus] = useState<'running' | 'paused_for_human' | 'stopped'>(
    'stopped',
  );
  const [computerBusy, setComputerBusy] = useState(false);
  const [computerError, setComputerError] = useState<string | null>(null);

  const botId = bot?.id ?? null;
  const activeBotIdRef = useRef<string | null>(botId);
  activeBotIdRef.current = botId;

  // Reset drill-down when switching bots
  useEffect(() => {
    setDrill(null);
    setComputerError(null);
    setBotIntegrations([]);
  }, [botId]);

  const refreshPanelData = useCallback(async (targetBotId: string) => {
    if (!window.sanctum) return;
    try {
      const [
        routinesRes,
        memRes,
        skillsRes,
        installedRes,
        usageRes,
        activityRes,
        compRes,
        modelsRes,
      ] = await Promise.all([
        window.sanctum.listRoutines(targetBotId),
        window.sanctum.listMemories(targetBotId),
        window.sanctum.listSkills(targetBotId),
        window.sanctum.listInstalledSkills(),
        window.sanctum.listUsage(targetBotId),
        window.sanctum.listActivity(targetBotId, 100),
        window.sanctum.getComputerStatus(targetBotId),
        window.sanctum.listModels(),
      ]);

      if (activeBotIdRef.current !== targetBotId) {
        return;
      }

      if (routinesRes.ok && Array.isArray(routinesRes.data.routines)) {
        setRoutines(routinesRes.data.routines);
      }
      if (memRes.ok && Array.isArray(memRes.data.memories)) {
        setMemories(memRes.data.memories);
      }
      if (skillsRes.ok && Array.isArray(skillsRes.data.skills)) {
        setSkills(skillsRes.data.skills);
      }
      if (installedRes.ok && Array.isArray(installedRes.data.skills)) {
        setInstalledSkills(installedRes.data.skills);
      }
      if (usageRes.ok && Array.isArray(usageRes.data.usage)) {
        setUsage(usageRes.data.usage);
      }
      if (activityRes.ok && Array.isArray(activityRes.data.events)) {
        setActivity(activityRes.data.events);
      }
      if (compRes.ok) {
        setComputerAvailable(Boolean(compRes.data.available));
        setComputerSession(compRes.data.session ?? null);
        setComputerStatus(compRes.data.status ?? 'stopped');
      }
      if (modelsRes.ok && Array.isArray(modelsRes.data.models)) {
        setModels(modelsRes.data.models);
      }
    } catch {
      // keep existing state on transient error
    }
  }, []);

  useEffect(() => {
    if (!open || !botId) return;
    void refreshPanelData(botId);
  }, [open, botId, refreshPanelData]);

  // Refresh dynamic views when drilling into tools, skills, activity, usage, or computer
  useEffect(() => {
    if (!open || !botId || !window.sanctum) return;
    let cancelled = false;
    if (drill === 'tools') {
      void Promise.all([
        window.sanctum.listIntegrations(botId),
        window.sanctum.listCompanions(),
        window.sanctum.listSkills(botId),
      ]).then(([intRes, compRes, skillsRes]) => {
        if (cancelled || activeBotIdRef.current !== botId) return;
        if (intRes.ok) {
          if (Array.isArray(intRes.data.integrations)) setIntegrations(intRes.data.integrations);
          if (Array.isArray(intRes.data.botIntegrations)) {
            setBotIntegrations(intRes.data.botIntegrations);
          }
        }
        if (compRes.ok && Array.isArray(compRes.data.companions)) {
          setCompanions(compRes.data.companions);
        }
        if (skillsRes.ok && Array.isArray(skillsRes.data.skills)) {
          setSkills(skillsRes.data.skills);
        }
      });
    } else if (drill === 'skills') {
      void Promise.all([
        window.sanctum.listSkills(botId),
        window.sanctum.listInstalledSkills(),
      ]).then(([skillsRes, installedRes]) => {
        if (cancelled || activeBotIdRef.current !== botId) return;
        if (skillsRes.ok && Array.isArray(skillsRes.data.skills)) setSkills(skillsRes.data.skills);
        if (installedRes.ok && Array.isArray(installedRes.data.skills)) {
          setInstalledSkills(installedRes.data.skills);
        }
      });
    } else if (drill === 'activity') {
      void window.sanctum.listActivity(botId, 100).then((res) => {
        if (cancelled || activeBotIdRef.current !== botId) return;
        if (res.ok && Array.isArray(res.data.events)) setActivity(res.data.events);
      });
    } else if (drill === 'usage') {
      void window.sanctum.listUsage(botId).then((res) => {
        if (cancelled || activeBotIdRef.current !== botId) return;
        if (res.ok && Array.isArray(res.data.usage)) setUsage(res.data.usage);
      });
    } else if (tab === 'computer' && drill === null) {
      void window.sanctum.getComputerStatus(botId).then((res) => {
        if (cancelled || activeBotIdRef.current !== botId) return;
        if (res.ok) {
          setComputerAvailable(Boolean(res.data.available));
          setComputerSession(res.data.session ?? null);
          setComputerStatus(res.data.status ?? 'stopped');
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [open, botId, drill, tab]);

  if (!open || !bot) {
    return <aside className="bot-panel" aria-hidden="true" />;
  }

  const memorySkill = skills.find((s) => s.skillId === 'memory');
  const memoryEnabled = memorySkill ? memorySkill.enabled : true;

  const handleToggleMemoryEnabled = async (enabled: boolean) => {
    const res = await window.sanctum.setSkill(bot.id, 'memory', enabled);
    if (res.ok && res.data.skill) {
      const updated = res.data.skill;
      setSkills((prev) => {
        const exists = prev.some((s) => s.skillId === updated.skillId);
        return exists
          ? prev.map((s) => (s.skillId === updated.skillId ? updated : s))
          : [...prev, updated];
      });
    }
  };

  const handleCreateRoutine = async (input: CreateRoutineInput) => {
    const res = await window.sanctum.createRoutine(input);
    if (!res.ok || !res.data.routine) {
      throw new Error(res.data.message || 'Could not create routine.');
    }
    setRoutines((prev) => [...prev, res.data.routine!]);
  };

  const handleUpdateRoutine = async (routineId: string, patch: UpdateRoutineInput) => {
    const res = await window.sanctum.updateRoutine(routineId, patch);
    if (!res.ok || !res.data.routine) {
      throw new Error(res.data.message || 'Could not update routine.');
    }
    const updated = res.data.routine;
    setRoutines((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  };

  const handleDeleteRoutine = async (routineId: string) => {
    const res = await window.sanctum.deleteRoutine(routineId);
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not delete routine.');
    }
    setRoutines((prev) => prev.filter((r) => r.id !== routineId));
  };

  const handleCreateMemory = async (input: CreateMemoryInput) => {
    const res = await window.sanctum.createMemory(bot.id, input);
    if (!res.ok || !res.data.memory) {
      throw new Error(res.data.message || 'Could not save note.');
    }
    setMemories((prev) => [res.data.memory!, ...prev]);
  };

  const handleUpdateMemory = async (memId: string, patch: UpdateMemoryInput) => {
    const res = await window.sanctum.updateMemory(bot.id, memId, patch);
    if (!res.ok || !res.data.memory) {
      throw new Error(res.data.message || 'Could not update note.');
    }
    const updated = res.data.memory;
    setMemories((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
  };

  const handleDeleteMemory = async (memId: string) => {
    const res = await window.sanctum.deleteMemory(bot.id, memId);
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not delete note.');
    }
    setMemories((prev) => prev.filter((m) => m.id !== memId));
  };

  const handleUpdatePermissions = async (patch: PermissionsPatch) => {
    const res = await window.sanctum.updateBotPermissions(bot.id, patch);
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not update permissions.');
    }
    onBotUpdated(res.data.bot);
  };

  const handleSetChiefOfStaff = async (targetBotId: string) => {
    const res = await window.sanctum.setChiefOfStaff(targetBotId);
    if (!res.ok || !res.data.chiefBot) {
      throw new Error(res.data.message || 'Could not set Chief of staff.');
    }
    onChiefChanged(res.data.chiefBot, res.data.previousChiefBotId ?? null);
  };

  const handleRemoveChiefOfStaff = async (targetBotId: string) => {
    const res = await window.sanctum.removeChiefOfStaff(targetBotId);
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not remove Chief of staff.');
    }
    onBotUpdated(res.data.bot);
  };

  const handleSaveInstructions = async (instructions: string) => {
    const res = await window.sanctum.updateBot(bot.id, { instructions });
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not save instructions.');
    }
    onBotUpdated(res.data.bot);
  };

  const handleToggleSkill = async (skillId: string, enabled: boolean) => {
    const res = await window.sanctum.setSkill(bot.id, skillId, enabled);
    if (!res.ok || !res.data.skill) {
      throw new Error(res.data.message || 'Could not update skill.');
    }
    const updated = res.data.skill;
    setSkills((prev) => {
      const exists = prev.some((s) => s.skillId === updated.skillId);
      return exists
        ? prev.map((s) => (s.skillId === updated.skillId ? updated : s))
        : [...prev, updated];
    });
  };

  const handleToggleIntegration = async (integrationId: string, enabled: boolean) => {
    const res = await window.sanctum.setBotIntegration(bot.id, integrationId, { enabled });
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not update tool access.');
    }
    const intRes = await window.sanctum.listIntegrations(bot.id);
    if (activeBotIdRef.current !== bot.id) return;
    if (intRes.ok) {
      if (Array.isArray(intRes.data.integrations)) setIntegrations(intRes.data.integrations);
      if (Array.isArray(intRes.data.botIntegrations)) {
        setBotIntegrations(intRes.data.botIntegrations);
      }
    }
  };

  const handleStartCompanion = async (name: CompanionName) => {
    const targetBotId = bot.id;
    const res = await window.sanctum.startCompanion(name);
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not start local service.');
    }
    if (res.data.companion) {
      const updated = res.data.companion;
      setCompanions((prev) => {
        const exists = prev.some((c) => c.name === updated.name);
        return exists
          ? prev.map((c) => (c.name === updated.name ? updated : c))
          : [...prev, updated];
      });
    }
    const compRes = await window.sanctum.listCompanions();
    if (activeBotIdRef.current !== targetBotId) return;
    if (compRes.ok && Array.isArray(compRes.data.companions)) {
      setCompanions(compRes.data.companions);
    }
  };

  const handleSaveWorkingFolder = async (
    mode: WorkingFolderMode,
    folderPath?: string | null,
  ) => {
    const res = await window.sanctum.setWorkingFolder(bot.id, mode, folderPath);
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not update working folder.');
    }
    onBotUpdated(res.data.bot);
  };

  const handleSaveBackupModel = async (backupModelId: string | null) => {
    const res = await window.sanctum.updateBot(bot.id, { backupModelId });
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not update backup model.');
    }
    onBotUpdated(res.data.bot);
  };

  const handleInstalledSkillsChanged = async () => {
    const [skillsRes, installedRes] = await Promise.all([
      window.sanctum.listSkills(bot.id),
      window.sanctum.listInstalledSkills(),
    ]);
    if (activeBotIdRef.current !== bot.id) return;
    if (skillsRes.ok && Array.isArray(skillsRes.data.skills)) setSkills(skillsRes.data.skills);
    if (installedRes.ok && Array.isArray(installedRes.data.skills)) {
      setInstalledSkills(installedRes.data.skills);
    }
  };

  const handleSwitchModel = async (providerId: ProviderId, modelId: string) => {
    const res = await window.sanctum.updateBot(bot.id, { providerId, modelId });
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not switch model.');
    }
    onBotUpdated(res.data.bot);
  };

  const handleStartComputer = async () => {
    setComputerBusy(true);
    setComputerError(null);
    try {
      const res = await window.sanctum.startComputer(bot.id);
      if (!res.ok || !res.data.session) {
        setComputerError(res.data.message || 'Could not start computer.');
        return;
      }
      setComputerSession(res.data.session);
      setComputerStatus(res.data.session.status);
    } finally {
      setComputerBusy(false);
    }
  };

  const handleTakeoverComputer = async () => {
    setComputerBusy(true);
    setComputerError(null);
    try {
      const res = await window.sanctum.takeoverComputer(bot.id);
      if (!res.ok) {
        setComputerError(res.data.message || 'Could not take control.');
        return;
      }
      setComputerStatus('paused_for_human');
      setComputerSession((prev) => (prev ? { ...prev, status: 'paused_for_human' } : prev));
    } finally {
      setComputerBusy(false);
    }
  };

  const handleHandbackComputer = async () => {
    setComputerBusy(true);
    setComputerError(null);
    try {
      const res = await window.sanctum.handbackComputer(bot.id);
      if (!res.ok) {
        setComputerError(res.data.message || 'Could not hand control back.');
        return;
      }
      setComputerStatus('running');
      setComputerSession((prev) => (prev ? { ...prev, status: 'running' } : prev));
    } finally {
      setComputerBusy(false);
    }
  };

  const handleStopComputer = async () => {
    setComputerBusy(true);
    setComputerError(null);
    try {
      const res = await window.sanctum.stopComputer(bot.id);
      if (!res.ok) {
        setComputerError(res.data.message || 'Could not stop computer.');
        return;
      }
      setComputerStatus('stopped');
      setComputerSession(null);
    } finally {
      setComputerBusy(false);
    }
  };

  return (
    <aside className="bot-panel" aria-label={`${bot.name} details`} data-testid="right-panel">
      {drill ? (
        <div className="panel-top panel-top-drill">
          <button
            type="button"
            className="icon-circle"
            aria-label="Back"
            data-testid="panel-back-btn"
            onClick={() => setDrill(null)}
          >
            <ChevronLeft size={16} strokeWidth={1.7} />
          </button>
          <div className="panel-drill-title" data-testid="panel-drill-title">
            {drillTitle(drill)}
          </div>
          <button
            type="button"
            className="icon-circle"
            aria-label="Close bot panel"
            data-testid="panel-close-btn"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>
      ) : (
        <div className="panel-top">
          <button
            type="button"
            className="icon-circle"
            aria-label="Activity log"
            title="Activity log"
            data-testid="panel-activity-shortcut"
            onClick={() => setDrill('activity')}
          >
            <Clock size={15} strokeWidth={1.6} />
          </button>
          <button
            type="button"
            className="icon-circle"
            aria-label="Close bot panel"
            data-testid="panel-close-btn"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>
      )}

      <div className="panel-body">
        {drill === null && (
          <>
            <div className="panel-hero">
              <BotAvatar bot={bot} theme={theme} size={48} />
              <div className="panel-bot-name-row">
                <div className="panel-bot-name">{bot.name}</div>
                <button
                  type="button"
                  className="icon-mini"
                  data-testid="panel-edit-bot-btn"
                  aria-label={`Edit ${bot.name}`}
                  title={`Edit ${bot.name}`}
                  onClick={() => onEditBot(bot)}
                >
                  <Pencil size={13} strokeWidth={1.7} />
                </button>
              </div>
              {bot.job && <div className="panel-bot-job">{bot.job}</div>}
              <span className="panel-status-pill" data-testid="panel-bot-status">
                {botStatusLabel(bot.status)}
              </span>
            </div>

            <div className="panel-tabs" role="tablist" aria-label="Bot sections">
              {(['overview', 'computer', 'settings'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  aria-selected={tab === t}
                  data-testid={`panel-tab-${t}`}
                  className={`panel-tab ${tab === t ? 'active' : ''}`}
                  onClick={() => setTab(t)}
                >
                  {t === 'overview' ? 'Overview' : t === 'computer' ? 'Computer' : 'Settings'}
                </button>
              ))}
            </div>

            {tab === 'overview' && (
              <OverviewTab
                bot={bot}
                routines={routines}
                memories={memories}
                usage={usage}
                activity={activity}
                onDrill={setDrill}
                onToggleRoutine={(routine, enabled) => {
                  void handleUpdateRoutine(routine.id, { enabled });
                }}
              />
            )}

            {tab === 'computer' && (
              <ComputerTab
                bot={bot}
                available={computerAvailable}
                session={computerSession}
                status={computerStatus}
                busy={computerBusy}
                error={computerError}
                onStart={() => void handleStartComputer()}
                onTakeover={() => void handleTakeoverComputer()}
                onHandback={() => void handleHandbackComputer()}
                onStop={() => void handleStopComputer()}
              />
            )}

            {tab === 'settings' && (
              <SettingsTab
                bot={bot}
                memories={memories}
                skills={skills}
                threads={threads}
                onDrill={setDrill}
                onEditBot={onEditBot}
                onRemoveChiefOfStaff={(target) => handleRemoveChiefOfStaff(target.id)}
                onDuplicateBot={onDuplicateBot}
                onDeleteAllConversations={onDeleteAllConversations}
                onRequestDeleteBot={onRequestDeleteBot}
              />
            )}
          </>
        )}

        {drill === 'sessions' && (
          <SessionsView
            botName={bot.name}
            activeSlot={bot.activeWorkspaceSlot ?? 1}
            threads={threads}
            onSelectSlot={onSelectSlot}
            onClearSlot={onClearSlot}
            onOpenThread={onOpenThread}
            onDeleteThread={onDeleteThread}
          />
        )}

        {drill === 'tools' && (
          <ToolsView
            botName={bot.name}
            integrations={integrations}
            botIntegrations={botIntegrations}
            companions={companions}
            skills={skills}
            onToggleSkill={handleToggleSkill}
            onToggleIntegration={handleToggleIntegration}
            onStartCompanion={handleStartCompanion}
          />
        )}

        {drill === 'working-folder' && (
          <WorkingFolderView
            bot={bot}
            onSaveWorkingFolder={handleSaveWorkingFolder}
          />
        )}

        {drill === 'backup-model' && (
          <BackupModelView
            bot={bot}
            models={models}
            onSaveBackupModel={handleSaveBackupModel}
          />
        )}

        {drill === 'background' && (
          <BackgroundSettingsPanel
            mode="bot"
            theme={theme}
            value={parseBotBackground(bot.backgroundJson)}
            globalBackground={globalBackground}
            resolvedImageUrls={resolvedImageUrls}
            onEnsureImageUrl={onEnsureImageUrl}
            onChange={(next) => onUpdateBotBackground(bot.id, next)}
          />
        )}

        {drill === 'routines' && (
          <RoutinesView
            botId={bot.id}
            routines={routines}
            onCreate={handleCreateRoutine}
            onUpdate={handleUpdateRoutine}
            onDelete={handleDeleteRoutine}
          />
        )}

        {drill === 'memory' && (
          <MemoryView
            memories={memories}
            memoryEnabled={memoryEnabled}
            onToggleMemoryEnabled={handleToggleMemoryEnabled}
            onCreate={handleCreateMemory}
            onUpdate={handleUpdateMemory}
            onDelete={handleDeleteMemory}
          />
        )}

        {drill === 'permissions' && (
          <PermissionsView
            bot={bot}
            bots={bots}
            onUpdatePermissions={handleUpdatePermissions}
            onSetChiefOfStaff={handleSetChiefOfStaff}
            onRemoveChiefOfStaff={handleRemoveChiefOfStaff}
          />
        )}

        {drill === 'instructions' && (
          <InstructionsView bot={bot} onSave={handleSaveInstructions} />
        )}

        {drill === 'skills' && (
          <SkillsView
            botId={bot.id}
            offlineMode={offlineMode}
            skills={skills}
            installedSkills={installedSkills}
            onToggleSkill={handleToggleSkill}
            onInstalledSkillsChanged={handleInstalledSkillsChanged}
          />
        )}

        {drill === 'model' && (
          <ModelView bot={bot} models={models} onSwitchModel={handleSwitchModel} />
        )}

        {drill === 'usage' && <UsageView usage={usage} />}

        {drill === 'activity' && <ActivityLogView events={activity} />}
      </div>
    </aside>
  );
}
