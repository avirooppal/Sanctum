import type { ComponentType } from 'react';
import {
  BookOpen,
  Brain,
  Clock,
  FilePenLine,
  FileText,
  Globe,
  Monitor,
  Play,
  Plug,
  Search,
  Terminal,
  Trash2,
} from 'lucide-react';
import type {
  CompanionName,
  SuperpowerId,
  SuperpowerMode,
  SuperpowerStatus,
} from '@sanctum/contracts';

interface SuperpowerMeta {
  readonly id: SuperpowerId;
  readonly title: string;
  readonly description: string;
  readonly icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
  readonly defaultMaxMode: 'ask' | 'allow';
}

export const SUPERPOWER_CATALOG: ReadonlyArray<SuperpowerMeta> = [
  {
    id: 'read_files',
    title: 'Read files',
    description: 'Read text and search inside folders you pick.',
    icon: FileText,
    defaultMaxMode: 'allow',
  },
  {
    id: 'write_files',
    title: 'Create and edit files',
    description: 'Create or edit files in your picked folders with diffs and undo.',
    icon: FilePenLine,
    defaultMaxMode: 'allow',
  },
  {
    id: 'delete_files',
    title: 'Delete files',
    description: 'Moves files to the Recycle Bin. Always asks first.',
    icon: Trash2,
    defaultMaxMode: 'ask',
  },
  {
    id: 'run_commands',
    title: 'Run commands and code',
    description: "Run commands only inside this bot's isolated sandbox.",
    icon: Terminal,
    defaultMaxMode: 'allow',
  },
  {
    id: 'web_search',
    title: 'Web search',
    description: 'Search via local SearXNG. Queries still go to outside search engines.',
    icon: Search,
    defaultMaxMode: 'allow',
  },
  {
    id: 'web_read',
    title: 'Read and crawl websites',
    description: 'Read public pages locally via Firecrawl Local (no cloud calls).',
    icon: Globe,
    defaultMaxMode: 'allow',
  },
  {
    id: 'browser_control',
    title: 'Browser control',
    description: "Use the bot's sandbox browser with live take over.",
    icon: Monitor,
    defaultMaxMode: 'allow',
  },
  {
    id: 'documents',
    title: 'Documents',
    description: 'Search your own local PDFs and notes privately.',
    icon: BookOpen,
    defaultMaxMode: 'allow',
  },
  {
    id: 'memory',
    title: 'Memory',
    description: 'Save and recall notes about your preferences and context.',
    icon: Brain,
    defaultMaxMode: 'allow',
  },
  {
    id: 'routines',
    title: 'Routines',
    description: 'Create and manage scheduled or triggered tasks.',
    icon: Clock,
    defaultMaxMode: 'allow',
  },
  {
    id: 'apps_mcp',
    title: 'Apps and MCP servers',
    description: 'Use apps you connect for this bot. Sending always asks first.',
    icon: Plug,
    defaultMaxMode: 'allow',
  },
];

const MODE_OPTIONS: ReadonlyArray<{ readonly value: SuperpowerMode; readonly label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'ask', label: 'Ask' },
  { value: 'allow', label: 'Allow' },
];

const SUPERPOWER_COMPANION: Partial<Record<SuperpowerId, CompanionName>> = {
  web_search: 'searxng',
  web_read: 'firecrawl',
  run_commands: 'bot_image',
  browser_control: 'bot_image',
};

export function createDefaultSuperpowers(): SuperpowerStatus[] {
  return SUPERPOWER_CATALOG.map((item) => ({
    powerId: item.id,
    mode: 'off',
    maxMode: item.defaultMaxMode,
    available: true,
  }));
}

export function countEnabledSuperpowers(superpowers: ReadonlyArray<SuperpowerStatus>): number {
  return superpowers.filter((s) => s.mode !== 'off').length;
}

export function formatSuperpowersSummary(superpowers: ReadonlyArray<SuperpowerStatus>): string {
  const count = countEnabledSuperpowers(superpowers);
  return count === 0 ? 'All off' : `${count} enabled`;
}

interface SuperpowersListProps {
  readonly superpowers: ReadonlyArray<SuperpowerStatus>;
  readonly busyPowerId?: SuperpowerId | null;
  readonly startingCompanion?: CompanionName | null;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly onChangeMode: (powerId: SuperpowerId, mode: SuperpowerMode) => void;
  readonly onStartCompanion?: (name: CompanionName) => void;
}

export function SuperpowersList({
  superpowers,
  busyPowerId = null,
  startingCompanion = null,
  disabled = false,
  testId = 'superpowers-list',
  onChangeMode,
  onStartCompanion,
}: SuperpowersListProps) {
  const statusById = new Map<SuperpowerId, SuperpowerStatus>();
  for (const s of superpowers) {
    statusById.set(s.powerId, s);
  }

  return (
    <div className="panel-card" data-testid={testId}>
      {SUPERPOWER_CATALOG.map((meta) => {
        const Icon = meta.icon;
        const status = statusById.get(meta.id);
        const mode: SuperpowerMode = status?.mode ?? 'off';
        const maxMode: 'ask' | 'allow' = status?.maxMode ?? meta.defaultMaxMode;
        const available = status ? status.available : true;
        const unavailableReason = status?.unavailableReason;
        const isRowBusy = disabled || busyPowerId === meta.id;

        return (
          <div
            key={meta.id}
            className="panel-row superpower-row"
            data-testid={`superpower-row-${meta.id}`}
          >
            <div className="superpower-row-head">
              <Icon size={16} strokeWidth={1.6} className="superpower-icon" />
              <div className="panel-row-main">
                <div className="superpower-title-line">
                  <span className="row-title">{meta.title}</span>
                  {!available && (
                    <span
                      className="status-pill neutral"
                      data-testid={`superpower-unavailable-${meta.id}`}
                    >
                      Unavailable
                    </span>
                  )}
                </div>
                <div className="row-sub">{meta.description}</div>
                {!available && (unavailableReason || (SUPERPOWER_COMPANION[meta.id] && onStartCompanion)) && (
                  <div className="superpower-unavailable-row">
                    {unavailableReason && (
                      <div
                        className="superpower-unavailable-reason"
                        data-testid={`superpower-unavailable-reason-${meta.id}`}
                      >
                        {unavailableReason}
                      </div>
                    )}
                    {SUPERPOWER_COMPANION[meta.id] && onStartCompanion && (
                      <button
                        type="button"
                        className="btn btn-neutral btn-xs superpower-start-btn"
                        data-testid={`superpower-start-${meta.id}`}
                        disabled={startingCompanion !== null}
                        onClick={() => onStartCompanion(SUPERPOWER_COMPANION[meta.id]!)}
                      >
                        <Play size={11} strokeWidth={1.8} aria-hidden="true" />
                        <span>
                          {startingCompanion === SUPERPOWER_COMPANION[meta.id]
                            ? 'Starting...'
                            : 'Start'}
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div
              className="superpower-segment"
              role="radiogroup"
              aria-label={`${meta.title} permission`}
            >
              {MODE_OPTIONS.map((opt) => {
                const selected = mode === opt.value;
                const cappedAtAsk = maxMode === 'ask' && opt.value === 'allow';
                const blockedByUnavailable = !available && opt.value !== 'off';
                const optDisabled = isRowBusy || cappedAtAsk || blockedByUnavailable;
                const disabledTitle = cappedAtAsk
                  ? meta.id === 'delete_files'
                    ? 'Delete files always asks first'
                    : 'Always asks first'
                  : blockedByUnavailable
                    ? unavailableReason || 'This service is currently unavailable'
                    : undefined;

                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-disabled={optDisabled ? 'true' : undefined}
                    disabled={optDisabled}
                    title={disabledTitle}
                    data-testid={`superpower-${meta.id}-${opt.value}`}
                    className={`superpower-segment-btn ${selected ? 'active' : ''}`}
                    onClick={() => {
                      if (!optDisabled && mode !== opt.value) {
                        onChangeMode(meta.id, opt.value);
                      }
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
