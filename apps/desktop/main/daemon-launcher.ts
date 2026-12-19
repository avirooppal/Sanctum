import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { app } from 'electron';
import { SANCTUM_DATA_DIR_NAME } from '@sanctum/contracts';
import { migrateLegacyDesktopDataDir } from './install-ledger.js';

export interface LaunchedDaemonInfo {
  readonly httpUrl: string;
  readonly pipePath: string;
  readonly bearerToken: string;
  readonly pid: number;
  readonly spawnedProcess?: ChildProcess;
}

interface RuntimeJson {
  readonly pid?: number;
  readonly httpUrl?: string;
  readonly pipePath?: string;
  readonly bearerToken?: string;
}

function checkDaemonHealth(httpUrl: string, bearerToken: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const url = new URL('/v1/health', httpUrl);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'GET',
          headers: { Authorization: `Bearer ${bearerToken}` },
          timeout: 1500,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        },
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    } catch {
      resolve(false);
    }
  });
}

function resolveDaemonCliPath(desktopRoot: string): string | null {
  const candidates = [
    // Packaged app: extraResources/daemon/apps/daemon/dist/cli.js
    path.join(process.resourcesPath ?? '', 'daemon', 'apps', 'daemon', 'dist', 'cli.js'),
    // Monorepo dev build: <repo>/apps/daemon/dist/cli.js
    path.resolve(desktopRoot, '../daemon/dist/cli.js'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function ensureLocalDaemon(desktopRoot: string): Promise<LaunchedDaemonInfo> {
  const appDataDir = app.getPath('appData');
  migrateLegacyDesktopDataDir(appDataDir);
  const dataDir = path.join(appDataDir, SANCTUM_DATA_DIR_NAME);
  fs.mkdirSync(dataDir, { recursive: true });

  // 1. Reconnect to an already-running local daemon if healthy. The legacy
  // folder is checked too: while its daemon is alive migration is refused,
  // and spawning a second daemon against the new root must never happen.
  const runtimeCandidates = [
    path.join(dataDir, 'runtime.json'),
    path.join(appDataDir, 'SanctumDesktop', 'runtime.json'),
  ];
  for (const runtimePath of runtimeCandidates) {
    if (!fs.existsSync(runtimePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as RuntimeJson;
      if (parsed.httpUrl && parsed.pipePath && parsed.bearerToken) {
        const alive = await checkDaemonHealth(parsed.httpUrl, parsed.bearerToken);
        if (alive) {
          return {
            httpUrl: parsed.httpUrl,
            pipePath: parsed.pipePath,
            bearerToken: parsed.bearerToken,
            pid: parsed.pid ?? 0,
          };
        }
      }
    } catch {
      // Stale or corrupt runtime.json — try the next candidate / spawn below
    }
  }

  // 2. Spawn local Node daemon process.
  // In packaged builds, prefer the bundled ABI-matched `node.exe` staged next to
  // `cli.js` so Sanctum runs standalone on any PC with zero system Node.js dependency.
  const cliPath = resolveDaemonCliPath(desktopRoot);
  if (!cliPath) {
    throw new Error('Could not locate Sanctum background daemon entrypoint (apps/daemon/dist/cli.js).');
  }

  const bundledNode = path.join(
    path.dirname(cliPath),
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
  const nodeBin = fs.existsSync(bundledNode) ? bundledNode : 'node';
  const child = spawn(nodeBin, [cliPath], {
    cwd: path.dirname(cliPath),
    env: {
      ...process.env,
      SANCTUM_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  return new Promise<LaunchedDaemonInfo>((resolve, reject) => {
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for local daemon startup. ${stderrBuf.trim()}`));
      }
    }, 15_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('SANCTUM_DAEMON_READY ')) {
          try {
            const info = JSON.parse(line.slice('SANCTUM_DAEMON_READY '.length)) as RuntimeJson;
            if (info.httpUrl && info.pipePath && info.bearerToken) {
              settled = true;
              clearTimeout(timer);
              resolve({
                httpUrl: info.httpUrl,
                pipePath: info.pipePath,
                bearerToken: info.bearerToken,
                pid: info.pid ?? child.pid ?? 0,
                spawnedProcess: child,
              });
              return;
            }
          } catch {
            // keep listening
          }
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Failed to spawn local daemon: ${err.message}`));
      }
    });

    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(
            `Local daemon exited prematurely (code ${String(code)}). ${stderrBuf.trim()}`,
          ),
        );
      }
    });
  });
}
