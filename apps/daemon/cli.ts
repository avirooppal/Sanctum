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
  createSandboxAndBrowserTools,
  createWebReadTools,
  createWebSearchTool,
  DEFAULT_FIRECRAWL_LOCAL_URL,
  DEFAULT_SEARXNG_URL,
  FirecrawlLocalClient,
  HostFolderSandbox,
  PlanModeManager,
  RagVault,
  SearxngClient,
  WindowsRecycleBinAdapter,
} from '@sanctum/core/capabilities';
import {
  detectContainerRuntime,
  DockerWslRuntime,
  PodmanWslRuntime,
} from '@sanctum/core/computer';
import {
  AuditLog,
  BlindSecretInjector,
  EgressProxy,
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

  const containerRuntimeRef: { current: IContainerRuntime | undefined } = { current: undefined };
  const egressProxyRef: { current: EgressProxy | undefined } = { current: undefined };

  const repos = new StorageRepositories(db);
  const folderSandbox = new HostFolderSandbox(repos);
  const checkpointStore = new CheckpointStore(dataDir);
  const planModeManager = new PlanModeManager(dataDir);
  const ragVault = new RagVault({ dataDir });
  const recycleBin = new WindowsRecycleBinAdapter();
  const blindSecretInjector = new BlindSecretInjector({
    vault: secretsVault,
    scrubber: secretScrubber,
    auditLog,
  });

  let harnessRef: AgentHarness | null = null;

  const searxngClient = new SearxngClient({
    baseUrl: () => repos.settings.getString('searxng_url', DEFAULT_SEARXNG_URL),
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
  });

  const firecrawlClient = new FirecrawlLocalClient({
    baseUrl: () => repos.settings.getString('firecrawl_local_url', DEFAULT_FIRECRAWL_LOCAL_URL),
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
  });

  const localTools = createLocalSuperpowerTools({
    repos,
    folderSandbox,
    checkpointStore,
    planModeManager,
    ragVault,
    recycleBin,
  });

  const sandboxAndBrowserTools = createSandboxAndBrowserTools({
    getContainerRuntime: () => containerRuntimeRef.current,
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
    blindSecretInjector,
  });

  const webSearchTool = createWebSearchTool(searxngClient);
  const webReadTools = createWebReadTools(firecrawlClient);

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
    containerRuntime: containerRuntimeRef.current,
    secretScrubber,
    tools: localTools,
    connectorRegistry,
    checkpointStore,
    folderSandbox,
    onOfflineModeChanged: (enabled) => {
      egressProxyRef.current?.setOfflineMode(enabled);
    },
    superpowerAvailabilityProvider: async () => {
      const [searxHealth, firecrawlHealth] = await Promise.all([
        searxngClient.probeHealth(),
        firecrawlClient.probeHealth(),
      ]);
      const hasContainer = Boolean(containerRuntimeRef.current);
      return {
        run_commands: {
          available: hasContainer,
          ...(hasContainer
            ? {}
            : { unavailableReason: 'Install Podman or start Docker Desktop in WSL2 to unlock.' }),
        },
        browser_control: {
          available: hasContainer,
          ...(hasContainer
            ? {}
            : { unavailableReason: 'Install Podman or start Docker Desktop in WSL2 to unlock.' }),
        },
        web_search: {
          available: searxHealth.available,
          ...(searxHealth.available ? {} : { unavailableReason: searxHealth.reason }),
        },
        web_read: {
          available: firecrawlHealth.available,
          ...(firecrawlHealth.available ? {} : { unavailableReason: firecrawlHealth.reason }),
        },
      };
    },
  });
  harnessRef = harness;

  const routineEngine = new RoutineEngine({
    db,
    harness,
  });

  harness.registerTool(createRoutineTool(routineEngine, { powerId: 'routines' }));
  harness.registerTool(createListRoutinesTool(routineEngine, { powerId: 'routines' }));
  for (const tool of [...sandboxAndBrowserTools, webSearchTool, ...webReadTools]) {
    harness.registerTool(tool);
  }

  const bearerToken = crypto.randomBytes(32).toString('hex');
  const pipePath = `\\\\.\\pipe\\sanctum-desktop-${process.pid}`;

  const server = new DaemonServer({
    harness,
    bearerToken,
    pipePath,
    httpPort: 0,
    containerRuntime: containerRuntimeRef.current,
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

  // Lazily probe WSL2 Podman/Docker without blocking daemon startup
  let shuttingDown = false;
  void (async () => {
    try {
      const detection = await detectContainerRuntime();
      if (shuttingDown || detection.preferred === 'none') {
        return;
      }
      const proxy = new EgressProxy({
        port: 0,
        ledgerPath: path.join(dataDir, 'egress_ledger.jsonl'),
        offlineMode: harness.isOfflineMode(),
        policy: { hostPort: addr.httpPort },
      });
      const proxyAddr = await proxy.start();
      if (shuttingDown) {
        await proxy.stop();
        return;
      }
      egressProxyRef.current = proxy;
      const runtime: IContainerRuntime =
        detection.preferred === 'podman'
          ? new PodmanWslRuntime({
              proxyUrl: proxyAddr.url,
              useWslWrapper: detection.podmanViaWsl,
            })
          : new DockerWslRuntime({
              proxyUrl: proxyAddr.url,
              useWslWrapper: detection.dockerViaWsl,
            });
      containerRuntimeRef.current = runtime;
      harness.setContainerRuntime(runtime);
      server.setContainerRuntime(runtime);
    } catch {
      // Leave containerRuntime undefined cleanly when WSL2/Podman/Docker is unavailable
    }
  })();

  const shutdown = async () => {
    shuttingDown = true;
    try {
      mcpManager.closeAll();
    } catch {
      // ignore
    }
    if (containerRuntimeRef.current) {
      await containerRuntimeRef.current.freezeAll().catch(() => undefined);
    }
    if (egressProxyRef.current) {
      await egressProxyRef.current.stop().catch(() => undefined);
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
