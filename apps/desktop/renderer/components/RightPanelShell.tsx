import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, Clock, Pencil, X } from 'lucide-react';
import type {
  ActivityEvent,
  AutonomyLevel,
  Bot,
  BotFolderGrant,
  BotMemory,
  BotSkill,
  ChatBackground,
  CompanionName,
  CompanionStatus,
  ComputerSession,
  ModelInfo,
  ProviderId,
  Routine,
  SuperpowerId,
  SuperpowerMode,
  SuperpowerStatus,
  UsageDaily,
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
import { ComputerTab } from './panel/ComputerTab.js';
import { InstructionsView } from './panel/InstructionsView.js';
import { MemoryView } from './panel/MemoryView.js';
import { ModelView } from './panel/ModelView.js';
import { OverviewTab, type PanelDrillView } from './panel/OverviewTab.js';
import { PermissionsView } from './panel/PermissionsView.js';
import { RoutinesView } from './panel/RoutinesView.js';
import { SettingsTab } from './panel/SettingsTab.js';
import { SkillsView } from './panel/SkillsView.js';
import { SuperpowersView } from './panel/SuperpowersView.js';
import { UsageView } from './panel/UsageView.js';

interface RightPanelShellProps {
  readonly bot: Bot | null;
  readonly theme: ThemeMode;
  readonly open: boolean;
  readonly globalBackground: ChatBackground;
  readonly resolvedImageUrls: Readonly<Record<string, string>>;
  readonly onEnsureImageUrl: (filename: string) => void;
  readonly onUpdateBotBackground: (botId: string, bg: ChatBackground | null) => Promise<void>;
  readonly onClose: () => void;
  readonly onEditBot: (bot: Bot) => void;
  readonly onRequestDeleteBot: (bot: Bot) => void;
  readonly onBotUpdated: (updated: Bot) => void;
}

type PanelTab = 'overview' | 'computer' | 'settings';

function drillTitle(drill: Exclude<PanelDrillView, null>): string {
  switch (drill) {
    case 'superpowers':
      return 'Superpowers';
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
  theme,
  open,
  globalBackground,
  resolvedImageUrls,
  onEnsureImageUrl,
  onUpdateBotBackground,
  onClose,
  onEditBot,
  onRequestDeleteBot,
  onBotUpdated,
}: RightPanelShellProps) {
  const [tab, setTab] = useState<PanelTab>('overview');
  const [drill, setDrill] = useState<PanelDrillView>(null);

  const [routines, setRoutines] = useState<Routine[]>([]);
  const [memories, setMemories] = useState<BotMemory[]>([]);
  const [skills, setSkills] = useState<BotSkill[]>([]);
  const [superpowers, setSuperpowers] = useState<SuperpowerStatus[]>([]);
  const [folders, setFolders] = useState<BotFolderGrant[]>([]);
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

  // Reset drill-down and bot-scoped superpower/folder state when switching bots
  useEffect(() => {
    setDrill(null);
    setComputerError(null);
    setSuperpowers([]);
    setFolders([]);
  }, [botId]);

  const refreshPanelData = useCallback(async (targetBotId: string) => {
    if (!window.sanctum) return;
    try {
      const [
        routinesRes,
        memRes,
        skillsRes,
        superpowersRes,
        usageRes,
        activityRes,
        compRes,
        modelsRes,
      ] = await Promise.all([
        window.sanctum.listRoutines(targetBotId),
        window.sanctum.listMemories(targetBotId),
        window.sanctum.listSkills(targetBotId),
        window.sanctum.listSuperpowers(targetBotId),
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
      if (superpowersRes.ok) {
        if (Array.isArray(superpowersRes.data.superpowers)) {
          setSuperpowers(superpowersRes.data.superpowers);
        }
        if (Array.isArray(superpowersRes.data.folders)) {
          setFolders(superpowersRes.data.folders);
        }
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

  // Refresh dynamic views when drilling into activity, usage, or computer
  useEffect(() => {
    if (!open || !botId || !window.sanctum) return;
    let cancelled = false;
    if (drill === 'superpowers') {
      void Promise.all([
        window.sanctum.listSuperpowers(botId),
        window.sanctum.listCompanions(),
      ]).then(([spRes, compRes]) => {
        if (cancelled || activeBotIdRef.current !== botId) return;
        if (spRes.ok) {
          if (Array.isArray(spRes.data.superpowers)) setSuperpowers(spRes.data.superpowers);
          if (Array.isArray(spRes.data.folders)) setFolders(spRes.data.folders);
        }
        if (compRes.ok && Array.isArray(compRes.data.companions)) {
          setCompanions(compRes.data.companions);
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

  const handleUpdatePermissions = async (patch: {
    autonomyLevel?: AutonomyLevel;
    allowSendAsUser?: boolean;
  }) => {
    const res = await window.sanctum.updateBot(bot.id, patch);
    if (!res.ok || !res.data.bot) {
      throw new Error(res.data.message || 'Could not update permissions.');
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

  const handleSetSuperpower = async (powerId: SuperpowerId, mode: SuperpowerMode) => {
    const res = await window.sanctum.setSuperpower(bot.id, powerId, mode);
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not update superpower.');
    }
    if (Array.isArray(res.data.superpowers)) {
      setSuperpowers(res.data.superpowers);
    } else {
      setSuperpowers((prev) =>
        prev.map((s) => (s.powerId === powerId ? { ...s, mode } : s)),
      );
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
    const [compRes, spRes] = await Promise.all([
      window.sanctum.listCompanions(),
      window.sanctum.listSuperpowers(targetBotId),
    ]);
    if (activeBotIdRef.current !== targetBotId) return;
    if (compRes.ok && Array.isArray(compRes.data.companions)) {
      setCompanions(compRes.data.companions);
    }
    if (spRes.ok) {
      if (Array.isArray(spRes.data.superpowers)) setSuperpowers(spRes.data.superpowers);
      if (Array.isArray(spRes.data.folders)) setFolders(spRes.data.folders);
    }
  };

  const handleAddFolder = async (folderPath: string) => {
    const res = await window.sanctum.addBotFolder(bot.id, folderPath);
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not add folder.');
    }
    if (Array.isArray(res.data.folders)) {
      setFolders(res.data.folders);
    } else if (res.data.folder) {
      setFolders((prev) => [...prev, res.data.folder!]);
    }
  };

  const handleRemoveFolder = async (folderId: string) => {
    const res = await window.sanctum.removeBotFolder(bot.id, folderId);
    if (!res.ok) {
      throw new Error(res.data.message || 'Could not remove folder.');
    }
    if (Array.isArray(res.data.folders)) {
      setFolders(res.data.folders);
    } else {
      setFolders((prev) => prev.filter((f) => f.id !== folderId));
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
                superpowers={superpowers}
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
                skills={skills}
                superpowers={superpowers}
                onDrill={setDrill}
                onRequestDeleteBot={onRequestDeleteBot}
              />
            )}
          </>
        )}

        {drill === 'superpowers' && (
          <SuperpowersView
            superpowers={superpowers}
            folders={folders}
            companions={companions}
            onSetSuperpower={handleSetSuperpower}
            onAddFolder={handleAddFolder}
            onRemoveFolder={handleRemoveFolder}
            onStartCompanion={handleStartCompanion}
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
          <PermissionsView bot={bot} onUpdatePermissions={handleUpdatePermissions} />
        )}

        {drill === 'instructions' && (
          <InstructionsView bot={bot} onSave={handleSaveInstructions} />
        )}

        {drill === 'skills' && (
          <SkillsView skills={skills} onToggleSkill={handleToggleSkill} />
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
