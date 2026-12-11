import {
  SECURE_WIPE_NOTICE,
  type UninstallGroup,
  type UninstallGroupId,
  type UninstallInventory,
  type UninstallItem,
  type UninstallKeptItem,
  type UninstallMode,
  type UninstallPreview,
} from '@sanctum/contracts';
import { itemIdentity } from './inventory.js';

const GROUP_ORDER: UninstallGroupId[] = [
  'app',
  'data',
  'containers',
  'models',
  'components',
  'caches',
  'system',
];

const GROUP_COPY: Record<UninstallGroupId, { label: string; description: string }> = {
  app: {
    label: 'Sanctum app',
    description: 'The app itself, its shortcuts, and its Windows entry.',
  },
  data: {
    label: 'Your bots, chats, memory & vault',
    description: 'Bot files, conversations, notes, saved logins, and bot workspace volumes.',
  },
  containers: {
    label: 'Bot sandbox containers & images',
    description: 'The containers and images Sanctum created to run bots.',
  },
  models: {
    label: 'Models Sanctum downloaded',
    description: 'Only models Sanctum fetched itself. Models you installed stay.',
  },
  components: {
    label: 'Components Sanctum installed',
    description: 'Companion images and browser files Sanctum added.',
  },
  caches: {
    label: 'Caches, logs & crash reports',
    description: 'Temporary files, caches, crash dumps, and installer leftovers.',
  },
  system: {
    label: 'System entries',
    description: 'Start with Windows, link handlers, notifications, and firewall rules.',
  },
};

/** Artifact IDs that belong to the caches row rather than the data row. */
const CACHE_ARTIFACTS = new Set(['A6', 'A7', 'B5', 'B6', 'B7', 'B8']);

/** Display order of checklist groups (also used by the cleanup tool report). */
export const UNINSTALL_GROUP_ORDER: readonly UninstallGroupId[] = GROUP_ORDER;

/** Human-readable group label, e.g. "Your bots, chats, memory & vault". */
export function groupLabel(id: UninstallGroupId): string {
  return GROUP_COPY[id].label;
}

export function groupForItem(item: UninstallItem): UninstallGroupId | null {
  if (item.owner !== 'sanctum' || !item.removable) return null;
  const artifact = item.artifactId;
  if (CACHE_ARTIFACTS.has(artifact)) return 'caches';
  if (artifact.startsWith('A')) return 'app';
  if (artifact.startsWith('B')) return 'data';
  if (artifact.startsWith('C')) return 'system';
  if (artifact.startsWith('D')) {
    if (['D7', 'D8', 'D9', 'D10', 'D11'].includes(artifact)) return 'containers';
    return 'system';
  }
  if (artifact.startsWith('E')) {
    return artifact === 'E1' || artifact === 'E2' ? 'models' : 'components';
  }
  if (artifact.startsWith('F')) return 'system';

  switch (item.kind) {
    case 'install_dir':
    case 'shortcut':
      return 'app';
    case 'container':
    case 'image':
    case 'volume':
    case 'network':
      return 'containers';
    case 'model':
      return 'models';
    case 'component':
      return 'components';
    case 'cache':
    case 'log':
    case 'crash_dump':
    case 'temp':
      return 'caches';
    case 'directory':
    case 'file':
      return 'data';
    default:
      return 'system';
  }
}

function keptReason(item: UninstallItem): string {
  if (item.reason) return item.reason;
  switch (item.owner) {
    case 'user':
      return 'Yours — never deleted';
    case 'preexisting':
      return 'Installed on this PC before Sanctum — kept';
    case 'windows':
      return 'Managed by Windows — not changed';
    default:
      return 'Not removed';
  }
}

function isKept(item: UninstallItem): boolean {
  return item.present && (item.owner !== 'sanctum' || !item.removable);
}

function groupChecked(
  group: UninstallGroupId,
  mode: UninstallMode,
): { checked: boolean; disabledReason: string | null } {
  if (mode === 'delete_all') return { checked: true, disabledReason: null };
  if (mode === 'keep_data') {
    if (group === 'data') {
      return { checked: false, disabledReason: 'Kept because you chose to keep your data.' };
    }
    return { checked: true, disabledReason: null };
  }
  // data_only: Settings > Advanced "Delete all Sanctum data" leaves the app installed.
  if (group === 'data' || group === 'containers' || group === 'caches') {
    return { checked: true, disabledReason: null };
  }
  if (group === 'app' || group === 'components' || group === 'system') {
    return { checked: false, disabledReason: 'The app stays installed.' };
  }
  return { checked: false, disabledReason: 'Nothing was downloaded by Sanctum.' };
}

export function buildUninstallPreview(
  report: UninstallInventory,
  mode: UninstallMode = 'delete_all',
): UninstallPreview {
  const groups: UninstallGroup[] = GROUP_ORDER.map((id) => {
    const { checked, disabledReason } = groupChecked(id, mode);
    const members = report.items.filter(
      (item) => item.present && groupForItem(item) === id,
    );
    return {
      id,
      label: GROUP_COPY[id].label,
      description: GROUP_COPY[id].description,
      checkedByDefault: checked,
      bytes: members.reduce((total, item) => total + (item.bytes ?? 0), 0),
      itemKeys: members.map((item) => itemIdentity(item)),
      disabledReason,
    };
  });

  const keptByIdentity = new Map<string, UninstallKeptItem>();
  for (const item of report.items) {
    if (!isKept(item)) continue;
    const identity = itemIdentity(item);
    if (keptByIdentity.has(identity)) continue;
    keptByIdentity.set(identity, {
      artifactId: item.artifactId,
      label: item.label,
      owner: item.owner,
      path: item.path,
      bytes: item.bytes,
      reason: keptReason(item),
    });
  }

  const warnings = [...report.warnings];
  if (mode === 'keep_data') {
    warnings.push(
      'Keep-data keeps your bots, chats, memory, vault, and bot volumes. Logs and crash reports may contain sensitive text.',
    );
  }

  return {
    v: 1,
    generatedAt: new Date().toISOString(),
    mode,
    groups,
    kept: [...keptByIdentity.values()],
    conflicts: report.conflicts,
    warnings,
    secureWipeNotice: SECURE_WIPE_NOTICE,
  };
}
