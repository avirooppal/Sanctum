import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DaemonServer } from './server.js';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { LmStudioProvider, OllamaProvider } from '@sanctum/core/providers';
import { AgentHarness } from '@sanctum/core/harness';
import {
  CheckpointStore,
  createLocalSuperpowerTools,
  HostFolderSandbox,
  PlanModeManager,
  RagVault,
  WindowsRecycleBinAdapter,
} from '@sanctum/core/capabilities';
import {
  AuditLog,
  SecretScrubber,
  SecretsVault,
  WindowsDpapiCipher,
} from '@sanctum/core/security';
import {
  createListRoutinesTool,
  createRoutineTool,
  RoutineEngine,
} from '@sanctum/core/routines';
import { ConnectorRegistry, McpClientManager } from '@sanctum/core/connectors';
import type { IContainerRuntime, IModelProvider, ProviderId } from '@sanctum/contracts';

function resolveDataDir(): string {
  if (process.env.SANCTUM_DATA_DIR) {
    return path.resolve(process.env.SANCTUM_DATA_DIR);
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'SanctumDesktop');
}

function getOrCreateAuditKey(dataDir: string): Buffer {
  const keyPath = path.join(dataDir, 'audit.key');
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath);
    if (raw.length >= 32) {
      return raw.subarray(0, 32);
    }
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key, { mode: 0o600 });
  return key;
}

async function main(): Promise<void> {
  const dataDir = resolveDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  const dbPath = path.join(dataDir, 'sanctum.db');
  const db = openDatabase({ filename: dbPath });

  const dpapiCipher = new WindowsDpapiCipher({});
  const secretsVault = new SecretsVault({ db, cipher: dpapiCipher });
  const secretScrubber = new SecretScrubber({
    getSecrets: () => secretsVault.getActiveSecretValues(),
  });

  const auditLog = new AuditLog({
    auditPath: path.join(dataDir, 'audit.jsonl'),
    headPath: path.join(dataDir, 'audit_head.json'),
    hmacKey: getOrCreateAuditKey(dataDir),
    redactor: secretScrubber.createRedactor(),
  });

  const ollamaProvider = new OllamaProvider({ baseUrl: 'http://127.0.0.1:11434' });
  const lmStudioProvider = new LmStudioProvider({ baseUrl: 'http://127.0.0.1:1234' });
  const providers = new Map<ProviderId, IModelProvider>([
    ['ollama', ollamaProvider],
    ['lmstudio', lmStudioProvider],
  ]);

  // Start daemon immediately without blocking on cold WSL2 startup
  const containerRuntime: IContainerRuntime | undefined = undefined;

  const repos = new StorageRepositories(db);
  const folderSandbox = new HostFolderSandbox(repos);
  const checkpointStore = new CheckpointStore(dataDir);
  const planModeManager = new PlanModeManager(dataDir);
  const ragVault = new RagVault({ dataDir });
  const recycleBin = new WindowsRecycleBinAdapter();

  const localTools = createLocalSuperpowerTools({
    repos,
    folderSandbox,
    checkpointStore,
    planModeManager,
    ragVault,
    recycleBin,
  });

  let harnessRef: AgentHarness | null = null;

  const mcpManager = new McpClientManager({
    db,
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
  });

  const connectorRegistry = new ConnectorRegistry({
    db,
    secretsVault,
    mcpManager,
  });

  const harness = new AgentHarness({
    db,
    providers,
    auditLog,
    containerRuntime,
    secretScrubber,
    tools: localTools,
    connectorRegistry,
    checkpointStore,
    folderSandbox,
  });
  harnessRef = harness;

  const routineEngine = new RoutineEngine({
    db,
    harness,
  });

  harness.registerTool(createRoutineTool(routineEngine, { powerId: 'routines' }));
  harness.registerTool(createListRoutinesTool(routineEngine, { powerId: 'routines' }));

  const bearerToken = crypto.randomBytes(32).toString('hex');
  const pipePath = `\\\\.\\pipe\\sanctum-desktop-${process.pid}`;

  const server = new DaemonServer({
    harness,
    bearerToken,
    pipePath,
    httpPort: 0,
    containerRuntime,
    routineEngine,
    secretsVault,
    connectorRegistry,
    mcpManager,
    dataDir,
  });

  const addr = await server.start();
  const runtimeInfo = {
    pid: process.pid,
    pipePath: addr.pipePath,
    httpUrl: addr.httpUrl,
    bearerToken: addr.bearerToken,
    startedAt: new Date().toISOString(),
  };

  const runtimeInfoPath = path.join(dataDir, 'runtime.json');
  fs.writeFileSync(runtimeInfoPath, JSON.stringify(runtimeInfo, null, 2), { mode: 0o600 });

  // Signal parent Electron launcher immediately
  process.stdout.write(`SANCTUM_DAEMON_READY ${JSON.stringify(runtimeInfo)}\n`);

  const shutdown = async () => {
    try {
      mcpManager.closeAll();
    } catch {
      // ignore
    }
    await server.stop().catch(() => undefined);
    secretsVault.destroy();
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[sanctum-daemon] Fatal startup error:', err);
  process.exit(1);
});
