import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DaemonServer } from './server.js';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { LmStudioProvider, LocalRuntimeRegistry, OllamaProvider } from '@sanctum/core/providers';
import { AgentHarness, RoomOrchestrator, ToolInfrastructureError } from '@sanctum/core/harness';
import {
  BuiltinLocalReader,
  CheckpointStore,
  createLocalSuperpowerTools,
  createSandboxAndBrowserTools,
  createWebReadTools,
  createWebSearchTool,
  DEFAULT_FIRECRAWL_LOCAL_URL,
  DEFAULT_NSN_URL,
  DEFAULT_SEARXNG_URL,
  DEFAULT_SONGE_URL,
  ensureNsnBridgeToken,
  FirecrawlLocalClient,
  HostFolderSandbox,
  HybridWebReader,
  NsnMemoryClient,
  PlanModeManager,
  RagVault,
  SearxngClient,
  SkillInstaller,
  SongeMemoryClient,
  WindowsRecycleBinAdapter,
} from '@sanctum/core/capabilities';
import {
  CompanionManager,
  detectContainerRuntime,
  DockerWslRuntime,
  LocalBrowserRuntime,
  PodmanWslRuntime,
  SshTunnelManager,
} from '@sanctum/core/computer';
import {
  AuditLog,
  BlindSecretInjector,
  EgressProxy,
  PairingManager,
  SecretScrubber,
  SecretsVault,
  WindowsDpapiCipher,
} from '@sanctum/core/security';
import {
  createListRoutinesTool,
  createRoutineTool,
  RoutineEngine,
  RoutineWebhookServer,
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
  const runtimeRegistry = new LocalRuntimeRegistry();
  runtimeRegistry.sync(repos.localRuntimes.list());
  const pairingManager = new PairingManager({ repos });
  const sshTunnelManager = new SshTunnelManager();
  const localBrowserRuntime = new LocalBrowserRuntime({ dataDir });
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

  const nsnMemoryClient = new NsnMemoryClient({
    baseUrl: () => repos.settings.getString('nsn_url', DEFAULT_NSN_URL),
    getToken: () => ensureNsnBridgeToken(dataDir),
  });

  const songeMemoryClient = new SongeMemoryClient({
    baseUrl: () => repos.settings.getString('songe_url', DEFAULT_SONGE_URL),
    triggerSleepFn: (mode) =>
      new Promise((resolve) => {
        execFile(
          'songe',
          ['sleep', '--now'],
          { timeout: 120_000, windowsHide: true },
          (err, stdout, stderr) => {
            resolve({
              ok: !err,
              layer: 'songe',
              mode,
              summary: err
                ? (stderr || err.message || 'Could not trigger Songe Dream.').trim()
                : (stdout || 'Songe Dream triggered.').trim(),
              detail: {},
            });
          },
        );
      }),
    forgetFn: () =>
      new Promise((resolve) => {
        execFile('songe', ['forget', '--yes'], { timeout: 30_000, windowsHide: true }, (err) =>
          resolve(!err),
        );
      }),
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
    runtimeRegistry,
    auditLog,
    containerRuntime: containerRuntimeRef.current,
    secretScrubber,
    tools: localTools,
    researchServices: {
      dataDir,
      search: (query, { limit, signal }) => searxngClient.search(query, { limit, signal }),
      read: (url, { signal }) => hybridWebReader.scrape(url, { signal }),
    },
    resolveMailSource: (botId) => connectorRegistry.gmail.createMailSourceForBot(botId),
    codingServices: {
      getGitDiff: (workingFolder, target, baseBranch) =>
        new Promise((resolve) => {
          const args =
            target === 'staged'
              ? ['diff', '--cached']
              : target === 'branch'
                ? ['diff', `${baseBranch || 'main'}...HEAD`]
                : ['diff'];
          execFile(
            'git',
            args,
            { cwd: workingFolder, timeout: 15_000, maxBuffer: 2_000_000 },
            (err, stdout) => resolve(err ? '' : stdout),
          );
        }),
    },
    connectorRegistry,
    checkpointStore,
    folderSandbox,
    nsnMemoryClient,
    songeMemoryClient,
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
  void harness.resumeInterruptedResearchJobs().catch(() => undefined);

  const routineEngine = new RoutineEngine({
    db,
    harness,
  });
  const roomOrchestrator = new RoomOrchestrator(harness);

  let webhookServer: RoutineWebhookServer | null = null;
  let webhookUrl: string | null = null;
  const rawWebhookPort = Number(process.env.SANCTUM_WEBHOOK_PORT ?? '0');
  if (Number.isInteger(rawWebhookPort) && rawWebhookPort >= 0 && rawWebhookPort <= 65535) {
    try {
      webhookServer = new RoutineWebhookServer(routineEngine);
      const whAddr = await webhookServer.start(rawWebhookPort);
      webhookUrl = whAddr.url;
    } catch {
      webhookServer = null;
    }
  }

  harness.registerTool(createRoutineTool(routineEngine, { powerId: 'routines' }));
  harness.registerTool(createListRoutinesTool(routineEngine, { powerId: 'routines' }));
  // Register non-computer-use tools (sandbox_run, web_search, web_read, web_crawl).
  // Browser/desktop computer-use tools are intentionally excluded.
  const nonComputerSandboxTools = sandboxAndBrowserTools.filter(
    (t) => t.powerId !== 'browser_control' && !t.name.startsWith('browser_') && t.name !== 'fill_secret',
  );
  for (const tool of [...nonComputerSandboxTools, webSearchTool, ...webReadTools]) {
    harness.registerTool(tool);
  }

  const bearerToken = crypto.randomBytes(32).toString('hex');
  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\sanctum-desktop-${process.pid}`
      : path.join(os.tmpdir(), `sanctum-desktop-${process.pid}.sock`);

  const rawHttpPort = Number(process.env.SANCTUM_PORT ?? '0');
  const httpPort =
    Number.isInteger(rawHttpPort) && rawHttpPort >= 0 && rawHttpPort <= 65535 ? rawHttpPort : 0;

  const skillInstaller = new SkillInstaller({
    repos,
    isOfflineMode: () => harness.isOfflineMode(),
  });

  const server = new DaemonServer({
    harness,
    bearerToken,
    pipePath,
    httpPort,
    containerRuntime: containerRuntimeRef.current,
    companionManager,
    routineEngine,
    secretsVault,
    connectorRegistry,
    mcpManager,
    skillInstaller,
    dataDir,
    installLedger,
    pairingManager,
    runtimeRegistry,
    roomOrchestrator,
    sshTunnelManager,
    localBrowserRuntime,
    webhookUrl,
    nsnMemoryClient,
    songeMemoryClient,
  });

  const addr = await server.start();
  const runtimeInfo = {
    pid: process.pid,
    pipePath: addr.pipePath,
    httpUrl: addr.httpUrl,
    webhookUrl,
    bearerToken: addr.bearerToken,
    startedAt: new Date().toISOString(),
  };

  const runtimeInfoPath = path.join(dataDir, 'runtime.json');
  fs.writeFileSync(runtimeInfoPath, JSON.stringify(runtimeInfo, null, 2), { mode: 0o600 });

  // Signal parent Electron launcher immediately
  process.stdout.write(`SANCTUM_DAEMON_READY ${JSON.stringify(runtimeInfo)}\n`);

  // Auto-start active memory layer services in the background (non-blocking)
  void (async () => {
    try {
      const defaults = repos.settings.getNewBotDefaults();
      const needed = new Set<string>();
      if (defaults.memoryLayer && defaults.memoryLayer !== 'sanctum') {
        needed.add(defaults.memoryLayer);
      }
      for (const b of repos.bots.list()) {
        if (b.memoryLayer && b.memoryLayer !== 'sanctum') {
          needed.add(b.memoryLayer);
        }
      }
      const jobs: Array<Promise<unknown>> = [];
      if (needed.has('songe')) jobs.push(companionManager.startCompanion('songe'));
      if (needed.has('neurosleepnet')) jobs.push(companionManager.startCompanion('neurosleepnet'));
      await Promise.allSettled(jobs);
    } catch {
      // Non-fatal: users can still start/retry from Settings > Memory Stack
    }
  })();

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
    sshTunnelManager.disconnectAll();
    companionManager.stopManagedMemoryServices();
    await localBrowserRuntime.closeAll().catch(() => undefined);
    if (webhookServer) {
      await webhookServer.stop().catch(() => undefined);
    }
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
