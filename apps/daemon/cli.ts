import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DaemonServer } from './server.js';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { LmStudioProvider, OllamaProvider } from '@sanctum/core/providers';
import { AgentHarness, ToolInfrastructureError } from '@sanctum/core/harness';
import {
  BuiltinLocalReader,
  CheckpointStore,
  createLocalSuperpowerTools,
  createSandboxAndBrowserTools,
  createWebReadTools,
  createWebSearchTool,
  DEFAULT_FIRECRAWL_LOCAL_URL,
  DEFAULT_SEARXNG_URL,
  FirecrawlLocalClient,
  HostFolderSandbox,
  HybridWebReader,
  PlanModeManager,
  RagVault,
  SearxngClient,
  SkillInstaller,
  WindowsRecycleBinAdapter,
} from '@sanctum/core/capabilities';
import {
  CompanionManager,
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
import {
  createDefaultInventoryEnvironment,
  ensureOwnershipMarker,
  initInstallLedger,
  InventoryScanner,
  migrateLegacyDataDir,
  reconcileOwnership,
  sanctumDataRoot,
} from '@sanctum/core/uninstall';
import type { IContainerRuntime, IModelProvider, ProviderId } from '@sanctum/contracts';

function resolveDataDir(): string {
  if (process.env.SANCTUM_DATA_DIR) {
    return path.resolve(process.env.SANCTUM_DATA_DIR);
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  // One-time consolidation `%APPDATA%\SanctumDesktop` -> `%APPDATA%\.sanctum`.
  // Best effort: a live legacy daemon blocks the move and the next start retries.
  migrateLegacyDataDir(appData);
  return sanctumDataRoot(appData);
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
  const installLedger = initInstallLedger({ dataDir });
  ensureOwnershipMarker(dataDir, { installId: installLedger.installId, kind: 'data_dir' });
  ensureOwnershipMarker(path.join(dataDir, 'bots'), {
    installId: installLedger.installId,
    kind: 'bots_dir',
  });
  try {
    installLedger.recordCreate({
      kind: 'directory',
      owner: 'sanctum',
      path: dataDir,
      verified: true,
      details: { role: 'data_dir' },
    });
  } catch {
    // The scanner reconciles the data folder even if the ledger is unwritable.
  }

  // One-time, read-only adoption scan after an upgrade. Never deletes anything.
  const reconcileMarker = path.join(dataDir, 'install-ledger-reconciled.json');
  if (!fs.existsSync(reconcileMarker)) {
    void (async () => {
      try {
        const scanner = new InventoryScanner({
          ledger: installLedger,
          env: createDefaultInventoryEnvironment({ dataDir }),
        });
        const inventory = await scanner.scan();
        const result = reconcileOwnership({ ledger: installLedger, inventory });
        fs.writeFileSync(
          reconcileMarker,
          `${JSON.stringify({ at: new Date().toISOString(), ...result })}\n`,
          { encoding: 'utf8', mode: 0o600 },
        );
      } catch {
        // Adoption is best effort; the next start retries because the marker is absent.
      }
    })();
  }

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
  const folderSandbox = new HostFolderSandbox(repos, { dataDir });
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
  const companionManager = new CompanionManager({ dataDir, ownership: installLedger });

  const searxngClient = new SearxngClient({
    baseUrl: () => repos.settings.getString('searxng_url', DEFAULT_SEARXNG_URL),
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
    ensureStarted: async () => {
      const status = await companionManager.startCompanion('searxng');
      return status.status === 'running';
    },
  });

  const firecrawlClient = new FirecrawlLocalClient({
    baseUrl: () => repos.settings.getString('firecrawl_local_url', DEFAULT_FIRECRAWL_LOCAL_URL),
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
    bearerToken: () => companionManager.getFirecrawlToken(),
  });

  const builtinLocalReader = new BuiltinLocalReader({
    isOfflineMode: () => harnessRef?.isOfflineMode() ?? false,
  });

  const hybridWebReader = new HybridWebReader({
    firecrawl: firecrawlClient,
    builtin: builtinLocalReader,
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
  const webReadTools = createWebReadTools(hybridWebReader);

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
      const webSearchAvailable =
        searxHealth.available || hasContainer || companionManager.hasDockerDesktopInstalled();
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
          available: webSearchAvailable,
          ...(webSearchAvailable ? {} : { unavailableReason: searxHealth.reason }),
        },
        web_read: {
          available: true,
          ...(firecrawlHealth.available
            ? {}
            : {
                unavailableReason:
                  'Using built-in local reader (start Firecrawl Local for enhanced JS extraction).',
              }),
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

  const skillInstaller = new SkillInstaller({
    repos,
    isOfflineMode: () => harness.isOfflineMode(),
  });

  const server = new DaemonServer({
    harness,
    bearerToken,
    pipePath,
    httpPort: 0,
    containerRuntime: containerRuntimeRef.current,
    companionManager,
    routineEngine,
    secretsVault,
    connectorRegistry,
    mcpManager,
    skillInstaller,
    dataDir,
    installLedger,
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
              ownership: installLedger,
            })
          : new DockerWslRuntime({
              proxyUrl: proxyAddr.url,
              useWslWrapper: detection.dockerViaWsl,
              ownership: installLedger,
              ensureEngineReady: async () => {
                const res = await companionManager.ensureDockerEngine();
                if (!res.ok) {
                  throw new ToolInfrastructureError(
                    'docker',
                    `Docker Desktop is not running: ${res.detail}`,
                  );
                }
              },
              ensureImageReady: async () => {
                const status = await companionManager.startCompanion('bot_image');
                if (status.status !== 'running') {
                  throw new ToolInfrastructureError(
                    'bot_image',
                    status.detail || 'Failed to build sandbox image sanctum-bot:latest.',
                  );
                }
              },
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
