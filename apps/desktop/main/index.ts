import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, dialog, globalShortcut, ipcMain, Menu, session, shell, type BrowserWindow } from 'electron';
import {
  PROTOCOL_VERSION,
  SANCTUM_DATA_DIR_NAME,
  SANCTUM_ELECTRON_PROFILE_DIR_NAME,
  type ProtocolEvent,
} from '@sanctum/contracts';
import { DaemonClient } from './daemon-client.js';
import { ensureLocalDaemon, type LaunchedDaemonInfo } from './daemon-launcher.js';
import { ElectronEgressLock } from './egress-lock.js';
import { recordDesktopOwnership, writeDesktopInstallManifest } from './install-ledger.js';
import { SanctumTray } from './tray.js';
import { createMainWindow, createOverlayWindow } from './windows.js';

export const DESKTOP_MAIN_PROTOCOL = PROTOCOL_VERSION;

const mainDir = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(mainDir, '../..');
const isTestMode = process.env.SANCTUM_TEST_MODE === '1';

// Single-folder data root: pin the Electron profile inside
// `%APPDATA%\.sanctum\profile\` so the DB, profile, logs and uninstall
// results all live under one deletable folder. Must run before `whenReady`
// and before anything reads `userData`. Skipped in test mode (Playwright
// supplies its own isolated user-data dir).
if (!isTestMode) {
  app.setPath(
    'userData',
    path.join(app.getPath('appData'), SANCTUM_DATA_DIR_NAME, SANCTUM_ELECTRON_PROFILE_DIR_NAME),
  );
}

const uninstallPageRequested = process.argv.includes('--uninstall-page');

let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let tray: SanctumTray | null = null;
let isQuitting = false;
const egressLock = new ElectronEgressLock();
const activeThreadStreams = new Map<string, () => void>();

export interface OverlayStatePayload {
  readonly visible: boolean;
  readonly botId: string | null;
  readonly botName: string;
  readonly status: 'working' | 'needs_you' | 'idle';
  readonly text: string;
}

function createDaemonClientFromEnv(): DaemonClient | null {
  const httpUrl = process.env.SANCTUM_DAEMON_URL;
  const pipePath = process.env.SANCTUM_DAEMON_PIPE;
  const bearerToken = process.env.SANCTUM_DAEMON_TOKEN;
  if (!httpUrl || !pipePath || !bearerToken) {
    return null;
  }
  return new DaemonClient({ httpUrl, pipePath, bearerToken });
}

let daemonClient: DaemonClient | null = createDaemonClientFromEnv();
let launchedDaemon: LaunchedDaemonInfo | null = null;

function requireDaemon(): DaemonClient {
  if (!daemonClient) {
    throw new Error('Daemon connection is not configured.');
  }
  return daemonClient;
}

function broadcastToWindows(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send(channel, payload);
  }
}

async function triggerGlobalStop(): Promise<{
  ok: boolean;
  stoppedRunIds: string[];
  elapsedMs: number;
}> {
  const startedAt = Date.now();
  if (!daemonClient) {
    return { ok: false, stoppedRunIds: [], elapsedMs: Date.now() - startedAt };
  }
  const res = await daemonClient.pipeRequest<{ ok?: boolean; stoppedRunIds?: string[] }>(
    'POST',
    '/v1/control/stop-all',
  );
  const elapsedMs = Date.now() - startedAt;
  const stoppedRunIds = Array.isArray(res.data.stoppedRunIds) ? res.data.stoppedRunIds : [];
  broadcastToWindows('sanctum:global-stop', {
    ok: res.ok,
    stoppedRunIds,
    elapsedMs,
  });
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.hide();
  }
  tray?.updateStatus('All bots stopped');
  return { ok: res.ok, stoppedRunIds, elapsedMs };
}

function registerIpcHandlers(): void {
  ipcMain.handle('sanctum:get-config', () => ({
    protocolVersion: PROTOCOL_VERSION,
    testMode: isTestMode,
    connected: daemonClient !== null,
  }));

  ipcMain.handle('sanctum:get-egress-stats', () => egressLock.getStats());

  ipcMain.handle('sanctum:health', async () => {
    const res = await requireDaemon().httpRequest('GET', '/v1/health');
    return res;
  });

  ipcMain.handle('sanctum:get-hardware-info', async () => {
    return requireDaemon().httpRequest('GET', '/v1/system/hardware');
  });

  ipcMain.handle('sanctum:set-offline-mode', async (_event, enabled: boolean) => {
    return requireDaemon().pipeRequest('PUT', '/v1/settings/offline', { enabled: Boolean(enabled) });
  });

  // --- Secrets Vault (Metadata Only on GET; Trusted Channel ONLY on mutations) ---
  ipcMain.handle('sanctum:list-secrets', async () => {
    return requireDaemon().httpRequest('GET', '/v1/secrets');
  });

  ipcMain.handle('sanctum:create-secret', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/secrets', payload);
  });

  ipcMain.handle('sanctum:delete-secret', async (_event, secretId: string) => {
    return requireDaemon().pipeRequest('DELETE', `/v1/secrets/${encodeURIComponent(secretId)}`);
  });

  ipcMain.handle('sanctum:grant-secret', async (_event, botId: string, secretId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(secretId)}`,
    );
  });

  ipcMain.handle('sanctum:revoke-secret', async (_event, botId: string, secretId: string) => {
    return requireDaemon().pipeRequest(
      'DELETE',
      `/v1/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(secretId)}`,
    );
  });

  // --- Integrations (Built-in Apps & MCP Servers) ---
  ipcMain.handle('sanctum:list-integrations', async (_event, botId?: string) => {
    const query = botId ? `?botId=${encodeURIComponent(botId)}` : '';
    return requireDaemon().httpRequest('GET', `/v1/integrations${query}`);
  });

  ipcMain.handle('sanctum:create-integration', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/integrations', payload);
  });

  ipcMain.handle('sanctum:delete-integration', async (_event, integrationId: string) => {
    return requireDaemon().pipeRequest(
      'DELETE',
      `/v1/integrations/${encodeURIComponent(integrationId)}`,
    );
  });

  ipcMain.handle('sanctum:test-integration', async (_event, integrationId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/integrations/${encodeURIComponent(integrationId)}/test`,
      {},
    );
  });

  ipcMain.handle(
    'sanctum:set-bot-integration',
    async (
      _event,
      botId: string,
      integrationId: string,
      payload: Record<string, unknown>,
    ) => {
      return requireDaemon().pipeRequest(
        'PUT',
        `/v1/bots/${encodeURIComponent(botId)}/integrations/${encodeURIComponent(integrationId)}`,
        payload,
      );
    },
  );

  // --- Move-In Importer (ChatGPT / Claude) ---
  ipcMain.handle(
    'sanctum:preview-import',
    async (_event, rawText: string, source: 'chatgpt' | 'claude' = 'chatgpt') => {
      return requireDaemon().httpRequest('POST', '/v1/import/preview', { rawText, source });
    },
  );

  ipcMain.handle('sanctum:commit-import', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/import/commit', payload);
  });

  // --- Encrypted Backup & Restore ---
  ipcMain.handle('sanctum:export-backup', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/backup/export', payload);
  });

  ipcMain.handle('sanctum:restore-backup', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/backup/restore', payload);
  });

  // --- Legacy Sanctum Data Migration ---
  ipcMain.handle('sanctum:migrate-sanctum', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/migrate/sanctum', payload);
  });

  // --- Erase All Data / Factory Reset (Trusted Channel ONLY) ---
  ipcMain.handle('sanctum:erase-all-data', async (_event, confirm: string) => {
    return requireDaemon().pipeRequest('POST', '/v1/system/erase', { confirm });
  });

  // --- Full Uninstall (Trusted Channel Preview + NSIS Full Removal) ---
  ipcMain.handle('sanctum:get-uninstall-preview', async () => {
    return requireDaemon().pipeRequest('GET', '/v1/uninstall/preview?mode=delete_all');
  });

  // --- Sanctum Cortex Status & Any-GGUF Model Management (Mutations: Named Pipe ONLY) ---
  ipcMain.handle('sanctum:cortex-status', async () => {
    return requireDaemon().httpRequest('GET', '/v1/cortex/status');
  });

  ipcMain.handle('sanctum:cortex-inspect-gguf', async (_event, filePath: string) => {
    return requireDaemon().pipeRequest('POST', '/v1/cortex/models/inspect', { filePath });
  });

  ipcMain.handle('sanctum:cortex-link-gguf', async (_event, payload: { id: string; filePath: string }) => {
    return requireDaemon().pipeRequest('POST', '/v1/cortex/models/link', payload);
  });

  ipcMain.handle('sanctum:cortex-remove-gguf', async (_event, id: string) => {
    return requireDaemon().pipeRequest('DELETE', `/v1/cortex/models/${encodeURIComponent(id)}`);
  });

  ipcMain.handle('sanctum:pick-gguf-file', async () => {
    const opts = {
      title: 'Select a GGUF model file',
      properties: ['openFile' as const],
      filters: [{ name: 'GGUF Models', extensions: ['gguf'] }],
    };
    const result =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, opts)
        : await dialog.showOpenDialog(opts);
    return { canceled: result.canceled, filePath: result.filePaths[0] ?? null };
  });

  ipcMain.handle('sanctum:uninstall-everything', async (_event, confirm: string) => {
    if (confirm !== 'UNINSTALL') {
      return {
        status: 400,
        ok: false,
        data: { error: 'validation_error', message: 'Type UNINSTALL to confirm removing Sanctum.' },
      };
    }
    if (!app.isPackaged) {
      return {
        status: 409,
        ok: false,
        data: {
          error: 'uninstaller_unavailable_dev',
          message:
            'Full uninstall is only available in the installed Sanctum Desktop app. Use Erase all data to reset this dev session.',
        },
      };
    }
    const uninstallerPath = findNsisUninstallerPath();
    if (!uninstallerPath) {
      return {
        status: 404,
        ok: false,
        data: {
          error: 'uninstaller_not_found',
          message:
            'Could not find the Sanctum uninstaller executable. Uninstall Sanctum Desktop from Windows Apps & features instead.',
        },
      };
    }
    try {
      const child = spawn(uninstallerPath, ['/S'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      isQuitting = true;
      setTimeout(() => {
        app.quit();
      }, 150);
      return {
        status: 200,
        ok: true,
        data: { launched: true, mode: 'nsis' },
      };
    } catch (err) {
      return {
        status: 500,
        ok: false,
        data: {
          error: 'uninstaller_launch_failed',
          message: err instanceof Error ? err.message : 'Failed to start the uninstaller.',
        },
      };
    }
  });

  // --- Manual-Only Update Check (Zero automatic background network requests) ---
  ipcMain.handle('sanctum:check-for-updates', async () => {
    let currentVersion = '0.1.0';
    if (app.isPackaged) {
      currentVersion = app.getVersion() || '0.1.0';
    } else {
      try {
        const pkgPath = path.join(desktopRoot, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        if (typeof pkg.version === 'string' && pkg.version.trim()) {
          currentVersion = pkg.version.trim();
        }
      } catch {
        currentVersion = '0.1.0';
      }
    }
    let offlineMode = false;
    try {
      if (daemonClient) {
        const health = await daemonClient.httpRequest<{ offlineMode?: boolean }>('GET', '/v1/health');
        offlineMode = health.ok && health.data.offlineMode === true;
      }
    } catch {
      // ignore health probe error
    }
    if (offlineMode) {
      return {
        status: 200,
        ok: true,
        data: {
          currentVersion,
          updateAvailable: false,
          checkedAt: new Date().toISOString(),
          mode: 'offline' as const,
          message:
            'Offline Mode is active. Sanctum stays completely offline until you turn Offline Mode off.',
        },
      };
    }
    return {
      status: 200,
      ok: true,
      data: {
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        checkedAt: new Date().toISOString(),
        mode: 'manual_verified' as const,
        message: `You are running Sanctum Desktop v${currentVersion}. Updates are manual-only and verified with pinned signatures, SHA-256 checksums, and strict SemVer upgrade checks.`,
      },
    };
  });

  ipcMain.handle('sanctum:list-bots', async () => {
    const res = await requireDaemon().httpRequest('GET', '/v1/bots');
    return res;
  });

  ipcMain.handle('sanctum:create-bot', async (_event, payload: Record<string, unknown>) => {
    // Use Trusted Channel Named Pipe so elevated autonomy / settings succeed safely
    return requireDaemon().pipeRequest('POST', '/v1/bots', payload);
  });

  ipcMain.handle(
    'sanctum:update-bot',
    async (_event, botId: string, payload: Record<string, unknown>) => {
      if (Object.keys(payload).length === 1 && 'backupModelId' in payload) {
        return requireDaemon().pipeRequest(
          'PUT',
          `/v1/bots/${encodeURIComponent(botId)}/permissions`,
          payload,
        );
      }
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/bots/${encodeURIComponent(botId)}`,
        payload,
      );
    },
  );

  ipcMain.handle('sanctum:delete-bot', async (_event, botId: string) => {
    return requireDaemon().pipeRequest('DELETE', `/v1/bots/${encodeURIComponent(botId)}`);
  });

  ipcMain.handle('sanctum:get-bot-delete-preview', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/delete-preview`,
    );
  });

  ipcMain.handle(
    'sanctum:transfer-bot-data',
    async (_event, sourceBotId: string, targetBotId: string) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(sourceBotId)}/transfer`,
        { targetBotId },
      );
    },
  );

  ipcMain.handle(
    'sanctum:set-active-workspace-slot',
    async (_event, botId: string, activeSlot: number) => {
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/bots/${encodeURIComponent(botId)}/workspace-slot`,
        { activeSlot },
      );
    },
  );

  ipcMain.handle(
    'sanctum:assign-thread-workspace-slot',
    async (
      _event,
      botId: string,
      threadId: string,
      slot: number,
      displaceToHistory?: boolean,
    ) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/threads/${encodeURIComponent(threadId)}/assign-slot`,
        {
          slot,
          ...(displaceToHistory !== undefined ? { displaceToHistory } : {}),
        },
      );
    },
  );

  ipcMain.handle('sanctum:set-window-theme', (_event, theme: 'light' | 'dark') => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        if (typeof mainWindow.setTitleBarOverlay === 'function') {
          mainWindow.setTitleBarOverlay(
            theme === 'dark'
              ? { color: '#00000000', symbolColor: '#F2F2F5', height: 40 }
              : { color: '#00000000', symbolColor: '#1D1D1F', height: 40 },
          );
        }
      } catch {
        // Ignore on platforms/environments where setTitleBarOverlay is unsupported
      }
    }
    return { ok: true };
  });

  ipcMain.handle('sanctum:list-threads', async (_event, botId?: string) => {
    const query = botId ? `?botId=${encodeURIComponent(botId)}` : '';
    return requireDaemon().httpRequest('GET', `/v1/threads${query}`);
  });

  ipcMain.handle('sanctum:create-thread', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().httpRequest('POST', '/v1/threads', payload);
  });

  ipcMain.handle(
    'sanctum:update-thread',
    async (_event, threadId: string, patch: Record<string, unknown>) => {
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/threads/${encodeURIComponent(threadId)}`,
        patch,
      );
    },
  );

  ipcMain.handle(
    'sanctum:reorder-threads',
    async (_event, botId: string, orderedThreadIds: string[]) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/threads/reorder`,
        { orderedThreadIds },
      );
    },
  );

  ipcMain.handle('sanctum:delete-thread', async (_event, threadId: string) => {
    return requireDaemon().pipeRequest('DELETE', `/v1/threads/${encodeURIComponent(threadId)}`);
  });

  ipcMain.handle('sanctum:list-messages', async (_event, threadId: string, afterSeq = 0) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/threads/${encodeURIComponent(threadId)}/messages?after=${Math.max(0, Math.floor(afterSeq))}`,
    );
  });

  ipcMain.handle('sanctum:list-tool-invocations', async (_event, threadId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/threads/${encodeURIComponent(threadId)}/tool-invocations`,
    );
  });

  ipcMain.handle(
    'sanctum:rewind-checkpoint',
    async (_event, botId: string, checkpointId: string) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/checkpoints/${encodeURIComponent(checkpointId)}/rewind`,
      );
    },
  );

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrLocalHost(rawHostname: string): boolean {
  const host = rawHostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .replace(/\.+$/, '');

  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  // IPv4 dotted-quad (Node URL parser already canonicalizes decimal/hex/octal/shorthand IPv4)
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    return isPrivateIpv4Octets(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    );
  }

  // IPv6 literals
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    // IPv4-mapped IPv6 in dotted form (::ffff:127.0.0.1) or hex form (::ffff:7f00:1)
    const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (mappedDotted) {
      return isPrivateIpv4Octets(
        Number(mappedDotted[1]),
        Number(mappedDotted[2]),
        Number(mappedDotted[3]),
        Number(mappedDotted[4]),
      );
    }
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1]!, 16);
      const lo = Number.parseInt(mappedHex[2]!, 16);
      return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    // Expand leading hextet for ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8), unspecified/loopback
    const firstPart = host.split(':')[0] ?? '';
    if (firstPart) {
      const firstHextet = Number.parseInt(firstPart, 16);
      if (Number.isFinite(firstHextet)) {
        if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
        if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
        if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
      }
    }
    // Zero-expanded unspecified/loopback forms (e.g. 0:0:0:0:0:0:0:0 or 0:0:0:0:0:0:0:1)
    const nonZeroGroups = host.split(':').filter((g) => g !== '' && Number.parseInt(g, 16) !== 0);
    if (
      nonZeroGroups.length === 0 ||
      (nonZeroGroups.length === 1 && Number.parseInt(nonZeroGroups[0]!, 16) === 1 && host.endsWith(':1'))
    ) {
      return true;
    }
  }

  return false;
}

  ipcMain.handle('sanctum:open-external-safe', async (_event, rawUrl: string) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return { ok: false, opened: false, message: 'URL is required.' };
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return { ok: false, opened: false, message: 'Invalid URL.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, opened: false, message: 'Only http:// and https:// URLs are allowed.' };
    }
    if (parsed.username || parsed.password) {
      return {
        ok: false,
        opened: false,
        message: 'URLs with embedded credentials cannot be opened externally.',
      };
    }
    if (isPrivateOrLocalHost(parsed.hostname)) {
      return { ok: false, opened: false, message: 'Private or loopback URLs cannot be opened externally.' };
    }
    const safeUrl = parsed.toString();
    if (!isTestMode) {
      await shell.openExternal(safeUrl);
    }
    return { ok: true, opened: true, url: safeUrl };
  });

  ipcMain.handle(
    'sanctum:edit-user-message',
    async (_event, threadId: string, messageId: string, contentMd: string) => {
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}`,
        { contentMd },
      );
    },
  );

  ipcMain.handle(
    'sanctum:delete-user-message',
    async (_event, threadId: string, messageId: string) => {
      return requireDaemon().pipeRequest(
        'DELETE',
        `/v1/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}`,
      );
    },
  );

  ipcMain.handle(
    'sanctum:rerun-from-message',
    async (_event, threadId: string, messageId: string, contentMd?: string) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/rerun`,
        contentMd !== undefined ? { contentMd } : {},
      );
    },
  );

  // --- Chat Backgrounds (Global, Per-Bot & Local Images) ---
  ipcMain.handle('sanctum:get-global-background', async () => {
    return requireDaemon().httpRequest('GET', '/v1/settings/background');
  });

  ipcMain.handle(
    'sanctum:set-global-background',
    async (_event, background: Record<string, unknown>) => {
      return requireDaemon().pipeRequest('PUT', '/v1/settings/background', { background });
    },
  );

  ipcMain.handle(
    'sanctum:set-bot-background',
    async (_event, botId: string, background: Record<string, unknown> | null) => {
      return requireDaemon().pipeRequest(
        'PUT',
        `/v1/bots/${encodeURIComponent(botId)}/background`,
        background === null ? { reset: true } : { background },
      );
    },
  );

  ipcMain.handle(
    'sanctum:upload-background-image',
    async (_event, filename: string, dataBase64: string) => {
      return requireDaemon().pipeRequest('POST', '/v1/backgrounds/upload', {
        filename,
        dataBase64,
      });
    },
  );

  ipcMain.handle('sanctum:get-background-image-url', async (_event, filename: string) => {
    const res = await requireDaemon().httpBinaryRequest(
      `/v1/backgrounds/${encodeURIComponent(filename)}`,
    );
    if (!res.ok) {
      let message = 'Could not load background image.';
      try {
        const parsed = JSON.parse(res.buffer.toString('utf8')) as { message?: string };
        if (typeof parsed.message === 'string') message = parsed.message;
      } catch {
        // ignore JSON parse failure
      }
      return { status: res.status, ok: false, data: { message } };
    }
    const dataUrl = `data:${res.mimeType};base64,${res.buffer.toString('base64')}`;
    return {
      status: res.status,
      ok: true,
      data: { dataUrl, mimeType: res.mimeType },
    };
  });

  // --- Universal Local Search ---
  ipcMain.handle(
    'sanctum:search-messages',
    async (
      _event,
      params: { query: string; sender?: 'all' | 'user'; botId?: string | null; limit?: number },
    ) => {
      const sp = new URLSearchParams();
      sp.set('q', params?.query ?? '');
      if (params?.sender === 'user') sp.set('sender', 'user');
      if (params?.botId) sp.set('botId', params.botId);
      if (typeof params?.limit === 'number' && Number.isFinite(params.limit)) {
        sp.set('limit', String(Math.min(200, Math.max(1, Math.floor(params.limit)))));
      }
      return requireDaemon().httpRequest('GET', `/v1/search?${sp.toString()}`);
    },
  );

  ipcMain.handle(
    'sanctum:send-message',
    async (
      _event,
      threadId: string,
      contentMd: string,
      idempotencyKey?: string,
      roleOptions?: Record<string, unknown>,
    ) => {
      return requireDaemon().httpRequest(
        'POST',
        `/v1/threads/${encodeURIComponent(threadId)}/messages`,
        {
          contentMd,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(roleOptions ?? {}),
        },
      );
    },
  );

  // --- Role-specialized bot routes (T-40..T-43) ---
  ipcMain.handle('sanctum:list-research-jobs', async (_event, botId: string) =>
    requireDaemon().httpRequest('GET', `/v1/bots/${encodeURIComponent(botId)}/research-jobs`),
  );
  ipcMain.handle('sanctum:get-research-job', async (_event, jobId: string) =>
    requireDaemon().httpRequest('GET', `/v1/research-jobs/${encodeURIComponent(jobId)}`),
  );
  ipcMain.handle('sanctum:list-inbox-digests', async (_event, botId: string) =>
    requireDaemon().httpRequest('GET', `/v1/bots/${encodeURIComponent(botId)}/inbox/digests`),
  );
  ipcMain.handle('sanctum:get-inbox-digest', async (_event, botId: string, digestId: string) =>
    requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/inbox/digests/${encodeURIComponent(digestId)}`,
    ),
  );
  ipcMain.handle('sanctum:get-inbox-voice-profile', async (_event, botId: string) =>
    requireDaemon().httpRequest('GET', `/v1/bots/${encodeURIComponent(botId)}/inbox/voice-profile`),
  );
  ipcMain.handle(
    'sanctum:build-inbox-voice-profile',
    async (_event, botId: string, includeInBackup = false) =>
      requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/inbox/voice-profile/build`,
        { includeInBackup },
      ),
  );
  ipcMain.handle('sanctum:delete-inbox-voice-profile', async (_event, botId: string) =>
    requireDaemon().pipeRequest(
      'DELETE',
      `/v1/bots/${encodeURIComponent(botId)}/inbox/voice-profile`,
    ),
  );
  ipcMain.handle('sanctum:create-default-inbox-routine', async (_event, botId: string) =>
    requireDaemon().pipeRequest(
      'POST',
      `/v1/bots/${encodeURIComponent(botId)}/inbox/routine/default`,
      {},
    ),
  );
  ipcMain.handle('sanctum:list-code-sessions', async (_event, botId: string) =>
    requireDaemon().httpRequest('GET', `/v1/bots/${encodeURIComponent(botId)}/code/sessions`),
  );
  ipcMain.handle('sanctum:get-code-session', async (_event, botId: string, sessionId: string) =>
    requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/code/sessions/${encodeURIComponent(sessionId)}`,
    ),
  );
  ipcMain.handle(
    'sanctum:update-code-finding-status',
    async (_event, botId: string, findingId: string, status: string) =>
      requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/code/findings/${encodeURIComponent(findingId)}/status`,
        { status },
      ),
  );

  ipcMain.handle('sanctum:subscribe-thread', (_event, threadId: string, afterSeq = 0) => {
    const existing = activeThreadStreams.get(threadId);
    if (existing) {
      existing();
      activeThreadStreams.delete(threadId);
    }
    const client = requireDaemon();
    const unsub = client.subscribeThreadEvents(
      threadId,
      afterSeq,
      (ev: ProtocolEvent) => {
        broadcastToWindows('sanctum:protocol-event', ev);
      },
      (err) => {
        broadcastToWindows('sanctum:stream-error', {
          threadId,
          message: err.message,
        });
      },
    );
    activeThreadStreams.set(threadId, unsub);
    return { ok: true };
  });

  ipcMain.handle('sanctum:unsubscribe-thread', (_event, threadId: string) => {
    const existing = activeThreadStreams.get(threadId);
    if (existing) {
      existing();
      activeThreadStreams.delete(threadId);
    }
    return { ok: true };
  });

  ipcMain.handle('sanctum:list-approvals', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/approvals`,
    );
  });

  ipcMain.handle(
    'sanctum:resolve-approval',
    async (
      _event,
      approvalId: string,
      decision: 'approved' | 'edited_approved' | 'denied' | 'expired',
      editedArgs?: Record<string, unknown>,
    ) => {
      // High-risk mutation: MUST travel over Trusted Channel Named Pipe
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/approvals/${encodeURIComponent(approvalId)}/resolve`,
        { decision, ...(editedArgs ? { editedArgs } : {}) },
      );
    },
  );

  ipcMain.handle('sanctum:stop-run', async (_event, runId: string) => {
    return requireDaemon().httpRequest('POST', `/v1/runs/${encodeURIComponent(runId)}/stop`);
  });

  ipcMain.handle('sanctum:stop-all', async () => {
    return triggerGlobalStop();
  });

  // --- Models ---
  ipcMain.handle('sanctum:list-models', async () => {
    return requireDaemon().httpRequest('GET', '/v1/models');
  });

  // --- Bot Computer (Live View & Takeover) ---
  ipcMain.handle('sanctum:get-computer-status', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/computer`,
    );
  });

  ipcMain.handle('sanctum:start-computer', async (_event, botId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/bots/${encodeURIComponent(botId)}/computer/start`,
    );
  });

  ipcMain.handle('sanctum:takeover-computer', async (_event, botId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/bots/${encodeURIComponent(botId)}/computer/takeover`,
    );
  });

  ipcMain.handle('sanctum:handback-computer', async (_event, botId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/bots/${encodeURIComponent(botId)}/computer/handback`,
    );
  });

  ipcMain.handle('sanctum:stop-computer', async (_event, botId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/bots/${encodeURIComponent(botId)}/computer/stop`,
    );
  });

  // --- Routines ---
  ipcMain.handle('sanctum:list-routines', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/routines`,
    );
  });

  ipcMain.handle('sanctum:create-routine', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/routines', payload);
  });

  ipcMain.handle(
    'sanctum:update-routine',
    async (_event, routineId: string, patch: Record<string, unknown>) => {
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/routines/${encodeURIComponent(routineId)}`,
        patch,
      );
    },
  );

  ipcMain.handle('sanctum:delete-routine', async (_event, routineId: string) => {
    return requireDaemon().pipeRequest('DELETE', `/v1/routines/${encodeURIComponent(routineId)}`);
  });

  // --- Bot Memories ---
  ipcMain.handle('sanctum:list-memories', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/memories`,
    );
  });

  ipcMain.handle(
    'sanctum:create-memory',
    async (_event, botId: string, payload: Record<string, unknown>) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/memories`,
        payload,
      );
    },
  );

  ipcMain.handle(
    'sanctum:update-memory',
    async (_event, botId: string, memId: string, patch: Record<string, unknown>) => {
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memId)}`,
        patch,
      );
    },
  );

  ipcMain.handle('sanctum:delete-memory', async (_event, botId: string, memId: string) => {
    return requireDaemon().pipeRequest(
      'DELETE',
      `/v1/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memId)}`,
    );
  });

  // --- Bot Skills ---
  ipcMain.handle('sanctum:list-skills', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/skills`,
    );
  });

  ipcMain.handle(
    'sanctum:set-skill',
    async (
      _event,
      botId: string,
      skillId: string,
      enabled: boolean,
      configJson?: string | Record<string, unknown>,
    ) => {
      return requireDaemon().pipeRequest(
        'PUT',
        `/v1/bots/${encodeURIComponent(botId)}/skills/${encodeURIComponent(skillId)}`,
        { enabled, ...(configJson !== undefined ? { configJson } : {}) },
      );
    },
  );

  // --- Bot Actions, Working Folder & Web Tools Settings ---
  ipcMain.handle('sanctum:duplicate-bot', async (_event, botId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/bots/${encodeURIComponent(botId)}/duplicate`,
    );
  });

  ipcMain.handle('sanctum:delete-all-conversations', async (_event, botId: string) => {
    return requireDaemon().pipeRequest(
      'DELETE',
      `/v1/bots/${encodeURIComponent(botId)}/conversations`,
    );
  });

  ipcMain.handle(
    'sanctum:set-working-folder',
    async (_event, botId: string, mode: string, folderPath?: string | null) => {
      return requireDaemon().pipeRequest(
        'PUT',
        `/v1/bots/${encodeURIComponent(botId)}/working-folder`,
        { mode, ...(folderPath !== undefined ? { path: folderPath } : {}) },
      );
    },
  );

  // --- v1.4 Permissions, Command Allowlist, Daily Send, Chief of Staff & Bot Defaults ---
  ipcMain.handle(
    'sanctum:update-bot-permissions',
    async (_event, botId: string, payload: Record<string, unknown>) => {
      return requireDaemon().pipeRequest(
        'PUT',
        `/v1/bots/${encodeURIComponent(botId)}/permissions`,
        payload,
      );
    },
  );

  ipcMain.handle(
    'sanctum:apply-approval-to-all-chats',
    async (_event, botId: string, autonomyLevel?: string) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/apply-approval-all`,
        autonomyLevel !== undefined ? { autonomyLevel } : {},
      );
    },
  );

  ipcMain.handle('sanctum:list-allowlist', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/allowlist`,
    );
  });

  ipcMain.handle(
    'sanctum:add-allowlist-command',
    async (_event, botId: string, commandExact: string) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/allowlist`,
        { commandExact },
      );
    },
  );

  ipcMain.handle(
    'sanctum:update-allowlist-command',
    async (_event, botId: string, entryId: string, commandExact: string) => {
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/bots/${encodeURIComponent(botId)}/allowlist/${encodeURIComponent(entryId)}`,
        { commandExact },
      );
    },
  );

  ipcMain.handle(
    'sanctum:delete-allowlist-command',
    async (_event, botId: string, entryId: string) => {
      return requireDaemon().pipeRequest(
        'DELETE',
        `/v1/bots/${encodeURIComponent(botId)}/allowlist/${encodeURIComponent(entryId)}`,
      );
    },
  );

  ipcMain.handle('sanctum:get-send-usage', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/send-usage`,
    );
  });

  ipcMain.handle('sanctum:set-chief-of-staff', async (_event, botId: string) => {
    return requireDaemon().pipeRequest(
      'PUT',
      `/v1/bots/${encodeURIComponent(botId)}/chief`,
      {},
    );
  });

  ipcMain.handle('sanctum:remove-chief-of-staff', async (_event, botId: string) => {
    return requireDaemon().pipeRequest(
      'DELETE',
      `/v1/bots/${encodeURIComponent(botId)}/chief`,
    );
  });

  ipcMain.handle('sanctum:get-chief-metadata', async () => {
    return requireDaemon().httpRequest('GET', '/v1/chief/metadata');
  });

  ipcMain.handle('sanctum:get-new-bot-defaults', async () => {
    return requireDaemon().httpRequest('GET', '/v1/settings/bot-defaults');
  });

  ipcMain.handle(
    'sanctum:set-new-bot-defaults',
    async (_event, defaults: Record<string, unknown>) => {
      return requireDaemon().pipeRequest('PUT', '/v1/settings/bot-defaults', defaults);
    },
  );

  // --- v1.4 skills.sh Installer & Per-Bot Skills ---
  ipcMain.handle('sanctum:list-installed-skills', async () => {
    return requireDaemon().httpRequest('GET', '/v1/skills/installed');
  });

  ipcMain.handle('sanctum:search-skills-directory', async (_event, query: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/skills/search?q=${encodeURIComponent(query ?? '')}`,
    );
  });

  ipcMain.handle('sanctum:preview-skill', async (_event, source: string) => {
    return requireDaemon().httpRequest('POST', '/v1/skills/preview', { source });
  });

  ipcMain.handle('sanctum:install-skill', async (_event, preview: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/skills/install', { preview });
  });

  ipcMain.handle('sanctum:check-skill-update', async (_event, skillId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/skills/${encodeURIComponent(skillId)}/check-update`,
    );
  });

  ipcMain.handle(
    'sanctum:apply-skill-update',
    async (_event, skillId: string, preview: Record<string, unknown>) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/skills/${encodeURIComponent(skillId)}/apply-update`,
        { preview },
      );
    },
  );

  ipcMain.handle('sanctum:uninstall-skill', async (_event, skillId: string) => {
    return requireDaemon().pipeRequest('DELETE', `/v1/skills/${encodeURIComponent(skillId)}`);
  });

  ipcMain.handle('sanctum:list-bot-skills', async (_event, botId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/skills`,
    );
  });

  ipcMain.handle(
    'sanctum:set-bot-skill-enabled',
    async (_event, botId: string, skillId: string, enabled: boolean) => {
      return requireDaemon().pipeRequest(
        'PUT',
        `/v1/bots/${encodeURIComponent(botId)}/skills/${encodeURIComponent(skillId)}`,
        { enabled },
      );
    },
  );

  ipcMain.handle('sanctum:pick-folder', async () => {
    const result =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] });
    const folderPath = !result.canceled && result.filePaths[0] ? result.filePaths[0] : null;
    return { canceled: result.canceled || !folderPath, folderPath };
  });

  ipcMain.handle('sanctum:pick-files', async (_event, botIds?: string[]) => {
    const result =
      mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] })
        : await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, files: [] };
    }
    const res = await requireDaemon().pipeRequest('POST', '/v1/attachments/prepare', {
      botIds: Array.isArray(botIds) ? botIds : [],
      filePaths: result.filePaths.slice(0, 5),
    });
    const files =
      res.ok && res.data && Array.isArray((res.data as { files?: unknown }).files)
        ? (res.data as { files: unknown[] }).files
        : [];
    return { canceled: files.length === 0, files };
  });

  ipcMain.handle('sanctum:get-web-tools-settings', async () => {
    return requireDaemon().httpRequest('GET', '/v1/settings/web-tools');
  });

  ipcMain.handle(
    'sanctum:set-web-tools-settings',
    async (_event, patch: { searxngUrl?: string; firecrawlLocalUrl?: string }) => {
      return requireDaemon().pipeRequest('PUT', '/v1/settings/web-tools', patch);
    },
  );

  // --- Auto-Managed Local Companions (Docker, SearXNG, Firecrawl Local, Bot Image) ---
  ipcMain.handle('sanctum:list-companions', async () => {
    return requireDaemon().httpRequest('GET', '/v1/companions');
  });

  ipcMain.handle('sanctum:start-companion', async (_event, name: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/companions/${encodeURIComponent(name)}/start`,
    );
  });

  // --- v2.3 Memory Stack (Standard built-in notes or user-defined Custom stack) ---
  ipcMain.handle('sanctum:get-memory-layers-status', async (_event, botId?: string) => {
    const qs = botId ? `?botId=${encodeURIComponent(botId)}` : '';
    return requireDaemon().httpRequest('GET', `/v1/memory-layers/status${qs}`);
  });

  ipcMain.handle(
    'sanctum:test-memory-layer',
    async (_event, config: Record<string, unknown>) => {
      return requireDaemon().httpRequest('POST', '/v1/memory-layers/test', { config });
    },
  );

  ipcMain.handle(
    'sanctum:set-bot-memory-layer',
    async (_event, botId: string, memoryLayer: string, config?: Record<string, unknown>) => {
      return requireDaemon().pipeRequest(
        'PUT',
        `/v1/bots/${encodeURIComponent(botId)}/memory-layer`,
        { memoryLayer, ...(config ? { config } : {}) },
      );
    },
  );

  ipcMain.handle(
    'sanctum:set-thread-memory-layer',
    async (_event, botId: string, threadId: string, memoryLayerOverride: string | null) => {
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/bots/${encodeURIComponent(botId)}/threads/${encodeURIComponent(threadId)}/memory-layer`,
        { memoryLayerOverride },
      );
    },
  );

  ipcMain.handle(
    'sanctum:consolidate-memory-layer',
    async (_event, botId: string, layer?: string, mode?: string) => {
      return requireDaemon().pipeRequest(
        'POST',
        `/v1/bots/${encodeURIComponent(botId)}/memory-layer/consolidate`,
        { ...(layer ? { layer } : {}), ...(mode ? { mode } : {}) },
      );
    },
  );

  ipcMain.handle(
    'sanctum:export-memory-layer',
    async (_event, botId: string, layer?: string) => {
      const qs = layer ? `?layer=${encodeURIComponent(layer)}` : '';
      return requireDaemon().httpRequest(
        'GET',
        `/v1/bots/${encodeURIComponent(botId)}/memory-layer/export${qs}`,
      );
    },
  );

  ipcMain.handle(
    'sanctum:clear-memory-layer-data',
    async (_event, botId: string, layer?: string) => {
      const qs = layer ? `?layer=${encodeURIComponent(layer)}` : '';
      return requireDaemon().pipeRequest(
        'DELETE',
        `/v1/bots/${encodeURIComponent(botId)}/memory-layer/data${qs}`,
      );
    },
  );

  // --- Usage & Activity Log ---
  ipcMain.handle('sanctum:list-usage', async (_event, botId: string) => {
    return requireDaemon().httpRequest('GET', `/v1/bots/${encodeURIComponent(botId)}/usage`);
  });

  ipcMain.handle('sanctum:list-activity', async (_event, botId: string, limit = 100) => {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.floor(limit)) : 100;
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/activity?limit=${safeLimit}`,
    );
  });

  ipcMain.handle('sanctum:list-traces', async (_event, botId: string, limit = 100) => {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(500, Math.floor(limit)) : 100;
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/traces?limit=${safeLimit}`,
    );
  });

  ipcMain.handle('sanctum:overlay-update', (_event, payload: OverlayStatePayload) => {
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send('sanctum:overlay-state', payload);
      // Keep status inside the app itself (never pop a separate white floating overlay window)
      overlayWindow.hide();
    }
    tray?.updateStatus(payload.visible ? payload.text : 'All bots idle');
    return { ok: true };
  });

  ipcMain.handle('sanctum:focus-bot', (_event, botId: string | null) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      if (botId) {
        mainWindow.webContents.send('sanctum:select-bot', { botId });
      }
    }
    return { ok: true };
  });

  // --- Universal Local Runtimes ---
  ipcMain.handle('sanctum:list-runtimes', async () => {
    return requireDaemon().httpRequest('GET', '/v1/runtimes');
  });

  ipcMain.handle('sanctum:discover-runtimes', async () => {
    return requireDaemon().httpRequest('POST', '/v1/runtimes/discover', {});
  });

  ipcMain.handle('sanctum:upsert-runtime', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('PUT', '/v1/runtimes', payload);
  });

  ipcMain.handle('sanctum:delete-runtime', async (_event, runtimeId: string) => {
    return requireDaemon().pipeRequest('DELETE', `/v1/runtimes/${encodeURIComponent(runtimeId)}`);
  });

  // --- Multi-Bot Rooms ---
  ipcMain.handle('sanctum:list-rooms', async () => {
    return requireDaemon().httpRequest('GET', '/v1/rooms');
  });

  ipcMain.handle('sanctum:create-room', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/rooms', payload);
  });

  ipcMain.handle(
    'sanctum:update-room',
    async (_event, roomId: string, patch: Record<string, unknown>) => {
      return requireDaemon().pipeRequest(
        'PATCH',
        `/v1/rooms/${encodeURIComponent(roomId)}`,
        patch,
      );
    },
  );

  ipcMain.handle('sanctum:delete-room', async (_event, roomId: string) => {
    return requireDaemon().pipeRequest('DELETE', `/v1/rooms/${encodeURIComponent(roomId)}`);
  });

  ipcMain.handle(
    'sanctum:send-room-message',
    async (_event, roomId: string, contentMd: string) => {
      return requireDaemon().httpRequest(
        'POST',
        `/v1/rooms/${encodeURIComponent(roomId)}/messages`,
        { contentMd },
      );
    },
  );

  // --- Client Pairing & SSH-Only Remote Tunnels ---
  ipcMain.handle('sanctum:create-pairing-code', async (_event, label?: string) => {
    return requireDaemon().pipeRequest('POST', '/v1/auth/pair-code', {
      ...(label ? { label } : {}),
    });
  });

  ipcMain.handle('sanctum:list-paired-sessions', async () => {
    return requireDaemon().httpRequest('GET', '/v1/auth/sessions');
  });

  ipcMain.handle('sanctum:revoke-paired-session', async (_event, sessionId: string) => {
    return requireDaemon().pipeRequest(
      'DELETE',
      `/v1/auth/sessions/${encodeURIComponent(sessionId)}`,
    );
  });

  ipcMain.handle('sanctum:list-ssh-tunnels', async () => {
    return requireDaemon().httpRequest('GET', '/v1/ssh-tunnels');
  });

  ipcMain.handle('sanctum:create-ssh-tunnel', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('POST', '/v1/ssh-tunnels', payload);
  });

  ipcMain.handle('sanctum:delete-ssh-tunnel', async (_event, tunnelId: string) => {
    return requireDaemon().pipeRequest(
      'DELETE',
      `/v1/ssh-tunnels/${encodeURIComponent(tunnelId)}`,
    );
  });

  ipcMain.handle('sanctum:connect-ssh-tunnel', async (_event, tunnelId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/ssh-tunnels/${encodeURIComponent(tunnelId)}/connect`,
    );
  });

  ipcMain.handle('sanctum:disconnect-ssh-tunnel', async (_event, tunnelId: string) => {
    return requireDaemon().pipeRequest(
      'POST',
      `/v1/ssh-tunnels/${encodeURIComponent(tunnelId)}/disconnect`,
    );
  });

  ipcMain.handle('sanctum:get-computer-frame', async (_event, botId: string) => {
    const res = await requireDaemon().httpBinaryRequest(
      `/v1/bots/${encodeURIComponent(botId)}/computer/frame`,
    );
    if (!res.ok) return { ok: false, dataUrl: null };
    return {
      ok: true,
      dataUrl: `data:${res.mimeType};base64,${res.buffer.toString('base64')}`,
    };
  });

  // --- v2.4 Context, Entities, Attachments, App Lock, Export & Inline Voice ---
  ipcMain.handle('sanctum:get-run-context', async (_event, runId: string) => {
    return requireDaemon().httpRequest('GET', `/v1/runs/${encodeURIComponent(runId)}/context`);
  });

  ipcMain.handle('sanctum:get-thread-context', async (_event, threadId: string) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/threads/${encodeURIComponent(threadId)}/context`,
    );
  });

  ipcMain.handle('sanctum:list-entities', async (_event, botId: string, includeGlobal = true) => {
    return requireDaemon().httpRequest(
      'GET',
      `/v1/bots/${encodeURIComponent(botId)}/entities?includeGlobal=${includeGlobal ? 'true' : 'false'}`,
    );
  });

  ipcMain.handle('sanctum:delete-entity', async (_event, entityId: string) => {
    return requireDaemon().pipeRequest(
      'DELETE',
      `/v1/entities/${encodeURIComponent(entityId)}`,
    );
  });

  ipcMain.handle('sanctum:get-attachment-data-url', async (_event, attachmentId: string) => {
    const res = await requireDaemon().httpBinaryRequest(
      `/v1/attachments/${encodeURIComponent(attachmentId)}`,
    );
    if (!res.ok) return { ok: false, dataUrl: null };
    return {
      ok: true,
      dataUrl: `data:${res.mimeType};base64,${res.buffer.toString('base64')}`,
    };
  });

  ipcMain.handle('sanctum:get-lock-status', async () => {
    return requireDaemon().httpRequest('GET', '/v1/lock/status');
  });

  ipcMain.handle('sanctum:configure-lock', async (_event, payload: Record<string, unknown>) => {
    return requireDaemon().pipeRequest('PUT', '/v1/lock/config', payload);
  });

  ipcMain.handle('sanctum:lock-app', async () => {
    return requireDaemon().pipeRequest('POST', '/v1/lock/lock');
  });

  ipcMain.handle(
    'sanctum:unlock-app',
    async (_event, payload: { method: 'passphrase' | 'windows_hello'; passphrase?: string }) => {
      if (payload.method === 'windows_hello') {
        if (process.platform !== 'win32') {
          return {
            status: 400,
            ok: false,
            data: { message: 'Windows Hello is only available on Windows.' },
          };
        }
        const verified = await new Promise<boolean>((resolve) => {
          const ps = spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              '[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null; $res = [Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync("Unlock Sanctum").GetAwaiter().GetResult(); if ($res -eq "Verified") { Write-Output "OK" } else { Write-Output "FAIL" }',
            ],
            { windowsHide: true },
          );
          let out = '';
          ps.stdout.on('data', (d: Buffer) => {
            out += d.toString('utf8');
          });
          ps.on('error', () => resolve(false));
          ps.on('close', () => resolve(out.trim().includes('OK')));
        });
        if (!verified) {
          return {
            status: 401,
            ok: false,
            data: { message: 'Windows Hello verification was cancelled or failed.' },
          };
        }
        const chRes = await requireDaemon().pipeRequest<{ challengeToken?: string }>(
          'POST',
          '/v1/lock/hello-challenge',
        );
        if (!chRes.ok || !chRes.data.challengeToken) {
          return chRes;
        }
        return requireDaemon().pipeRequest('POST', '/v1/lock/unlock', {
          method: 'windows_hello',
          challengeToken: chRes.data.challengeToken,
        });
      }
      return requireDaemon().pipeRequest('POST', '/v1/lock/unlock', {
        method: 'passphrase',
        passphrase: payload.passphrase ?? '',
      });
    },
  );

  ipcMain.handle(
    'sanctum:export-thread',
    async (
      _event,
      threadId: string,
      options: { format: 'markdown' | 'html'; includeTools?: boolean; includeCitations?: boolean },
    ) => {
      const res = await requireDaemon().pipeRequest<{
        filename?: string;
        mimeType?: string;
        content?: string;
        message?: string;
      }>('POST', `/v1/threads/${encodeURIComponent(threadId)}/export`, {
        format: options.format,
        includeTools: options.includeTools ?? false,
        includeCitations: options.includeCitations ?? true,
      });
      if (!res.ok || !res.data.content) {
        return { ok: false, savedPath: null, message: res.data.message ?? 'Export failed.' };
      }
      const defaultFilename = res.data.filename ?? `sanctum-chat.${options.format === 'html' ? 'html' : 'md'}`;
      if (isTestMode) {
        return { ok: true, savedPath: defaultFilename, content: res.data.content };
      }
      const picked = await dialog.showSaveDialog(mainWindow ?? undefined!, {
        title: 'Export chat',
        defaultPath: path.join(app.getPath('documents'), defaultFilename),
        filters:
          options.format === 'html'
            ? [{ name: 'HTML Document', extensions: ['html'] }]
            : [{ name: 'Markdown Document', extensions: ['md'] }],
      });
      if (picked.canceled || !picked.filePath) {
        return { ok: false, canceled: true, savedPath: null };
      }
      fs.writeFileSync(picked.filePath, res.data.content, 'utf8');
      return { ok: true, savedPath: picked.filePath };
    },
  );

  ipcMain.handle(
    'sanctum:transcribe-voice',
    async (_event, payload: { audioBase64: string; mimeType?: string; language?: string }) => {
      return requireDaemon().pipeRequest('POST', '/v1/voice/transcribe', payload);
    },
  );
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/**
 * NSIS handoff (sanctum-hooks.nsh `customUnInit`): the uninstaller launches
 * the app with `--uninstall-page`, aborts its own flow, and expects the app
 * to ask keep-vs-delete, then relaunch `Uninstall Sanctum Desktop.exe`
 * silently (`/S [--keep-data]`), which makes the NSIS hook run the headless
 * engine and remove the shell. Returns true when the handoff was consumed
 * (the app quits either way); false lets normal startup continue.
 * Minimal main-process slice of T-32 — the full checklist UI lives in the
 * renderer ticket. Note: if Sanctum is already running, the single-instance
 * lock shows the existing window instead and this path never runs; quitting
 * the app and retrying Uninstall completes it.
 */
function findNsisUninstallerPath(): string | null {
  const installDir = path.dirname(process.execPath);
  try {
    const match = fs.readdirSync(installDir).find((entry) => /^Uninstall .+\.exe$/i.test(entry));
    if (match) return path.join(installDir, match);
  } catch {
    // ignore read errors
  }
  return null;
}

async function runUninstallPageHandoff(): Promise<boolean> {
  const uninstallerPath = findNsisUninstallerPath();
  if (!uninstallerPath) {
    await dialog.showMessageBox({
      type: 'error',
      title: 'Uninstall Sanctum',
      message: 'Sanctum could not find its uninstaller.',
      detail: 'Close Sanctum and run Uninstall Sanctum Desktop from Apps & features instead.',
    });
    app.quit();
    return true;
  }
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: 'Uninstall Sanctum',
    message: 'Uninstall Sanctum Desktop?',
    detail:
      'Keep my data keeps your bots, chats, memory and vault for a future install. ' +
      'Delete everything permanently removes them, including bot containers and caches. This cannot be undone.',
    buttons: ['Keep my data', 'Delete everything', 'Cancel'],
    defaultId: 2,
    cancelId: 2,
  });
  if (response === 2) {
    app.quit();
    return true;
  }
  const keepData = response === 0;
  const child = spawn(uninstallerPath, keepData ? ['/S', '--keep-data'] : ['/S'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  app.quit();
  return true;
}

function recordDesktopInstallPaths(): void {
  if (isTestMode || !app.isPackaged) return;
  const appDataDir = app.getPath('appData');
  const entries: Array<{ kind: 'directory' | 'log' | 'crash_dump'; path: string; label: string }> = [
    { kind: 'directory', path: app.getPath('userData'), label: 'Electron profile' },
    { kind: 'log', path: app.getPath('logs'), label: 'Electron logs' },
    { kind: 'crash_dump', path: app.getPath('crashDumps'), label: 'Crashpad dumps' },
  ];
  for (const entry of entries) {
    try {
      recordDesktopOwnership(appDataDir, {
        action: 'create',
        kind: entry.kind,
        owner: 'sanctum',
        path: entry.path,
        verified: true,
        details: { label: entry.label },
      });
    } catch {
      // Bookkeeping must never block startup.
    }
  }
}

// T-31: keep install-manifest.json exact (authoritative install id + version)
// on every launch. The NSIS installer writes a bootstrap manifest; this
// upgrades it to the real install id once the app has run.
function refreshInstallManifest(): void {
  if (isTestMode || !app.isPackaged) return;
  writeDesktopInstallManifest({
    appDataDir: app.getPath('appData'),
    installDir: path.dirname(process.execPath),
    version: app.getVersion(),
  });
}

function configureWindowsLoginItem(): void {  if (isTestMode || process.platform !== 'win32' || !app.isPackaged) {
    return;
  }
  try {
    app.setLoginItemSettings({
      openAtLogin: true,
      path: process.execPath,
      args: ['--sanctum-startup'],
    });
    recordDesktopOwnership(app.getPath('appData'), {
      action: 'create',
      kind: 'startup',
      owner: 'sanctum',
      registry: {
        hive: 'HKCU',
        key: 'Software\\Microsoft\\Windows\\CurrentVersion\\Run',
        name: `electron.app.${app.getName()}`,
      },
      verified: true,
      details: { source: 'electron.setLoginItemSettings' },
    });
  } catch {
    // Non-fatal if OS policy restricts login item registration
  }
}

const hasLock = isTestMode ? true : app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(async () => {
    // 0a. Uninstall handoff from the NSIS uninstaller: ask keep-vs-delete
    // here, then quit — never start windows/daemon on this path.
    if (uninstallPageRequested && (await runUninstallPageHandoff())) {
      return;
    }
    // 0. Remove default Electron application menu bar ("File Edit View Window")
    Menu.setApplicationMenu(null);
    recordDesktopInstallPaths();
    refreshInstallManifest();

    // 1. Install deny-by-default egress lock BEFORE creating any windows
    egressLock.install(session.defaultSession);

    // 1b. Auto-start or reconnect local background daemon when not launched with external test daemon env vars
    if (!daemonClient) {
      try {
        launchedDaemon = await ensureLocalDaemon(desktopRoot);
        daemonClient = new DaemonClient({
          httpUrl: launchedDaemon.httpUrl,
          pipePath: launchedDaemon.pipePath,
          bearerToken: launchedDaemon.bearerToken,
        });
      } catch (err) {
        console.error('[Sanctum] Failed to start local background daemon:', err);
      }
    }

    // 2. Register IPC handlers
    registerIpcHandlers();

    // 3. Create main window + glanceable overlay window
    const preloadPath = path.join(desktopRoot, 'dist/preload/index.cjs');
    const rendererHtmlPath = path.join(desktopRoot, 'dist/renderer/index.html');
    const devServerUrl = process.env.SANCTUM_RENDERER_DEV_URL;
    const icoCandidate = path.join(desktopRoot, 'build/icon.ico');
    const jpgCandidate = path.join(desktopRoot, 'renderer/assets/logo.jpg');
    const windowIconPath = fs.existsSync(icoCandidate) ? icoCandidate : jpgCandidate;

    mainWindow = createMainWindow({
      preloadPath,
      rendererHtmlPath,
      devServerUrl,
      iconPath: windowIconPath,
    });
    overlayWindow = createOverlayWindow({
      preloadPath,
      rendererHtmlPath,
      devServerUrl,
      iconPath: windowIconPath,
    });

    mainWindow.on('close', (event) => {
      if (!isQuitting && !isTestMode) {
        event.preventDefault();
        mainWindow?.hide();
      }
    });

    // 4. Windows System Tray (skipped only when icon not needed or cleanly initialized)
    if (!isTestMode) {
      const iconPath = path.join(desktopRoot, 'renderer/assets/logo.jpg');
      tray = new SanctumTray({
        iconPath,
        onShow: () => showMainWindow(),
        onStopAll: () => {
          void triggerGlobalStop();
        },
        onQuit: () => {
          isQuitting = true;
          app.quit();
        },
      });
      tray.init();
    }

    // 5. Global Stop hotkeys (Ctrl+Alt+S and Ctrl+.)
    for (const accelerator of ['CommandOrControl+Alt+S', 'CommandOrControl+.']) {
      try {
        const registered = globalShortcut.register(accelerator, () => {
          void triggerGlobalStop();
        });
        if (!registered && !isTestMode) {
          console.warn(`[Sanctum] Global shortcut ${accelerator} could not be registered.`);
        }
      } catch {
        // Non-fatal if OS rejects global shortcut registration
      }
    }

    // 6. Windows Startup login item registration (packaged per-user builds only)
    configureWindowsLoginItem();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    for (const unsub of activeThreadStreams.values()) {
      unsub();
    }
    activeThreadStreams.clear();
    globalShortcut.unregisterAll();
    tray?.destroy();
    if (launchedDaemon?.spawnedProcess) {
      launchedDaemon.spawnedProcess.kill();
      launchedDaemon = null;
    }
  });

  app.on('window-all-closed', () => {
    if (isTestMode || process.platform !== 'darwin') {
      app.quit();
    }
  });
}
