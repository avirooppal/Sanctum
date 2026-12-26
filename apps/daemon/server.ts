import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  AppLockConfigureRequestSchema,
  AppLockUnlockRequestSchema,
  AutonomyLevelSchema,
  BotVoiceProviderSchema,
  ChatBackgroundSchema,
  ChatImageInputSchema,
  COMPANION_NAMES,
  CompanionNameSchema,
  MAX_IMAGES_PER_MESSAGE,
  IntegrationKindSchema,
  IntegrationProviderSchema,
  LocalRuntimeKindSchema,
  MemoryCategorySchema,
  MemoryLayerConfigSchema,
  MemoryLayerIdSchema,
  MemoryProvenanceSchema,
  parseMemoryLayerConfig,
  NewBotDefaultsSchema,
  PROTOCOL_VERSION,
  ProviderIdSchema,
  RoleIdSchema,
  ResearchRunOptionsSchema,
  InboxRunOptionsSchema,
  InboxItemFeedbackSchema,
  VoiceProfileSchema,
  CodeRunOptionsSchema,
  ReviewFindingStatusSchema,
  RoleSettingsSchema,
  getRoleProfile,
  RoutineTriggerTypeSchema,
  SecretKindSchema,
  SendPolicySchema,
  SshTunnelConfigSchema,
  SuperpowerIdSchema,
  SuperpowerModeSchema,
  ThreadExportRequestSchema,
  UninstallGroupIdSchema,
  UninstallModeSchema,
  WorkingFolderModeSchema,
  normalizeAutonomyLevel,
  type ChatBackground,
  type CompanionStatus,
  type ComputerSession,
  type ErrorCode,
  type IContainerRuntime,
  type OwnershipEventDraft,
  type ProtocolEvent,
  type UninstallGroupId,
} from '@sanctum/contracts';
import {
  formatSshCliCommand,
  type CompanionManager,
  type LocalBrowserRuntime,
  type SshTunnelManager,
} from '@sanctum/core/computer';
import {
  CHIEF_MEASURED_MODELS,
  DEFAULT_CHIEF_MIN_PARAMS_B,
  RoomOrchestrator,
  createDefaultInboxRoutineInput,
  type AgentHarness,
} from '@sanctum/core/harness';
import {
  AttachmentValidationError,
  buildMemoryLayerStatuses,
  DEFAULT_FIRECRAWL_LOCAL_URL,
  DEFAULT_SEARXNG_URL,
  MAX_ENABLED_SKILLS_PER_BOT,
  SkillInstaller,
  SkillInstallerError,
  SttSidecarAdapter,
  estimateSkillPromptTokens,
  extractDocumentText,
  isRichDocumentExtension,
  type CustomMemoryClient,
  type SkillPreview,
} from '@sanctum/core/capabilities';
import type { ConnectorRegistry, McpClientManager } from '@sanctum/core/connectors';
import {
  MOVE_IN_EXPORT_PROMPT,
  commitMoveInImport,
  parseMoveInExport,
  type MoveInPreview,
} from '@sanctum/core/importers';
import {
  assertLoopbackUrl,
  detectHardwareTopology,
  discoverLocalRuntimes,
  EncryptedRadixKvStore,
  estimateModelFit,
  GgufInspectError,
  inspectGgufFile,
  LocalRuntimeRegistry,
  LoopbackValidationError,
  ModelArtifactError,
  ModelArtifactManager,
} from '@sanctum/core/providers';
import type { RoutineEngine } from '@sanctum/core/routines';
import {
  AppLockError,
  AppLockService,
  PairingManager,
  SecretVaultError,
  type SecretsVault,
} from '@sanctum/core/security';
import {
  BackupError,
  MAX_BACKGROUND_IMAGE_BYTES,
  StorageError,
  eraseAllData,
  exportBackup,
  exportThreadContent,
  migrateSanctumData,
  readBackgroundImage,
  restoreBackup,
  saveBackgroundImage,
} from '@sanctum/core/storage';
import {
  InventoryScanner,
  applyPlan,
  buildPlan,
  buildUninstallPreview,
  createDefaultEngineEnvironment,
  createDefaultInventoryEnvironment,
  type InstallLedger,
} from '@sanctum/core/uninstall';

export type RequestChannel = 'trusted_pipe' | 'http_stream';

export interface DaemonServerOptions {
  readonly harness: AgentHarness;
  readonly containerRuntime?: IContainerRuntime;
  readonly companionManager?: CompanionManager;
  readonly routineEngine?: RoutineEngine;
  readonly secretsVault?: SecretsVault;
  readonly connectorRegistry?: ConnectorRegistry;
  readonly mcpManager?: McpClientManager;
  readonly skillInstaller?: SkillInstaller;
  readonly dataDir?: string;
  readonly httpPort?: number;
  readonly pipePath?: string;
  readonly bearerToken?: string;
  readonly installLedger?: InstallLedger;
  readonly inventoryScanner?: InventoryScanner;
  readonly pairingManager?: PairingManager;
  readonly runtimeRegistry?: LocalRuntimeRegistry;
  readonly roomOrchestrator?: RoomOrchestrator;
  readonly sshTunnelManager?: SshTunnelManager;
  readonly localBrowserRuntime?: LocalBrowserRuntime;
  readonly webhookUrl?: string | null;
  readonly customMemoryClient?: CustomMemoryClient;
  readonly sttAdapter?: SttSidecarAdapter;
  readonly windowsHelloAvailable?: boolean;
}

export interface DaemonServerAddress {
  readonly httpPort: number;
  readonly httpUrl: string;
  readonly pipePath: string;
  readonly bearerToken: string;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function isAllowedLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    if (endBracket === -1) return false;
    const hostPart = trimmed.slice(0, endBracket + 1);
    return ALLOWED_LOOPBACK_HOSTS.has(hostPart);
  }
  const hostPart = trimmed.split(':', 1)[0] ?? '';
  return ALLOWED_LOOPBACK_HOSTS.has(hostPart);
}

function isAllowedLoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser clients omit Origin
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new StorageError('validation_error', `Request body exceeds ${maxBytes} byte limit.`);
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const maxBytes = 2 * 1024 * 1024; // 2 MiB body cap
  const raw = (await readRawBody(req, maxBytes)).toString('utf8').trim();
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StorageError('validation_error', 'Malformed JSON request body.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StorageError('validation_error', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

const DEFAULT_CHAT_BACKGROUND: ChatBackground = {
  kind: 'none',
  presetId: null,
  imageFilename: null,
  dim: 0,
};

const BACKGROUND_FILENAME_RE = /^[a-f0-9]{64}\.(png|jpg|jpeg|webp)$/;

function parseBackgroundInput(raw: unknown): ChatBackground {
  const parsed = ChatBackgroundSchema.safeParse(raw);
  if (!parsed.success) {
    throw new StorageError('validation_error', 'Invalid chat background configuration.');
  }
  if (parsed.data.kind === 'image') {
    const filename = parsed.data.imageFilename ?? '';
    if (!BACKGROUND_FILENAME_RE.test(filename)) {
      throw new StorageError('validation_error', 'Invalid background image filename.');
    }
  }
  return parsed.data;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendError(
  res: http.ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): void {
  sendJson(res, status, {
    code,
    message,
    ...(details ? { details } : {}),
  });
}

function isValidWorkspaceSlot(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

function defaultPipePath(): string {
  const suffix = crypto.randomBytes(6).toString('hex');
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\sanctum-desktop-${process.pid}-${suffix}`;
  }
  return path.join(os.tmpdir(), `sanctum-desktop-${process.pid}-${suffix}.sock`);
}

function requireTrustedChannel(
  channel: RequestChannel,
  res: http.ServerResponse,
  action: string,
): boolean {
  if (channel === 'trusted_pipe') return true;
  sendError(
    res,
    403,
    'trusted_channel_required',
    `Action "${action}" requires the trusted Named Pipe channel.`,
  );
  return false;
}

/**
 * Sanctum Desktop Protocol v1 Daemon Server.
 * Exposes:
 *  - Trusted Channel: User-ACL Windows Named Pipe (approvals, autonomy elevation, stop-all, secrets, offline toggle)
 *  - Stream Channel:  Loopback `127.0.0.1:<port>` HTTP + SSE with Bearer auth and strict Host/Origin checks
 */
export class DaemonServer {
  private readonly harness: AgentHarness;
  private containerRuntime?: IContainerRuntime;
  private companionManager?: CompanionManager;
  private readonly routineEngine?: RoutineEngine;
  private readonly secretsVault?: SecretsVault;
  private readonly connectorRegistry?: ConnectorRegistry;
  private readonly mcpManager?: McpClientManager;
  private readonly skillInstaller: SkillInstaller;
  private readonly dataDir?: string;
  private readonly installLedger?: InstallLedger;
  private readonly inventoryScanner?: InventoryScanner;
  private readonly requestedHttpPort: number;
  private readonly pipePath: string;
  private readonly bearerToken: string;
  private readonly pairingManager: PairingManager;
  private readonly runtimeRegistry: LocalRuntimeRegistry;
  private readonly roomOrchestrator: RoomOrchestrator;
  private readonly sshTunnelManager?: SshTunnelManager;
  private readonly localBrowserRuntime?: LocalBrowserRuntime;
  private readonly webhookUrl: string | null;
  private readonly customMemoryClient?: CustomMemoryClient;
  private readonly sttAdapter?: SttSidecarAdapter;
  private readonly appLock: AppLockService;
  private modelArtifactManager: ModelArtifactManager | null = null;
  private radixKvStore: EncryptedRadixKvStore | null = null;
  private cachedTopologyPromise: Promise<Awaited<ReturnType<typeof detectHardwareTopology>> | null> | null = null;

  private httpServer: http.Server | null = null;
  private pipeServer: http.Server | null = null;
  private boundHttpPort = 0;
  private readonly sseResponses = new Set<http.ServerResponse>();
  private readonly computerSessions = new Map<string, ComputerSession>();

  constructor(options: DaemonServerOptions) {
    this.harness = options.harness;
    this.containerRuntime = options.containerRuntime;
    this.companionManager = options.companionManager;
    this.routineEngine = options.routineEngine;
    this.secretsVault = options.secretsVault;
    this.connectorRegistry = options.connectorRegistry;
    this.mcpManager = options.mcpManager;
    this.skillInstaller =
      options.skillInstaller ??
      new SkillInstaller({
        repos: options.harness.repos,
        isOfflineMode: () => options.harness.isOfflineMode(),
      });
    this.dataDir = options.dataDir;
    this.installLedger = options.installLedger;
    this.inventoryScanner = options.inventoryScanner;
    this.requestedHttpPort = options.httpPort ?? 0;
    this.pipePath = options.pipePath ?? defaultPipePath();
    this.bearerToken = options.bearerToken ?? crypto.randomBytes(32).toString('hex');
    this.pairingManager = options.pairingManager ?? new PairingManager({ repos: options.harness.repos });
    this.runtimeRegistry = options.runtimeRegistry ?? new LocalRuntimeRegistry();
    this.roomOrchestrator = options.roomOrchestrator ?? new RoomOrchestrator(options.harness);
    this.sshTunnelManager = options.sshTunnelManager;
    this.localBrowserRuntime = options.localBrowserRuntime;
    this.webhookUrl = options.webhookUrl ?? null;
    this.customMemoryClient = options.customMemoryClient;
    this.sttAdapter = options.sttAdapter;
    this.appLock = new AppLockService({
      v24: options.harness.repos.v24,
      windowsHelloAvailable: options.windowsHelloAvailable,
      onLockStateChanged: (locked) => {
        if (locked) {
          for (const sseRes of this.sseResponses) {
            try {
              sseRes.end();
            } catch {
              // ignore
            }
          }
          this.sseResponses.clear();
        }
      },
    });
  }

  public setContainerRuntime(runtime: IContainerRuntime | undefined): void {
    this.containerRuntime = runtime;
  }

  private getModelArtifactManager(): ModelArtifactManager {
    if (!this.modelArtifactManager) {
      const dir = this.dataDir ?? path.join(os.tmpdir(), 'sanctum-cortex-data');
      this.modelArtifactManager = new ModelArtifactManager({
        dataDir: dir,
        isOfflineMode: () => this.harness.isOfflineMode(),
        ownershipRecorder: this.installLedger ?? null,
      });
    }
    return this.modelArtifactManager;
  }

  private getRadixKvStore(): EncryptedRadixKvStore {
    if (!this.radixKvStore) {
      const dir = this.dataDir ?? path.join(os.tmpdir(), 'sanctum-cortex-data');
      this.radixKvStore = new EncryptedRadixKvStore({
        dataDir: dir,
        ownershipRecorder: this.installLedger ?? null,
      });
    }
    return this.radixKvStore;
  }

  private getHardwareTopology(): Promise<Awaited<ReturnType<typeof detectHardwareTopology>> | null> {
    if (!this.cachedTopologyPromise) {
      this.cachedTopologyPromise = detectHardwareTopology().catch(() => null);
    }
    return this.cachedTopologyPromise;
  }

  public setCompanionManager(manager: CompanionManager | undefined): void {
    this.companionManager = manager;
  }

  public async start(): Promise<DaemonServerAddress> {
    if (this.httpServer || this.pipeServer) {
      return {
        httpPort: this.boundHttpPort,
        httpUrl: `http://127.0.0.1:${this.boundHttpPort}`,
        pipePath: this.pipePath,
        bearerToken: this.bearerToken,
      };
    }

    // On Unix, clean up stale socket file if it exists
    if (process.platform !== 'win32' && fs.existsSync(this.pipePath)) {
      fs.unlinkSync(this.pipePath);
    }

    this.httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res, 'http_stream');
    });

    this.pipeServer = http.createServer((req, res) => {
      void this.handleRequest(req, res, 'trusted_pipe');
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once('error', reject);
      this.httpServer!.listen(this.requestedHttpPort, '127.0.0.1', () => {
        this.httpServer!.removeListener('error', reject);
        const addr = this.httpServer!.address() as AddressInfo;
        this.boundHttpPort = addr.port;
        resolve();
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.pipeServer!.once('error', reject);
      this.pipeServer!.listen(this.pipePath, () => {
        this.pipeServer!.removeListener('error', reject);
        resolve();
      });
    });

    return {
      httpPort: this.boundHttpPort,
      httpUrl: `http://127.0.0.1:${this.boundHttpPort}`,
      pipePath: this.pipePath,
      bearerToken: this.bearerToken,
    };
  }

  public async stop(): Promise<void> {
    this.appLock.dispose();
    for (const res of this.sseResponses) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseResponses.clear();

    const closeServer = (srv: http.Server | null): Promise<void> =>
      srv
        ? new Promise((resolve) => {
            srv.close(() => resolve());
          })
        : Promise.resolve();

    await Promise.all([closeServer(this.httpServer), closeServer(this.pipeServer)]);
    this.httpServer = null;
    this.pipeServer = null;

    if (process.platform !== 'win32' && fs.existsSync(this.pipePath)) {
      try {
        fs.unlinkSync(this.pipePath);
      } catch {
        // ignore
      }
    }
  }

  private recordLedger(draft: Omit<OwnershipEventDraft, 'installId'>): void {
    if (!this.installLedger) return;
    try {
      this.installLedger.recordOwnership({
        ...draft,
        installId: this.installLedger.installId,
      });
    } catch {
      // Ownership bookkeeping must never block the user action.
    }
  }

  private getInventoryScanner(): InventoryScanner {
    if (this.inventoryScanner) return this.inventoryScanner;
    return new InventoryScanner({
      ledger: this.installLedger ?? null,
      env: createDefaultInventoryEnvironment({
        dataDir: this.dataDir,
      }),
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    channel: RequestChannel,
  ): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      // 1. Stream-channel security checks (Host, Origin, Bearer)
      if (channel === 'http_stream') {
        if (!isAllowedLoopbackHostHeader(req.headers.host)) {
          sendError(res, 403, 'forbidden', 'Non-loopback Host header rejected.');
          return;
        }
        if (!isAllowedLoopbackOrigin(req.headers.origin)) {
          sendError(res, 403, 'forbidden', 'Non-loopback Origin header rejected.');
          return;
        }
        const isPublicPairExchange = method === 'POST' && pathname === '/v1/auth/pair';
        if (!isPublicPairExchange) {
          const auth = req.headers.authorization ?? '';
          const expected = `Bearer ${this.bearerToken}`;
          const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
          const validPrimary = timingSafeStringEqual(auth, expected);
          const validPaired = !validPrimary && token ? this.pairingManager.validateToken(token) !== null : false;
          if (!validPrimary && !validPaired) {
            sendError(res, 401, 'unauthorized', 'Valid Bearer token required.');
            return;
          }
        }
      }

      // --- Health ---
      if (method === 'GET' && pathname === '/v1/health') {
        sendJson(res, 200, {
          ok: true,
          app: 'sanctum',
          protocolVersion: PROTOCOL_VERSION,
          channel,
          offlineMode: this.harness.isOfflineMode(),
          locked: this.appLock.isLocked(),
          webhookUrl: this.webhookUrl,
          runtimesCount: this.harness.repos.localRuntimes.list().length,
        });
        return;
      }

      // --- Daemon-Enforced App Lock (REQ-060) ---
      if (method === 'GET' && pathname === '/v1/lock/status') {
        sendJson(res, 200, { status: this.appLock.getStatus() });
        return;
      }

      if (method === 'POST' && pathname === '/v1/lock/hello-challenge') {
        if (!requireTrustedChannel(channel, res, 'lock.hello_challenge')) return;
        sendJson(res, 200, this.appLock.issueWindowsHelloChallenge());
        return;
      }

      if (method === 'POST' && pathname === '/v1/lock/unlock') {
        if (!requireTrustedChannel(channel, res, 'lock.unlock')) return;
        const body = await readJsonBody(req);
        const parsed = AppLockUnlockRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid unlock request.');
          return;
        }
        const status = this.appLock.unlock(parsed.data);
        sendJson(res, 200, { status });
        return;
      }

      if (this.appLock.isLocked()) {
        sendError(res, 423, 'app_locked', 'Sanctum is locked. Unlock over trusted channel first.');
        return;
      }
      this.appLock.touchActivity();

      if (method === 'PUT' && pathname === '/v1/lock/config') {
        if (!requireTrustedChannel(channel, res, 'lock.configure')) return;
        const body = await readJsonBody(req);
        const parsed = AppLockConfigureRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid App Lock configuration.');
          return;
        }
        const status = this.appLock.configure(parsed.data);
        sendJson(res, 200, { status });
        return;
      }

      if (method === 'POST' && pathname === '/v1/lock/lock') {
        if (!requireTrustedChannel(channel, res, 'lock.lock')) return;
        const status = this.appLock.lock('manual');
        sendJson(res, 200, { status });
        return;
      }

      // --- Inline Loopback Voice Transcribe (REQ-061) ---
      if (method === 'POST' && pathname === '/v1/voice/transcribe') {
        const body = await readJsonBody(req);
        const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
        if (!audioBase64) {
          sendError(res, 400, 'validation_error', 'Field "audioBase64" is required.');
          return;
        }
        if (audioBase64.length > 14_000_000) {
          sendError(res, 400, 'validation_error', 'Audio payload exceeds 10 MB limit.');
          return;
        }
        const mimeType = typeof body.mimeType === 'string' ? body.mimeType : 'audio/webm';
        const language = typeof body.language === 'string' ? body.language : undefined;
        let adapter = this.sttAdapter;
        if (!adapter) {
          const sttUrlSetting = this.harness.repos.settings.get('voice.stt_url')?.valueJson;
          let sttUrl = '';
          if (sttUrlSetting) {
            try {
              const parsed = JSON.parse(sttUrlSetting) as unknown;
              if (typeof parsed === 'string') sttUrl = parsed.trim();
            } catch {
              sttUrl = sttUrlSetting.trim();
            }
          }
          if (sttUrl) {
            adapter = new SttSidecarAdapter({ baseUrl: sttUrl });
          }
        }
        if (!adapter) {
          sendError(
            res,
            503,
            'provider_unavailable',
            'Local speech-to-text sidecar is not configured. Configure a local whisper.cpp / STT URL in Settings.',
          );
          return;
        }
        const result = await adapter.transcribe({ audioBase64, mimeType, language });
        sendJson(res, 200, result);
        return;
      }

      // --- Universal Local Runtimes ---
      if (method === 'GET' && pathname === '/v1/runtimes') {
        sendJson(res, 200, { runtimes: this.harness.repos.localRuntimes.list() });
        return;
      }

      if (method === 'POST' && pathname === '/v1/runtimes/discover') {
        const registered = this.harness.repos.localRuntimes.list();
        const sshTunnels = this.sshTunnelManager
          ? this.harness.repos.sshTunnels
              .list()
              .filter((t) => this.sshTunnelManager!.getStatus(t).state === 'connected')
              .map((t) => ({ name: t.name, localPort: t.localPort }))
          : [];
        const discovered = await discoverLocalRuntimes({
          customRuntimes: registered,
          sshTunnelLocalPorts: sshTunnels,
        });
        sendJson(res, 200, { discovered, runtimes: registered });
        return;
      }

      if (method === 'PUT' && pathname === '/v1/runtimes') {
        if (!requireTrustedChannel(channel, res, 'runtimes.upsert')) return;
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
        const kindParsed = LocalRuntimeKindSchema.safeParse(body.kind ?? 'openai-compatible');
        if (!name || !baseUrl || !kindParsed.success) {
          sendError(res, 400, 'validation_error', 'Valid runtime name, kind, and loopback baseUrl are required.');
          return;
        }
        assertLoopbackUrl(baseUrl);
        const saved = this.harness.repos.localRuntimes.upsert({
          id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined,
          name,
          kind: kindParsed.data,
          baseUrl,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
          isAutoDiscovered: body.isAutoDiscovered === true,
          defaultModelId: typeof body.defaultModelId === 'string' ? body.defaultModelId : null,
        });
        this.runtimeRegistry.sync(this.harness.repos.localRuntimes.list());
        sendJson(res, 200, { runtime: saved });
        return;
      }

      const runtimeDeleteMatch = pathname.match(/^\/v1\/runtimes\/([^/]+)$/);
      if (method === 'DELETE' && runtimeDeleteMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'runtimes.delete')) return;
        const runtimeId = decodeURIComponent(runtimeDeleteMatch[1]);
        const deleted = this.harness.repos.localRuntimes.delete(runtimeId);
        if (!deleted) {
          sendError(res, 404, 'not_found', `Runtime ${runtimeId} not found.`);
          return;
        }
        this.runtimeRegistry.sync(this.harness.repos.localRuntimes.list());
        sendJson(res, 200, { ok: true });
        return;
      }

      // --- Client Pairing (5-min single-use codes -> 30-day sessions) ---
      if (method === 'POST' && pathname === '/v1/auth/pair-code') {
        if (!requireTrustedChannel(channel, res, 'auth.pair_code')) return;
        const body = await readJsonBody(req);
        const label = typeof body.label === 'string' ? body.label : 'Paired client';
        const info = this.pairingManager.generateCode(label);
        sendJson(res, 201, { pairing: info });
        return;
      }

      if (method === 'POST' && pathname === '/v1/auth/pair') {
        const body = await readJsonBody(req);
        const code = typeof body.code === 'string' ? body.code : '';
        const label = typeof body.label === 'string' ? body.label : undefined;
        const clientKey = req.socket.remoteAddress || 'loopback';
        const result = this.pairingManager.exchangeCode(code, label, clientKey);
        if (!result.ok) {
          const status =
            result.code === 'pairing_rate_limited'
              ? 429
              : result.code === 'validation_error'
                ? 400
                : 401;
          sendError(res, status, result.code, result.message);
          return;
        }
        sendJson(res, 200, { token: result.token, session: result.session });
        return;
      }

      if (method === 'GET' && pathname === '/v1/auth/sessions') {
        sendJson(res, 200, { sessions: this.pairingManager.listSessions() });
        return;
      }

      const sessionDeleteMatch = pathname.match(/^\/v1\/auth\/sessions\/([^/]+)$/);
      if (method === 'DELETE' && sessionDeleteMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'auth.session_revoke')) return;
        const sessionId = decodeURIComponent(sessionDeleteMatch[1]);
        const revoked = this.pairingManager.revokeSession(sessionId);
        if (!revoked) {
          sendError(res, 404, 'not_found', `Session ${sessionId} not found or already revoked.`);
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // --- SSH-Only Remote Server Tunnels ---
      if (method === 'GET' && pathname === '/v1/ssh-tunnels') {
        const tunnels = this.harness.repos.sshTunnels.list();
        const statuses = this.sshTunnelManager
          ? this.sshTunnelManager.listStatuses(tunnels)
          : tunnels.map((t) => ({
              id: t.id,
              state: 'disconnected' as const,
              pid: null,
              localUrl: `http://127.0.0.1:${t.localPort}`,
              remoteHealthy: false,
              error: null,
              updatedAt: t.updatedAt,
            }));
        const commands = Object.fromEntries(tunnels.map((t) => [t.id, formatSshCliCommand(t)]));
        sendJson(res, 200, { tunnels, statuses, commands });
        return;
      }

      if (method === 'POST' && pathname === '/v1/ssh-tunnels') {
        if (!requireTrustedChannel(channel, res, 'ssh_tunnels.create')) return;
        const body = await readJsonBody(req);
        const parsed = SshTunnelConfigSchema.omit({
          id: true,
          createdAt: true,
          updatedAt: true,
        }).safeParse(body);
        if (!parsed.success) {
          sendError(res, 400, 'validation_error', 'Valid SSH tunnel host, user, and ports are required.');
          return;
        }
        const tunnel = this.harness.repos.sshTunnels.create(parsed.data);
        sendJson(res, 201, { tunnel, command: formatSshCliCommand(tunnel) });
        return;
      }

      const sshTunnelActionMatch = pathname.match(
        /^\/v1\/ssh-tunnels\/([^/]+)\/(connect|disconnect)$/,
      );
      if (method === 'POST' && sshTunnelActionMatch?.[1] && sshTunnelActionMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, `ssh_tunnels.${sshTunnelActionMatch[2]}`)) return;
        const tunnelId = decodeURIComponent(sshTunnelActionMatch[1]);
        const config = this.harness.repos.sshTunnels.getById(tunnelId);
        if (!config) {
          sendError(res, 404, 'not_found', `SSH tunnel ${tunnelId} not found.`);
          return;
        }
        if (!this.sshTunnelManager) {
          sendError(res, 503, 'provider_unavailable', 'SSH tunnel manager is not configured.');
          return;
        }
        const status =
          sshTunnelActionMatch[2] === 'connect'
            ? await this.sshTunnelManager.connect(config)
            : this.sshTunnelManager.disconnect(config.id);
        sendJson(res, 200, { status });
        return;
      }

      const sshTunnelItemMatch = pathname.match(/^\/v1\/ssh-tunnels\/([^/]+)$/);
      if (method === 'DELETE' && sshTunnelItemMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'ssh_tunnels.delete')) return;
        const tunnelId = decodeURIComponent(sshTunnelItemMatch[1]);
        this.sshTunnelManager?.disconnect(tunnelId);
        const deleted = this.harness.repos.sshTunnels.delete(tunnelId);
        if (!deleted) {
          sendError(res, 404, 'not_found', `SSH tunnel ${tunnelId} not found.`);
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // --- Multi-Bot Rooms ---
      if (method === 'GET' && pathname === '/v1/rooms') {
        sendJson(res, 200, { rooms: this.roomOrchestrator.listRooms() });
        return;
      }

      if (method === 'POST' && pathname === '/v1/rooms') {
        if (!requireTrustedChannel(channel, res, 'rooms.create')) return;
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' ? body.title : '';
        const participantBotIds = Array.isArray(body.participantBotIds)
          ? body.participantBotIds.filter((x): x is string => typeof x === 'string')
          : [];
        const room = this.roomOrchestrator.createRoom({ title, participantBotIds });
        sendJson(res, 201, { room });
        return;
      }

      const roomMessagesMatch = pathname.match(/^\/v1\/rooms\/([^/]+)\/messages$/);
      if (method === 'POST' && roomMessagesMatch?.[1]) {
        const roomId = decodeURIComponent(roomMessagesMatch[1]);
        const body = await readJsonBody(req);
        const contentMd = typeof body.contentMd === 'string' ? body.contentMd : '';
        const result = await this.roomOrchestrator.dispatchRoomMessage(roomId, contentMd);
        sendJson(res, 202, { message: result.userMessage, runs: result.runs });
        return;
      }

      const roomItemMatch = pathname.match(/^\/v1\/rooms\/([^/]+)$/);
      if (roomItemMatch?.[1]) {
        const roomId = decodeURIComponent(roomItemMatch[1]);
        if (method === 'PATCH') {
          if (!requireTrustedChannel(channel, res, 'rooms.update')) return;
          const body = await readJsonBody(req);
          const updated = this.roomOrchestrator.updateRoom(roomId, {
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(Array.isArray(body.participantBotIds)
              ? {
                  participantBotIds: body.participantBotIds.filter(
                    (x): x is string => typeof x === 'string',
                  ),
                }
              : {}),
          });
          if (!updated) {
            sendError(res, 404, 'not_found', `Room ${roomId} not found.`);
            return;
          }
          sendJson(res, 200, { room: updated });
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'rooms.delete')) return;
          const deleted = await this.roomOrchestrator.deleteRoom(roomId);
          if (!deleted) {
            sendError(res, 404, 'not_found', `Room ${roomId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // --- Uninstall Inventory (Trusted Channel ONLY; read-only) ---
      if (
        method === 'GET' &&
        (pathname === '/v1/uninstall/inventory' || pathname === '/v1/uninstall/preview')
      ) {
        if (!requireTrustedChannel(channel, res, 'uninstall.inventory')) return;
        const scanner = this.getInventoryScanner();
        const inventory = await scanner.scan();
        if (pathname === '/v1/uninstall/inventory') {
          sendJson(res, 200, { inventory });
          return;
        }
        const requestedMode = url.searchParams.get('mode');
        const mode =
          requestedMode === 'keep_data' || requestedMode === 'data_only'
            ? requestedMode
            : 'delete_all';
        sendJson(res, 200, { preview: buildUninstallPreview(inventory, mode) });
        return;
      }

      // --- Uninstall Apply (Trusted Channel ONLY) ---
      // Settings > Advanced "data_only" removal: the app stays installed, so
      // the engine runs WITHOUT the shutdown sequence (shutdown: false) and
      // only removes data/containers/caches. An optional encrypted backup is
      // exported first through the same path as /v1/backup/export.
      if (method === 'POST' && pathname === '/v1/uninstall/apply') {
        if (!requireTrustedChannel(channel, res, 'uninstall.apply')) return;
        const body = await readJsonBody(req);

        const modeParsed = UninstallModeSchema.safeParse(body.mode ?? 'data_only');
        if (!modeParsed.success) {
          sendError(
            res,
            400,
            'validation_error',
            'Field "mode" must be one of: delete_all, keep_data, data_only.',
          );
          return;
        }
        const mode = modeParsed.data;

        let selectedGroups: UninstallGroupId[] | undefined;
        if (body.groups !== undefined) {
          if (!Array.isArray(body.groups)) {
            sendError(res, 400, 'validation_error', 'Field "groups" must be an array of group ids.');
            return;
          }
          const parsedGroups: UninstallGroupId[] = [];
          for (const raw of body.groups) {
            const group = UninstallGroupIdSchema.safeParse(raw);
            if (!group.success) {
              sendError(
                res,
                400,
                'validation_error',
                `Unknown uninstall group: ${String(raw)}.`,
              );
              return;
            }
            parsedGroups.push(group.data);
          }
          selectedGroups = parsedGroups;
        }

        const dataDir =
          typeof body.dataDir === 'string' && body.dataDir.trim()
            ? body.dataDir.trim()
            : this.dataDir;

        // Optional pre-removal backup (reuses the existing backup export path).
        let backup: { outputPath: string; bytesWritten: number } | undefined;
        if (body.backup !== undefined && body.backup !== null) {
          if (typeof body.backup !== 'object' || Array.isArray(body.backup)) {
            sendError(res, 400, 'validation_error', 'Field "backup" must be an object.');
            return;
          }
          const backupInput = body.backup as Record<string, unknown>;
          const outputPath =
            typeof backupInput.outputPath === 'string' ? backupInput.outputPath.trim() : '';
          const password = typeof backupInput.password === 'string' ? backupInput.password : '';
          if (!dataDir || !outputPath || !password) {
            sendError(
              res,
              400,
              'validation_error',
              'backup requires dataDir, outputPath, and password (>= 12 chars).',
            );
            return;
          }
          const exported = await exportBackup({
            dataDir,
            outputPath,
            password,
            includeSecrets: backupInput.includeSecrets === true,
            db: this.harness.repos.db,
          });
          backup = { outputPath: exported.outputPath, bytesWritten: exported.bytesWritten };
          this.recordLedger({
            action: 'create',
            kind: 'backup_export',
            owner: 'user',
            path: exported.outputPath,
            bytes: exported.bytesWritten,
            verified: true,
            details: {
              includeSecrets: backupInput.includeSecrets === true,
              source: 'uninstall.apply',
            },
          });
        }

        const scanner = this.getInventoryScanner();
        const inventory = await scanner.scan();
        const engineEnv = createDefaultEngineEnvironment({ dataDir });
        const plan = buildPlan(inventory, {
          mode,
          ...(selectedGroups ? { selectedGroups } : {}),
          ledger: this.installLedger ?? null,
          env: engineEnv,
        });
        const result = await applyPlan(plan, {
          env: engineEnv,
          // The app stays installed in data_only mode: no process shutdown,
          // no container teardown of the daemon itself.
          shutdown: false,
          ...(typeof body.resultPath === 'string' && body.resultPath.trim()
            ? { resultPath: body.resultPath.trim() }
            : {}),
        });

        sendJson(res, 200, { result, ...(backup ? { backup } : {}) });
        return;
      }

      // --- Global Stop (Trusted Channel ONLY) ---
      if (method === 'POST' && pathname === '/v1/control/stop-all') {
        if (!requireTrustedChannel(channel, res, 'stop-all')) return;
        const result = await this.harness.stopAll('user_global_stop');
        sendJson(res, 200, {
          ok: true,
          reason: 'user_global_stop',
          ...result,
        });
        return;
      }

      // --- Offline Toggle (Trusted Channel ONLY) ---
      if (method === 'PUT' && pathname === '/v1/settings/offline') {
        if (!requireTrustedChannel(channel, res, 'settings.offline')) return;
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendError(res, 400, 'validation_error', 'Field "enabled" (boolean) is required.');
          return;
        }
        this.harness.setOfflineMode(body.enabled);
        sendJson(res, 200, { ok: true, offlineMode: body.enabled });
        return;
      }

      // --- v1.4 Settings > Bots Defaults ---
      if (pathname === '/v1/settings/bot-defaults') {
        if (method === 'GET') {
          const defaults = this.harness.repos.settings.getNewBotDefaults();
          sendJson(res, 200, { defaults });
          return;
        }
        if (method === 'PUT') {
          if (!requireTrustedChannel(channel, res, 'settings.bot_defaults')) return;
          const body = await readJsonBody(req);
          const partialParsed = NewBotDefaultsSchema.partial().safeParse(body);
          if (!partialParsed.success) {
            sendError(
              res,
              400,
              'validation_error',
              `Invalid bot defaults: ${partialParsed.error.issues.map((i) => i.message).join('; ')}`,
            );
            return;
          }
          const defaults = this.harness.repos.settings.setNewBotDefaults(partialParsed.data);
          sendJson(res, 200, { defaults });
          return;
        }
      }

      // --- Web Tools Settings (SearXNG & Firecrawl Local Loopback URLs) ---
      if (pathname === '/v1/settings/web-tools') {
        if (method === 'GET') {
          const searxngUrl = this.harness.repos.settings.getString(
            'searxng_url',
            DEFAULT_SEARXNG_URL,
          );
          const firecrawlLocalUrl = this.harness.repos.settings.getString(
            'firecrawl_local_url',
            DEFAULT_FIRECRAWL_LOCAL_URL,
          );
          sendJson(res, 200, { searxngUrl, firecrawlLocalUrl });
          return;
        }
        if (method === 'PUT') {
          if (!requireTrustedChannel(channel, res, 'settings.web_tools.update')) return;
          const body = await readJsonBody(req);
          let validatedSearxng: string | undefined;
          let validatedFirecrawl: string | undefined;
          if (body.searxngUrl !== undefined) {
            if (typeof body.searxngUrl !== 'string') {
              sendError(res, 400, 'validation_error', 'Field "searxngUrl" must be a string.');
              return;
            }
            validatedSearxng = assertLoopbackUrl(body.searxngUrl)
              .toString()
              .replace(/\/+$/, '');
          }
          if (body.firecrawlLocalUrl !== undefined) {
            if (typeof body.firecrawlLocalUrl !== 'string') {
              sendError(
                res,
                400,
                'validation_error',
                'Field "firecrawlLocalUrl" must be a string.',
              );
              return;
            }
            validatedFirecrawl = assertLoopbackUrl(body.firecrawlLocalUrl)
              .toString()
              .replace(/\/+$/, '');
          }
          if (validatedSearxng !== undefined) {
            this.harness.repos.settings.set('searxng_url', validatedSearxng);
          }
          if (validatedFirecrawl !== undefined) {
            this.harness.repos.settings.set('firecrawl_local_url', validatedFirecrawl);
          }
          const searxngUrl = this.harness.repos.settings.getString(
            'searxng_url',
            DEFAULT_SEARXNG_URL,
          );
          const firecrawlLocalUrl = this.harness.repos.settings.getString(
            'firecrawl_local_url',
            DEFAULT_FIRECRAWL_LOCAL_URL,
          );
          this.harness.auditLog.append('web_tools_settings_updated', {
            searxngUrl,
            firecrawlLocalUrl,
          });
          sendJson(res, 200, { searxngUrl, firecrawlLocalUrl });
          return;
        }
      }

      // --- Chat Backgrounds (Global, Per-Bot & Local Image Storage) ---
      if (pathname === '/v1/settings/background') {
        if (method === 'GET') {
          const setting = this.harness.repos.settings.get('chat_background_global');
          let background: ChatBackground = DEFAULT_CHAT_BACKGROUND;
          if (setting) {
            try {
              const parsed = ChatBackgroundSchema.safeParse(JSON.parse(setting.valueJson));
              if (parsed.success) background = parsed.data;
            } catch {
              // ignore malformed setting and fall back to default
            }
          }
          sendJson(res, 200, { background });
          return;
        }
        if (method === 'PUT') {
          if (!requireTrustedChannel(channel, res, 'settings.background.update')) return;
          const body = await readJsonBody(req);
          const candidate = body.background !== undefined ? body.background : body;
          const background = parseBackgroundInput(candidate);
          this.harness.repos.settings.set('chat_background_global', background);
          sendJson(res, 200, { background });
          return;
        }
      }

      if (method === 'POST' && pathname === '/v1/backgrounds/upload') {
        if (!requireTrustedChannel(channel, res, 'backgrounds.upload')) return;
        if (!this.dataDir) {
          sendError(res, 503, 'internal_error', 'Data directory is not configured.');
          return;
        }
        const maxUploadEnvelopeBytes = Math.ceil(MAX_BACKGROUND_IMAGE_BYTES * 1.5) + 4096;
        const rawBuf = await readRawBody(req, maxUploadEnvelopeBytes);
        const contentType = (req.headers['content-type'] ?? '').toLowerCase();

        let imageBuffer: Buffer;
        let originalFilename: string | undefined =
          typeof req.headers['x-filename'] === 'string' ? req.headers['x-filename'] : undefined;

        if (contentType.includes('application/json')) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawBuf.toString('utf8'));
          } catch {
            sendError(res, 400, 'validation_error', 'Malformed JSON request body.');
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendError(res, 400, 'validation_error', 'Request body must be a JSON object.');
            return;
          }
          const rec = parsed as Record<string, unknown>;
          const b64 = typeof rec.dataBase64 === 'string' ? rec.dataBase64 : '';
          if (!b64) {
            sendError(res, 400, 'validation_error', 'Field "dataBase64" is required.');
            return;
          }
          const cleanedB64 = b64.replace(/^data:[^;]+;base64,/i, '');
          imageBuffer = Buffer.from(cleanedB64, 'base64');
          if (typeof rec.filename === 'string') {
            originalFilename = rec.filename;
          }
        } else {
          imageBuffer = rawBuf;
        }

        const saved = saveBackgroundImage(this.dataDir, imageBuffer, originalFilename);
        sendJson(res, 201, saved);
        return;
      }

      const bgFileMatch = pathname.match(/^\/v1\/backgrounds\/([^/]+)$/);
      if (method === 'GET' && bgFileMatch?.[1]) {
        if (!this.dataDir) {
          sendError(res, 503, 'internal_error', 'Data directory is not configured.');
          return;
        }
        const filename = decodeURIComponent(bgFileMatch[1]);
        const img = readBackgroundImage(this.dataDir, filename);
        res.writeHead(200, {
          'content-type': img.mimeType,
          'content-length': img.buffer.length,
          'cache-control': 'private, max-age=31536000, immutable',
        });
        res.end(img.buffer);
        return;
      }

      // --- Universal Local FTS5 Search ---
      if (method === 'GET' && pathname === '/v1/search') {
        const query = url.searchParams.get('q') ?? '';
        const sender = url.searchParams.get('sender') === 'user' ? 'user' : 'all';
        const botId = url.searchParams.get('botId');
        const limitRaw = Number(url.searchParams.get('limit') ?? '50');
        const results = this.harness.searchMessages({
          query,
          sender,
          botId,
          limit: Number.isFinite(limitRaw) ? limitRaw : 50,
        });
        sendJson(res, 200, { results });
        return;
      }

      // --- Models & Hardware Info ---
      if (method === 'GET' && pathname === '/v1/models') {
        const models = await this.harness.listModels();
        sendJson(res, 200, { models });
        return;
      }

      if (method === 'GET' && pathname === '/v1/system/hardware') {
        const cpuCores = os.cpus().length;
        const totalRamGb = Number((os.totalmem() / 1024 ** 3).toFixed(2));
        const freeRamGb = Number((os.freemem() / 1024 ** 3).toFixed(2));
        const recommendedTier = totalRamGb >= 30 ? 'recommended' : 'minimum';
        const recommendedModel = recommendedTier === 'recommended' ? 'qwen2.5:14b' : 'qwen3:4b';
        const topology = await this.getHardwareTopology();
        sendJson(res, 200, {
          cpuCores,
          totalRamGb,
          freeRamGb,
          recommendedTier,
          recommendedModel,
          containerRuntimeAvailable: Boolean(this.containerRuntime),
          platform: process.platform,
          arch: process.arch,
          ...(topology ? { topology } : {}),
        });
        return;
      }

      // --- Sanctum Cortex Status & Managed GGUF Routes (Mutations: Trusted Channel ONLY) ---
      if (method === 'GET' && pathname === '/v1/cortex/status') {
        const topology = await this.getHardwareTopology();
        const manager = this.getModelArtifactManager();
        const kv = this.getRadixKvStore();
        sendJson(res, 200, {
          topology,
          models: manager.listRegistered(),
          kvCache: kv.stats(),
          offlineMode: this.harness.isOfflineMode(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/v1/cortex/models/inspect') {
        if (!requireTrustedChannel(channel, res, 'cortex.models.inspect')) return;
        const body = await readJsonBody(req);
        const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : '';
        if (!filePath) {
          sendError(res, 400, 'validation_error', 'Field "filePath" is required.');
          return;
        }
        try {
          const metadata = inspectGgufFile(filePath);
          const topology = (await this.getHardwareTopology()) ?? (await detectHardwareTopology());
          const fit = estimateModelFit(metadata, topology);
          sendJson(res, 200, { metadata, fit, topology });
        } catch (err) {
          const status = err instanceof GgufInspectError ? 400 : 500;
          sendError(
            res,
            status,
            'validation_error',
            err instanceof Error ? err.message : 'Failed to inspect GGUF file.',
          );
        }
        return;
      }

      if (method === 'POST' && pathname === '/v1/cortex/models/link') {
        if (!requireTrustedChannel(channel, res, 'cortex.models.link')) return;
        const body = await readJsonBody(req);
        const id = typeof body.id === 'string' ? body.id.trim() : '';
        const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : '';
        if (!id || !filePath) {
          sendError(res, 400, 'validation_error', 'Fields "id" and "filePath" are required.');
          return;
        }
        try {
          const entry = this.getModelArtifactManager().linkUserGguf(id, filePath);
          sendJson(res, 200, { model: entry });
        } catch (err) {
          const status =
            err instanceof ModelArtifactError || err instanceof GgufInspectError ? 400 : 500;
          sendError(
            res,
            status,
            'validation_error',
            err instanceof Error ? err.message : 'Failed to link GGUF model.',
          );
        }
        return;
      }

      if (method === 'POST' && pathname === '/v1/cortex/models/download') {
        if (!requireTrustedChannel(channel, res, 'cortex.models.download')) return;
        const body = await readJsonBody(req);
        const id = typeof body.id === 'string' ? body.id.trim() : '';
        const urlStr = typeof body.url === 'string' ? body.url.trim() : '';
        const expectedSha256 =
          typeof body.expectedSha256 === 'string' ? body.expectedSha256.trim() : '';
        if (!id || !urlStr || !expectedSha256) {
          sendError(
            res,
            400,
            'validation_error',
            'Fields "id", "url", and "expectedSha256" are required.',
          );
          return;
        }
        try {
          const entry = await this.getModelArtifactManager().downloadModel({
            id,
            url: urlStr,
            expectedSha256,
          });
          sendJson(res, 200, { model: entry });
        } catch (err) {
          const code = err instanceof ModelArtifactError ? err.code : '';
          const status = code === 'offline_mode_blocked' ? 403 : 400;
          sendError(
            res,
            status,
            code === 'offline_mode_blocked' ? 'offline_mode_enabled' : 'validation_error',
            err instanceof Error ? err.message : 'Failed to download GGUF model.',
          );
        }
        return;
      }

      const cortexDeleteMatch = pathname.match(/^\/v1\/cortex\/models\/([^/]+)$/);
      if (method === 'DELETE' && cortexDeleteMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'cortex.models.delete')) return;
        const id = decodeURIComponent(cortexDeleteMatch[1]);
        const result = this.getModelArtifactManager().removeModel(id);
        sendJson(res, 200, result);
        return;
      }

      // --- Bot Computer (Live View & Takeover) ---
      const computerFrameMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/computer\/frame$/);
      if (method === 'GET' && computerFrameMatch?.[1]) {
        const botId = decodeURIComponent(computerFrameMatch[1]);
        const png = this.localBrowserRuntime?.getLatestFrame(botId) ?? null;
        if (!png) {
          sendError(res, 404, 'not_found', 'No live frame captured for this bot yet.');
          return;
        }
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': png.length,
          'cache-control': 'no-store',
        });
        res.end(png);
        return;
      }

      const computerGetMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/computer$/);
      if (method === 'GET' && computerGetMatch?.[1]) {
        const botId = decodeURIComponent(computerGetMatch[1]);
        const runtimeWithSession = this.containerRuntime as
          | (IContainerRuntime & { getSession?: (id: string) => ComputerSession | undefined })
          | undefined;
        const session =
          runtimeWithSession?.getSession?.(botId) ?? this.computerSessions.get(botId) ?? null;
        sendJson(res, 200, {
          available: Boolean(this.containerRuntime),
          session,
          status: session?.status ?? 'stopped',
        });
        return;
      }

      const computerActionMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/computer\/(start|takeover|handback|stop)$/,
      );
      if (method === 'POST' && computerActionMatch?.[1] && computerActionMatch?.[2]) {
        const botId = decodeURIComponent(computerActionMatch[1]);
        const action = computerActionMatch[2];
        if (!requireTrustedChannel(channel, res, `computer.${action}`)) return;
        if (!this.containerRuntime) {
          sendError(res, 503, 'provider_unavailable', 'Container runtime is not configured.');
          return;
        }
        if (action === 'start') {
          const session = await this.containerRuntime.ensureRunning(botId);
          this.computerSessions.set(botId, session);
          sendJson(res, 200, { session });
          return;
        }
        if (action === 'takeover') {
          await this.containerRuntime.pauseForHuman(botId);
          const existing = this.computerSessions.get(botId);
          if (existing) {
            this.computerSessions.set(botId, { ...existing, status: 'paused_for_human' });
          }
          sendJson(res, 200, { ok: true, status: 'paused_for_human' });
          return;
        }
        if (action === 'handback') {
          const resumedRun = await this.harness.resumeTakeover(botId);
          if (!resumedRun) {
            await this.containerRuntime.resumeFromHuman(botId);
          }
          const existing = this.computerSessions.get(botId);
          if (existing) {
            this.computerSessions.set(botId, { ...existing, status: 'running' });
          }
          sendJson(res, 200, { ok: true, status: 'running' });
          return;
        }
        if (action === 'stop') {
          await this.containerRuntime.stop(botId);
          this.computerSessions.delete(botId);
          sendJson(res, 200, { ok: true, status: 'stopped' });
          return;
        }
      }

      // --- Routines ---
      const botRoutinesMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/routines$/);
      if (method === 'GET' && botRoutinesMatch?.[1]) {
        const botId = decodeURIComponent(botRoutinesMatch[1]);
        const routines = this.routineEngine
          ? this.routineEngine.listForBot(botId)
          : this.harness.repos.routines.listByBot(botId);
        sendJson(res, 200, { routines });
        return;
      }

      if (method === 'POST' && pathname === '/v1/routines') {
        if (!requireTrustedChannel(channel, res, 'routines.create')) return;
        const body = await readJsonBody(req);
        const botId = typeof body.botId === 'string' ? body.botId.trim() : '';
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        const triggerParsed = RoutineTriggerTypeSchema.safeParse(body.triggerType);
        if (!botId || !name || !prompt || !triggerParsed.success) {
          sendError(
            res,
            400,
            'validation_error',
            'Valid botId, name, prompt, and triggerType are required.',
          );
          return;
        }
        const scheduleObj =
          body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
            ? (body.schedule as Record<string, unknown>)
            : undefined;
        const scheduleJson =
          typeof body.scheduleJson === 'string'
            ? body.scheduleJson
            : JSON.stringify(scheduleObj ?? {});
        const routine = this.routineEngine
          ? this.routineEngine.upsert({
              botId,
              name,
              prompt,
              triggerType: triggerParsed.data,
              schedule: scheduleObj,
              scheduleJson,
              keepAwakeAc: body.keepAwakeAc === true,
              catchupLimitHours:
                typeof body.catchupLimitHours === 'number' ? body.catchupLimitHours : 12,
              enabled: body.enabled !== false,
            })
          : this.harness.repos.routines.upsert({
              botId,
              name,
              prompt,
              triggerType: triggerParsed.data,
              scheduleJson,
              keepAwakeAc: body.keepAwakeAc === true,
              catchupLimitHours:
                typeof body.catchupLimitHours === 'number' ? body.catchupLimitHours : 12,
              enabled: body.enabled !== false,
            });
        sendJson(res, 201, { routine });
        return;
      }

      const routineIdMatch = pathname.match(/^\/v1\/routines\/([^/]+)$/);
      if (routineIdMatch?.[1]) {
        const routineId = decodeURIComponent(routineIdMatch[1]);
        if (method === 'PATCH') {
          if (!requireTrustedChannel(channel, res, 'routines.update')) return;
          const existing = this.routineEngine
            ? this.routineEngine.getById(routineId)
            : this.harness.repos.routines.getById(routineId);
          if (!existing) {
            sendError(res, 404, 'not_found', `Routine ${routineId} not found.`);
            return;
          }
          const body = await readJsonBody(req);
          const triggerType =
            body.triggerType !== undefined
              ? RoutineTriggerTypeSchema.parse(body.triggerType)
              : existing.triggerType;
          const scheduleObj =
            body.schedule && typeof body.schedule === 'object' && !Array.isArray(body.schedule)
              ? (body.schedule as Record<string, unknown>)
              : undefined;
          const scheduleJson =
            typeof body.scheduleJson === 'string'
              ? body.scheduleJson
              : scheduleObj
                ? JSON.stringify(scheduleObj)
                : existing.scheduleJson;
          const routine = this.routineEngine
            ? this.routineEngine.upsert({
                id: existing.id,
                botId: existing.botId,
                name: typeof body.name === 'string' ? body.name : existing.name,
                prompt: typeof body.prompt === 'string' ? body.prompt : existing.prompt,
                triggerType,
                schedule: scheduleObj,
                scheduleJson,
                keepAwakeAc:
                  typeof body.keepAwakeAc === 'boolean' ? body.keepAwakeAc : existing.keepAwakeAc,
                catchupLimitHours:
                  typeof body.catchupLimitHours === 'number'
                    ? body.catchupLimitHours
                    : existing.catchupLimitHours,
                enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
              })
            : this.harness.repos.routines.upsert({
                id: existing.id,
                botId: existing.botId,
                name: typeof body.name === 'string' ? body.name : existing.name,
                prompt: typeof body.prompt === 'string' ? body.prompt : existing.prompt,
                triggerType,
                scheduleJson,
                keepAwakeAc:
                  typeof body.keepAwakeAc === 'boolean' ? body.keepAwakeAc : existing.keepAwakeAc,
                catchupLimitHours:
                  typeof body.catchupLimitHours === 'number'
                    ? body.catchupLimitHours
                    : existing.catchupLimitHours,
                enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
              });
          sendJson(res, 200, { routine });
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'routines.delete')) return;
          const deleted = this.routineEngine
            ? this.routineEngine.delete(routineId)
            : this.harness.repos.routines.delete(routineId);
          if (!deleted) {
            sendError(res, 404, 'not_found', `Routine ${routineId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // --- Bot Skills ---
      const botSkillsMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/skills$/);
      if (method === 'GET' && botSkillsMatch?.[1]) {
        const botId = decodeURIComponent(botSkillsMatch[1]);
        sendJson(res, 200, { skills: this.harness.repos.botSkills.listByBot(botId) });
        return;
      }

      const botSkillItemMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/skills\/([^/]+)$/);
      if (method === 'PUT' && botSkillItemMatch?.[1] && botSkillItemMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'bots.skills.upsert')) return;
        const botId = decodeURIComponent(botSkillItemMatch[1]);
        const skillId = decodeURIComponent(botSkillItemMatch[2]);
        const body = await readJsonBody(req);
        const skill = this.harness.repos.botSkills.upsert({
          botId,
          skillId,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
          configJson:
            body.configJson !== undefined
              ? typeof body.configJson === 'string'
                ? body.configJson
                : JSON.stringify(body.configJson)
              : undefined,
        });
        sendJson(res, 200, { skill });
        return;
      }

      // --- Secrets (Metadata Only on GET; Trusted Channel ONLY on mutations) ---
      if (method === 'GET' && pathname === '/v1/secrets') {
        if (!this.secretsVault) {
          sendJson(res, 200, { secrets: [] });
          return;
        }
        sendJson(res, 200, { secrets: this.secretsVault.listSecretsForUser() });
        return;
      }

      if (method === 'POST' && pathname === '/v1/secrets') {
        if (!requireTrustedChannel(channel, res, 'secrets.create')) return;
        if (!this.secretsVault) {
          sendError(res, 503, 'internal_error', 'SecretsVault is not configured.');
          return;
        }
        const body = await readJsonBody(req);
        const kindParsed = SecretKindSchema.safeParse(body.kind);
        const label = typeof body.label === 'string' ? body.label : '';
        const originDomain = typeof body.originDomain === 'string' ? body.originDomain : '';
        const value = typeof body.value === 'string' ? body.value : '';
        if (!kindParsed.success || !label.trim() || !originDomain.trim() || !value) {
          sendError(
            res,
            400,
            'validation_error',
            'Valid label, kind, originDomain, and value are required.',
          );
          return;
        }
        const secret = this.secretsVault.createSecret({
          label,
          kind: kindParsed.data,
          originDomain,
          username: typeof body.username === 'string' ? body.username : null,
          value,
        });
        sendJson(res, 201, { secret });
        return;
      }

      const secretIdMatch = pathname.match(/^\/v1\/secrets\/([^/]+)$/);
      if (method === 'DELETE' && secretIdMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'secrets.delete')) return;
        if (!this.secretsVault) {
          sendError(res, 503, 'internal_error', 'SecretsVault is not configured.');
          return;
        }
        const secretId = decodeURIComponent(secretIdMatch[1]);
        const ok = this.secretsVault.deleteSecret(secretId);
        if (!ok) {
          sendError(res, 404, 'not_found', `Secret ${secretId} not found.`);
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const botSecretMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/secrets\/([^/]+)$/);
      if (botSecretMatch?.[1] && botSecretMatch?.[2]) {
        const botId = decodeURIComponent(botSecretMatch[1]);
        const secretId = decodeURIComponent(botSecretMatch[2]);
        if (method === 'POST') {
          if (!requireTrustedChannel(channel, res, 'bots.secrets.grant')) return;
          if (!this.secretsVault) {
            sendError(res, 503, 'internal_error', 'SecretsVault is not configured.');
            return;
          }
          this.secretsVault.grantToBot(botId, secretId);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'bots.secrets.revoke')) return;
          if (!this.secretsVault) {
            sendError(res, 503, 'internal_error', 'SecretsVault is not configured.');
            return;
          }
          const ok = this.secretsVault.revokeFromBot(botId, secretId);
          sendJson(res, 200, { ok });
          return;
        }
      }

      // --- Chat File Attachments (stage into bot working folder + extract text/PDF) ---
      if (method === 'POST' && pathname === '/v1/attachments/prepare') {
        if (!requireTrustedChannel(channel, res, 'attachments.prepare')) return;
        const body = await readJsonBody(req);
        const rawPaths = Array.isArray(body.filePaths)
          ? body.filePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).slice(0, 5)
          : [];
        const botIds = Array.isArray(body.botIds)
          ? body.botIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : [];

        const MAX_TEXT_CHARS = 32 * 1024;
        const MAX_EXTRACT_BYTES = 10 * 1024 * 1024;
        const MAX_TEXT_READ_BYTES = 512 * 1024;
        const MAX_STAGE_BYTES = 25 * 1024 * 1024;

        const prepared: Array<{
          name: string;
          path: string;
          workspaceRelPath: string | null;
          sizeBytes: number;
          isText: boolean;
          textExcerpt: string | null;
          truncated: boolean;
        }> = [];

        for (const filePath of rawPaths) {
          try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile()) continue;
            const origName = path.basename(filePath);
            const safeName =
              Array.from(origName, (ch) =>
                ch.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(ch) ? '_' : ch,
              )
                .join('')
                .trim() || 'attachment';

            // Stage a copy into each target bot's granted workspace root so read_file / edit_file / delete_file work
            let workspaceRelPath: string | null = null;
            let stagedPath = filePath;
            if (stat.size <= MAX_STAGE_BYTES) {
              for (const botId of botIds) {
                const roots = this.harness.getBotWorkspaceRoots(botId);
                const rootDir = roots[0];
                if (!rootDir) continue;
                try {
                  const attachDir = path.join(rootDir, 'attachments');
                  fs.mkdirSync(attachDir, { recursive: true });
                  const dest = path.join(attachDir, safeName);
                  fs.copyFileSync(filePath, dest);
                  workspaceRelPath = `attachments/${safeName}`;
                  stagedPath = dest;
                } catch {
                  // Non-fatal: still return extracted text if available
                }
              }
            }

            let isText = false;
            let textExcerpt: string | null = null;
            let truncated = false;

            const richDoc = isRichDocumentExtension(origName);
            const maxRead = richDoc ? MAX_EXTRACT_BYTES : MAX_TEXT_READ_BYTES;
            if (stat.size <= maxRead) {
              try {
                const buf = fs.readFileSync(filePath);
                const result = extractDocumentText(origName, buf);
                if (result.extracted && result.text.trim().length > 0) {
                  isText = true;
                  truncated = result.text.length > MAX_TEXT_CHARS;
                  textExcerpt = truncated ? result.text.slice(0, MAX_TEXT_CHARS) : result.text;
                }
              } catch {
                // Keep metadata + workspace copy even if extraction fails
              }
            }

            prepared.push({
              name: origName,
              path: stagedPath,
              workspaceRelPath,
              sizeBytes: stat.size,
              isText,
              textExcerpt,
              truncated,
            });
          } catch {
            // Skip unreadable files
          }
        }

        sendJson(res, 200, { files: prepared });
        return;
      }

      // --- Integrations & Per-Bot Opt-In ---
      if (method === 'GET' && pathname === '/v1/integrations') {
        const botId = url.searchParams.get('botId');
        const integrations = this.harness.repos.integrations.listAll();
        const botIntegrations = botId
          ? this.harness.repos.botIntegrations.listByBot(botId)
          : undefined;
        sendJson(res, 200, {
          integrations,
          ...(botIntegrations !== undefined ? { botIntegrations } : {}),
        });
        return;
      }

      if (method === 'POST' && pathname === '/v1/integrations') {
        if (!requireTrustedChannel(channel, res, 'integrations.create')) return;
        const body = await readJsonBody(req);
        const kindParsed = IntegrationKindSchema.safeParse(body.kind);
        const providerParsed = IntegrationProviderSchema.safeParse(body.provider);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!kindParsed.success || !providerParsed.success || !name) {
          sendError(
            res,
            400,
            'validation_error',
            'Valid kind, provider, and name are required.',
          );
          return;
        }
        const configJson =
          typeof body.configJson === 'string'
            ? body.configJson
            : JSON.stringify(body.config ?? {});
        const integration = this.harness.repos.integrations.create({
          kind: kindParsed.data,
          provider: providerParsed.data,
          name,
          configJson,
          secretId: typeof body.secretId === 'string' ? body.secretId : null,
          enabled: body.enabled !== false,
        });
        sendJson(res, 201, { integration });
        return;
      }

      const integrationTestMatch = pathname.match(/^\/v1\/integrations\/([^/]+)\/test$/);
      if (method === 'POST' && integrationTestMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'integrations.test')) return;
        const integrationId = decodeURIComponent(integrationTestMatch[1]);
        const integration = this.harness.repos.integrations.getById(integrationId);
        if (!integration) {
          sendError(res, 404, 'not_found', `Integration ${integrationId} not found.`);
          return;
        }
        if (integration.kind === 'builtin_app') {
          const toolNames =
            integration.provider === 'github'
              ? ['github_list_issues', 'github_get_issue', 'github_search_repos', 'github_create_issue', 'github_add_comment']
              : integration.provider === 'linear'
                ? ['linear_list_issues', 'linear_get_issue', 'linear_create_issue', 'linear_update_issue']
                : ['gmail_list_messages', 'gmail_get_message', 'gmail_search_messages', 'gmail_create_draft'];
          sendJson(res, 200, {
            ok: true,
            tools: toolNames.map((name) => ({ name, description: '' })),
            hasSecret: Boolean(integration.secretId),
          });
          return;
        }
        if (!this.mcpManager) {
          sendError(res, 503, 'provider_unavailable', 'MCP manager is not available.');
          return;
        }
        const result = await this.mcpManager.testServer(integrationId);
        sendJson(res, 200, result);
        return;
      }

      const integrationIdMatch = pathname.match(/^\/v1\/integrations\/([^/]+)$/);
      if (integrationIdMatch?.[1]) {
        const integrationId = decodeURIComponent(integrationIdMatch[1]);
        if (method === 'PATCH') {
          if (!requireTrustedChannel(channel, res, 'integrations.update')) return;
          const body = await readJsonBody(req);
          const updated = this.harness.repos.integrations.update(integrationId, {
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.configJson === 'string'
              ? { configJson: body.configJson }
              : body.config && typeof body.config === 'object'
                ? { configJson: JSON.stringify(body.config) }
                : {}),
            ...(body.secretId !== undefined
              ? { secretId: typeof body.secretId === 'string' ? body.secretId : null }
              : {}),
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          });
          if (!updated) {
            sendError(res, 404, 'not_found', `Integration ${integrationId} not found.`);
            return;
          }
          sendJson(res, 200, { integration: updated });
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'integrations.delete')) return;
          const deleted = this.mcpManager
            ? this.mcpManager.removeServer(integrationId)
            : this.harness.repos.integrations.delete(integrationId);
          if (!deleted) {
            sendError(res, 404, 'not_found', `Integration ${integrationId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      const botIntegrationMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/integrations\/([^/]+)$/);
      if (method === 'PUT' && botIntegrationMatch?.[1] && botIntegrationMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'bots.integrations.upsert')) return;
        const botId = decodeURIComponent(botIntegrationMatch[1]);
        const integrationId = decodeURIComponent(botIntegrationMatch[2]);
        const body = await readJsonBody(req);
        if (body.enabled === false) {
          this.harness.repos.botIntegrations.remove(botId, integrationId);
          sendJson(res, 200, { ok: true, enabled: false });
          return;
        }
        const allowedTools = Array.isArray(body.allowedTools)
          ? body.allowedTools.filter((t): t is string => typeof t === 'string')
          : null;
        const grant = this.harness.repos.botIntegrations.upsert({
          botId,
          integrationId,
          allowedTools,
        });
        sendJson(res, 200, { botIntegration: grant, enabled: true });
        return;
      }

      const botToolsMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/tools$/);
      if (method === 'GET' && botToolsMatch?.[1]) {
        const botId = decodeURIComponent(botToolsMatch[1]);
        const connectorTools = this.connectorRegistry
          ? await this.connectorRegistry.resolveToolsForBot(botId)
          : [];
        sendJson(res, 200, {
          tools: connectorTools.map((t) => ({
            name: t.name,
            description: t.description,
            riskClass: t.riskClass,
            ...(t.powerId ? { powerId: t.powerId } : {}),
          })),
        });
        return;
      }

      // --- Bot Superpowers, Host Folder Grants & Checkpoint Rewind ---
      const botSuperpowersMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/superpowers$/);
      if (method === 'GET' && botSuperpowersMatch?.[1]) {
        const botId = decodeURIComponent(botSuperpowersMatch[1]);
        const superpowers = await this.harness.listSuperpowersAsync(botId);
        const folders = this.harness.listBotFolders(botId);
        sendJson(res, 200, { superpowers, folders });
        return;
      }

      const botSuperpowerItemMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/superpowers\/([^/]+)$/,
      );
      if (method === 'PUT' && botSuperpowerItemMatch?.[1] && botSuperpowerItemMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'bots.superpowers.update')) return;
        const botId = decodeURIComponent(botSuperpowerItemMatch[1]);
        const rawPowerId = decodeURIComponent(botSuperpowerItemMatch[2]);
        const powerParsed = SuperpowerIdSchema.safeParse(rawPowerId);
        if (!powerParsed.success) {
          sendError(res, 400, 'validation_error', `Unknown superpower "${rawPowerId}".`);
          return;
        }
        const body = await readJsonBody(req);
        const modeParsed = SuperpowerModeSchema.safeParse(body.mode);
        if (!modeParsed.success) {
          sendError(
            res,
            400,
            'validation_error',
            'Field "mode" must be off | ask | allow.',
          );
          return;
        }
        const configJson =
          body.configJson !== undefined
            ? typeof body.configJson === 'string'
              ? body.configJson
              : body.configJson === null
                ? null
                : JSON.stringify(body.configJson)
            : undefined;
        const superpower = this.harness.setBotSuperpower(
          botId,
          powerParsed.data,
          modeParsed.data,
          configJson,
        );
        const superpowers = await this.harness.listSuperpowersAsync(botId);
        sendJson(res, 200, { superpower, superpowers });
        return;
      }

      const botFoldersMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/folders$/);
      if (botFoldersMatch?.[1]) {
        const botId = decodeURIComponent(botFoldersMatch[1]);
        if (method === 'GET') {
          sendJson(res, 200, { folders: this.harness.listBotFolders(botId) });
          return;
        }
        if (method === 'POST') {
          if (!requireTrustedChannel(channel, res, 'bots.folders.add')) return;
          const body = await readJsonBody(req);
          const folderPath = typeof body.folderPath === 'string' ? body.folderPath : '';
          if (!folderPath.trim()) {
            sendError(res, 400, 'validation_error', 'Field "folderPath" is required.');
            return;
          }
          const folder = this.harness.addBotFolder(botId, folderPath);
          this.recordLedger({
            action: 'adopt',
            kind: 'working_folder',
            owner: 'user',
            path: folder.folderPath,
            verified: true,
            details: { botId, role: 'working_folder_grant' },
          });
          const folders = this.harness.listBotFolders(botId);
          sendJson(res, 201, { folder, folders });
          return;
        }
      }

      const botFolderItemMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/folders\/([^/]+)$/);
      if (method === 'DELETE' && botFolderItemMatch?.[1] && botFolderItemMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'bots.folders.remove')) return;
        const botId = decodeURIComponent(botFolderItemMatch[1]);
        const folderId = decodeURIComponent(botFolderItemMatch[2]);
        if (!this.harness.getBot(botId)) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const removed = this.harness.removeBotFolder(botId, folderId);
        if (!removed) {
          sendError(res, 404, 'not_found', `Folder grant ${folderId} not found.`);
          return;
        }
        sendJson(res, 200, { ok: true, folders: this.harness.listBotFolders(botId) });
        return;
      }

      const botCheckpointRewindMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/checkpoints\/([^/]+)\/rewind$/,
      );
      if (
        method === 'POST' &&
        botCheckpointRewindMatch?.[1] &&
        botCheckpointRewindMatch?.[2]
      ) {
        if (!requireTrustedChannel(channel, res, 'bots.checkpoints.rewind')) return;
        const botId = decodeURIComponent(botCheckpointRewindMatch[1]);
        const checkpointId = decodeURIComponent(botCheckpointRewindMatch[2]);
        const result = this.harness.rewindCheckpoint(botId, checkpointId);
        sendJson(res, 200, { result });
        return;
      }

      // --- ChatGPT / Claude Move-In Importer ---
      if (method === 'POST' && pathname === '/v1/import/preview') {
        const body = await readJsonBody(req);
        const source = body.source === 'claude' ? 'claude' : 'chatgpt';
        const rawText = typeof body.rawText === 'string' ? body.rawText : '';
        if (!rawText.trim()) {
          sendJson(res, 200, { exportPrompt: MOVE_IN_EXPORT_PROMPT });
          return;
        }
        const preview = parseMoveInExport(rawText, source);
        sendJson(res, 200, { preview, exportPrompt: MOVE_IN_EXPORT_PROMPT });
        return;
      }

      if (method === 'POST' && pathname === '/v1/import/commit') {
        if (!requireTrustedChannel(channel, res, 'import.commit')) return;
        const body = await readJsonBody(req);
        const providerParsed = ProviderIdSchema.safeParse(body.providerId ?? 'ollama');
        const modelId = typeof body.modelId === 'string' && body.modelId.trim()
          ? body.modelId.trim()
          : 'qwen3:4b';
        if (!providerParsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid providerId.');
          return;
        }
        let preview: MoveInPreview;
        if (body.preview && typeof body.preview === 'object' && !Array.isArray(body.preview)) {
          preview = body.preview as MoveInPreview;
        } else if (typeof body.rawText === 'string' && body.rawText.trim()) {
          const source = body.source === 'claude' ? 'claude' : 'chatgpt';
          preview = parseMoveInExport(body.rawText, source);
        } else {
          sendError(res, 400, 'validation_error', 'Either "preview" or "rawText" is required.');
          return;
        }
        const result = commitMoveInImport(this.harness.repos.db, preview, {
          providerId: providerParsed.data,
          modelId,
          avatar: typeof body.avatar === 'string' ? body.avatar : null,
        });
        sendJson(res, 201, result);
        return;
      }

      // --- Encrypted Backup & Restore (Trusted Channel ONLY) ---
      if (method === 'POST' && pathname === '/v1/backup/export') {
        if (!requireTrustedChannel(channel, res, 'backup.export')) return;
        const body = await readJsonBody(req);
        const outputPath = typeof body.outputPath === 'string' ? body.outputPath.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const dataDir =
          typeof body.dataDir === 'string' && body.dataDir.trim()
            ? body.dataDir.trim()
            : this.dataDir;
        if (!dataDir || !outputPath || !password) {
          sendError(
            res,
            400,
            'validation_error',
            'dataDir, outputPath, and password (>= 12 chars) are required.',
          );
          return;
        }
        const result = await exportBackup({
          dataDir,
          outputPath,
          password,
          includeSecrets: body.includeSecrets === true,
          db: this.harness.repos.db,
        });
        this.recordLedger({
          action: 'create',
          kind: 'backup_export',
          owner: 'user',
          path: result.outputPath,
          bytes: result.bytesWritten,
          verified: true,
          details: { includeSecrets: body.includeSecrets === true },
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/v1/backup/restore') {
        if (!requireTrustedChannel(channel, res, 'backup.restore')) return;
        const body = await readJsonBody(req);
        const backupPath = typeof body.backupPath === 'string' ? body.backupPath.trim() : '';
        const targetDataDir =
          typeof body.targetDataDir === 'string' && body.targetDataDir.trim()
            ? body.targetDataDir.trim()
            : this.dataDir;
        const password = typeof body.password === 'string' ? body.password : '';
        if (!backupPath || !targetDataDir || !password) {
          sendError(
            res,
            400,
            'validation_error',
            'backupPath, targetDataDir, and password are required.',
          );
          return;
        }
        const result = await restoreBackup({
          backupPath,
          targetDataDir,
          password,
          overwrite: body.overwrite === true,
        });
        sendJson(res, 200, result);
        return;
      }

      // --- Non-Destructive Legacy Sanctum Migration (Trusted Channel ONLY) ---
      if (method === 'POST' && pathname === '/v1/migrate/sanctum') {
        if (!requireTrustedChannel(channel, res, 'migrate.sanctum')) return;
        const body = await readJsonBody(req);
        const sourceDir = typeof body.sourceDir === 'string' ? body.sourceDir.trim() : '';
        const targetDataDir =
          typeof body.targetDataDir === 'string' && body.targetDataDir.trim()
            ? body.targetDataDir.trim()
            : this.dataDir;
        if (!sourceDir || !targetDataDir) {
          sendError(res, 400, 'validation_error', 'sourceDir and targetDataDir are required.');
          return;
        }
        const providerParsed =
          body.providerId !== undefined ? ProviderIdSchema.safeParse(body.providerId) : null;
        if (providerParsed && !providerParsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid providerId.');
          return;
        }
        const result = migrateSanctumData({
          db: this.harness.repos.db,
          sourceDir,
          targetDataDir,
          providerId: providerParsed?.data,
          modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      // --- Erase All Data / Factory Reset (Trusted Channel ONLY) ---
      if (method === 'POST' && pathname === '/v1/system/erase') {
        if (!requireTrustedChannel(channel, res, 'system.erase')) return;
        const body = await readJsonBody(req);
        if (body.confirm !== 'ERASE') {
          sendError(res, 400, 'validation_error', 'Type ERASE to confirm deleting all data.');
          return;
        }
        await this.harness.stopAll('user_global_stop');
        const result = eraseAllData(this.harness.repos.db, this.dataDir);
        sendJson(res, 200, result);
        return;
      }

      // --- Approvals Resolve (Trusted Channel ONLY) ---
      const approveMatch = pathname.match(/^\/v1\/approvals\/([^/]+)\/resolve$/);
      if (method === 'POST' && approveMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'approvals.resolve')) return;
        const approvalId = decodeURIComponent(approveMatch[1]);
        const body = await readJsonBody(req);
        const decision = body.decision;
        if (
          decision !== 'approved' &&
          decision !== 'edited_approved' &&
          decision !== 'denied' &&
          decision !== 'expired'
        ) {
          sendError(
            res,
            400,
            'validation_error',
            'Field "decision" must be approved | edited_approved | denied | expired.',
          );
          return;
        }
        const editedArgs =
          body.editedArgs && typeof body.editedArgs === 'object' && !Array.isArray(body.editedArgs)
            ? (body.editedArgs as Record<string, unknown>)
            : undefined;
        const resolved = await this.harness.resolveApproval(approvalId, decision, editedArgs);
        sendJson(res, 200, { approval: resolved });
        return;
      }

      // --- Bots CRUD ---
      if (method === 'GET' && pathname === '/v1/bots') {
        sendJson(res, 200, { bots: this.harness.listBots() });
        return;
      }

      if (method === 'POST' && pathname === '/v1/bots') {
        const body = await readJsonBody(req);
        const defaults = this.harness.repos.settings.getNewBotDefaults();
        const roleParsed = RoleIdSchema.safeParse(body.roleId ?? 'custom');
        if (!roleParsed.success) {
          sendError(res, 400, 'validation_error', 'Unknown roleId.');
          return;
        }
        const roleId = roleParsed.data;
        const roleProfile = getRoleProfile(roleId);
        const roleSettingsParsed =
          body.roleSettings != null ? RoleSettingsSchema.safeParse(body.roleSettings) : null;
        if (roleSettingsParsed && !roleSettingsParsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid roleSettings.');
          return;
        }
        if (
          roleProfile?.defaults.requiresWorkingFolder &&
          !(typeof body.workingFolderPath === 'string' && body.workingFolderPath.trim())
        ) {
          sendError(res, 400, 'validation_error', `${roleProfile.displayName} requires a workingFolderPath.`);
          return;
        }
        const name =
          typeof body.name === 'string' && body.name.trim()
            ? body.name.trim()
            : (roleProfile?.displayName ?? '');
        const job = typeof body.job === 'string' ? body.job : (roleProfile?.job ?? '');
        const instructions = typeof body.instructions === 'string' ? body.instructions : '';
        const providerParsed = ProviderIdSchema.safeParse(
          body.providerId !== undefined ? body.providerId : defaults.providerId,
        );
        const modelId =
          typeof body.modelId === 'string' && body.modelId.trim()
            ? body.modelId.trim()
            : defaults.modelId;
        const autonomyParsed =
          body.autonomyLevel !== undefined
            ? AutonomyLevelSchema.safeParse(body.autonomyLevel)
            : { success: true as const, data: roleProfile?.defaults.autonomyLevel ?? defaults.autonomyLevel };
        const sendPolicyParsed =
          body.sendPolicy !== undefined
            ? SendPolicySchema.safeParse(body.sendPolicy)
            : { success: true as const, data: defaults.sendPolicy };
        const workingFolderModeParsed =
          body.workingFolderMode !== undefined
            ? WorkingFolderModeSchema.safeParse(body.workingFolderMode)
            : { success: true as const, data: defaults.workingFolderMode };

        if (
          !name ||
          !providerParsed.success ||
          !modelId ||
          !autonomyParsed.success ||
          !sendPolicyParsed.success ||
          !workingFolderModeParsed.success
        ) {
          sendError(
            res,
            400,
            'validation_error',
            'Valid name, providerId, modelId, autonomyLevel, sendPolicy, and workingFolderMode are required.',
          );
          return;
        }

        // Elevating autonomy beyond default or enabling allowSendAsUser requires trusted pipe
        const wantsElevated =
          autonomyParsed.data === 'auto_safe' ||
          autonomyParsed.data === 'auto_edits' ||
          autonomyParsed.data === 'full_access' ||
          body.allowSendAsUser === true;
        if (wantsElevated && !requireTrustedChannel(channel, res, 'bots.create.elevated')) {
          return;
        }

        const sendDailyLimit =
          typeof body.sendDailyLimit === 'number' &&
          Number.isInteger(body.sendDailyLimit) &&
          body.sendDailyLimit >= 0
            ? body.sendDailyLimit
            : defaults.sendDailyLimit;
        const backupModelId =
          body.backupModelId !== undefined
            ? typeof body.backupModelId === 'string' && body.backupModelId.trim()
              ? body.backupModelId.trim()
              : null
            : defaults.backupModelId;
        const workingFolderPath =
          body.workingFolderPath !== undefined
            ? typeof body.workingFolderPath === 'string' && body.workingFolderPath.trim()
              ? body.workingFolderPath.trim()
              : null
            : defaults.workingFolderPath;
        const askBeforeContactingBots =
          typeof body.askBeforeContactingBots === 'boolean'
            ? body.askBeforeContactingBots
            : defaults.askBeforeContactingBots;
        const computerEnabled =
          typeof body.computerEnabled === 'boolean'
            ? body.computerEnabled
            : (roleProfile?.defaults.computerEnabled ?? defaults.computerEnabled);

        const memoryLayerParsed =
          body.memoryLayer !== undefined
            ? MemoryLayerIdSchema.safeParse(body.memoryLayer)
            : { success: true as const, data: defaults.memoryLayer ?? 'sanctum' };
        if (!memoryLayerParsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid memoryLayer.');
          return;
        }
        const memoryLayerConfigJson =
          typeof body.memoryLayerConfigJson === 'string'
            ? body.memoryLayerConfigJson
            : body.memoryLayerConfig != null
              ? JSON.stringify(MemoryLayerConfigSchema.parse(body.memoryLayerConfig))
              : null;

        const bot = this.harness.createBot({
          name,
          job,
          instructions,
          avatar: typeof body.avatar === 'string' ? body.avatar : null,
          providerId: providerParsed.data,
          modelId,
          autonomyLevel: autonomyParsed.data,
          allowSendAsUser: body.allowSendAsUser === true,
          computerEnabled,
          backgroundJson: typeof body.backgroundJson === 'string' ? body.backgroundJson : null,
          askBeforeContactingBots,
          workingFolderMode: workingFolderModeParsed.data,
          workingFolderPath,
          sendPolicy: sendPolicyParsed.data,
          sendDailyLimit,
          backupModelId,
          runtimeId: typeof body.runtimeId === 'string' && body.runtimeId.trim() ? body.runtimeId.trim() : null,
          roleId,
          roleVersion: roleProfile?.version ?? null,
          roleSettings: roleSettingsParsed?.success ? roleSettingsParsed.data : null,
          memoryLayer: memoryLayerParsed.data,
          memoryLayerConfigJson,
        });
        sendJson(res, 201, { bot });
        return;
      }

      const botBackgroundMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/background$/);
      if (method === 'PUT' && botBackgroundMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.background.update')) return;
        const botId = decodeURIComponent(botBackgroundMatch[1]);
        const body = await readJsonBody(req);
        if (body.reset === true || body.background === null) {
          const updated = this.harness.updateBot(botId, { backgroundJson: null });
          if (!updated) {
            sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
            return;
          }
          sendJson(res, 200, { bot: updated, background: null });
          return;
        }
        const candidate = body.background !== undefined ? body.background : body;
        const background = parseBackgroundInput(candidate);
        const updated = this.harness.updateBot(botId, {
          backgroundJson: JSON.stringify(background),
        });
        if (!updated) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        sendJson(res, 200, { bot: updated, background });
        return;
      }

      const botDeletePreviewMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/delete-preview$/);
      if (method === 'GET' && botDeletePreviewMatch?.[1]) {
        const botId = decodeURIComponent(botDeletePreviewMatch[1]);
        const preview = this.harness.getBotDeletePreview(botId);
        if (!preview) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        sendJson(res, 200, { preview });
        return;
      }

      const botTransferMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/transfer$/);
      if (method === 'POST' && botTransferMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.transfer')) return;
        const sourceBotId = decodeURIComponent(botTransferMatch[1]);
        const body = await readJsonBody(req);
        const targetBotId = typeof body.targetBotId === 'string' ? body.targetBotId.trim() : '';
        if (!targetBotId) {
          sendError(res, 400, 'validation_error', 'Field "targetBotId" is required.');
          return;
        }
        const result = await this.harness.transferBotData(sourceBotId, targetBotId, this.dataDir);
        sendJson(res, 200, result);
        return;
      }

      const botChiefMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/chief$/);
      if (botChiefMatch?.[1]) {
        const botId = decodeURIComponent(botChiefMatch[1]);
        if (method === 'PUT') {
          if (!requireTrustedChannel(channel, res, 'bots.setChiefOfStaff')) return;
          const result = this.harness.repos.bots.setChiefOfStaff(botId);
          this.harness.auditLog.append(
            'chief_of_staff_set',
            {
              chiefBotId: result.chiefBot.id,
              previousChiefBotId: result.previousChiefBotId,
            },
            { botId: result.chiefBot.id },
          );
          sendJson(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'bots.removeChiefOfStaff')) return;
          const bot = this.harness.repos.bots.removeChiefOfStaff(botId);
          this.harness.auditLog.append(
            'chief_of_staff_removed',
            { botId: bot.id },
            { botId: bot.id },
          );
          sendJson(res, 200, { bot });
          return;
        }
      }

      if (method === 'GET' && pathname === '/v1/chief/metadata') {
        const chief = this.harness.repos.bots.getChiefOfStaff();
        sendJson(res, 200, {
          minRecommendedParamsB: DEFAULT_CHIEF_MIN_PARAMS_B,
          chiefBotId: chief?.id ?? null,
          measuredModels: CHIEF_MEASURED_MODELS,
        });
        return;
      }

      const botDuplicateMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/duplicate$/);
      if (method === 'POST' && botDuplicateMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.duplicate')) return;
        const botId = decodeURIComponent(botDuplicateMatch[1]);
        const bot = this.harness.repos.bots.duplicate(botId);
        sendJson(res, 201, { bot });
        return;
      }

      const botConversationsMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/conversations$/);
      if (method === 'DELETE' && botConversationsMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.conversations.delete_all')) return;
        const botId = decodeURIComponent(botConversationsMatch[1]);
        const result = this.harness.repos.bots.deleteAllConversations(botId);
        sendJson(res, 200, result);
        return;
      }

      const botApplyApprovalAllMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/apply-approval-all$/,
      );
      if (method === 'POST' && botApplyApprovalAllMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.apply_approval_all')) return;
        const botId = decodeURIComponent(botApplyApprovalAllMatch[1]);
        const bot = this.harness.getBot(botId);
        if (!bot) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const body = await readJsonBody(req);
        const levelParsed =
          body.autonomyLevel !== undefined
            ? AutonomyLevelSchema.safeParse(body.autonomyLevel)
            : { success: true as const, data: bot.autonomyLevel };
        if (!levelParsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid autonomyLevel.');
          return;
        }
        const normalized = normalizeAutonomyLevel(levelParsed.data);
        const updatedThreads = this.harness.repos.bots.applyApprovalLevelToAllThreads(
          botId,
          normalized,
        );
        sendJson(res, 200, { botId, autonomyLevel: normalized, updatedThreads });
        return;
      }

      const botPermissionsMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/permissions$/);
      if (method === 'PUT' && botPermissionsMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.permissions.update')) return;
        const botId = decodeURIComponent(botPermissionsMatch[1]);
        const existing = this.harness.getBot(botId);
        if (!existing) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const body = await readJsonBody(req);
        const patch: Record<string, unknown> = {};
        if (body.autonomyLevel !== undefined) {
          const parsed = AutonomyLevelSchema.safeParse(body.autonomyLevel);
          if (!parsed.success) {
            sendError(res, 400, 'validation_error', 'Invalid autonomyLevel.');
            return;
          }
          patch.autonomyLevel = normalizeAutonomyLevel(parsed.data);
        }
        if (body.askBeforeContactingBots !== undefined) {
          if (typeof body.askBeforeContactingBots !== 'boolean') {
            sendError(res, 400, 'validation_error', 'askBeforeContactingBots must be a boolean.');
            return;
          }
          patch.askBeforeContactingBots = body.askBeforeContactingBots;
        }
        if (body.sendPolicy !== undefined) {
          const parsed = SendPolicySchema.safeParse(body.sendPolicy);
          if (!parsed.success) {
            sendError(res, 400, 'validation_error', 'Invalid sendPolicy.');
            return;
          }
          patch.sendPolicy = parsed.data;
        }
        if (body.sendDailyLimit !== undefined) {
          if (
            typeof body.sendDailyLimit !== 'number' ||
            !Number.isInteger(body.sendDailyLimit) ||
            body.sendDailyLimit < 0
          ) {
            sendError(
              res,
              400,
              'validation_error',
              'sendDailyLimit must be a non-negative integer.',
            );
            return;
          }
          patch.sendDailyLimit = body.sendDailyLimit;
        }
        if (body.backupModelId !== undefined) {
          if (body.backupModelId !== null && typeof body.backupModelId !== 'string') {
            sendError(res, 400, 'validation_error', 'backupModelId must be a string or null.');
            return;
          }
          patch.backupModelId =
            typeof body.backupModelId === 'string' && body.backupModelId.trim()
              ? body.backupModelId.trim()
              : null;
        }
        const updated = this.harness.repos.bots.update(botId, patch);
        sendJson(res, 200, { bot: updated });
        return;
      }

      const botWorkingFolderMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/working-folder$/);
      if (method === 'PUT' && botWorkingFolderMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.working_folder.update')) return;
        const botId = decodeURIComponent(botWorkingFolderMatch[1]);
        const body = await readJsonBody(req);
        const modeParsed = WorkingFolderModeSchema.safeParse(body.mode);
        if (!modeParsed.success) {
          sendError(res, 400, 'validation_error', 'Field "mode" must be "private" or "custom".');
          return;
        }
        const folderPath = typeof body.path === 'string' ? body.path : null;
        const updated = this.harness.repos.bots.setWorkingFolder(
          botId,
          modeParsed.data,
          folderPath,
        );
        sendJson(res, 200, { bot: updated });
        return;
      }

      const botSendUsageMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/send-usage$/);
      if (method === 'GET' && botSendUsageMatch?.[1]) {
        const botId = decodeURIComponent(botSendUsageMatch[1]);
        const bot = this.harness.getBot(botId);
        if (!bot) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const dateUtc = new Date().toISOString().slice(0, 10);
        const usage = this.harness.repos.sendUsageDaily.get(botId, dateUtc);
        sendJson(res, 200, {
          policy: bot.sendPolicy,
          limit: bot.sendDailyLimit,
          usedToday: usage.usedCount,
          dateUtc,
        });
        return;
      }

      const botAllowlistEntryMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/allowlist\/([^/]+)$/,
      );
      if (botAllowlistEntryMatch?.[1] && botAllowlistEntryMatch?.[2]) {
        const botId = decodeURIComponent(botAllowlistEntryMatch[1]);
        const entryId = decodeURIComponent(botAllowlistEntryMatch[2]);
        if (method === 'PATCH') {
          if (!requireTrustedChannel(channel, res, 'bots.allowlist.update')) return;
          const body = await readJsonBody(req);
          const cmd =
            typeof body.commandExact === 'string'
              ? body.commandExact
              : typeof body.command === 'string'
                ? body.command
                : '';
          const updated = this.harness.repos.commandAllowlist.update(botId, entryId, cmd);
          if (!updated) {
            sendError(res, 404, 'not_found', `Allowlist entry ${entryId} not found.`);
            return;
          }
          sendJson(res, 200, { entry: updated });
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'bots.allowlist.delete')) return;
          const deleted = this.harness.repos.commandAllowlist.remove(botId, entryId);
          if (!deleted) {
            sendError(res, 404, 'not_found', `Allowlist entry ${entryId} not found.`);
            return;
          }
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      const botAllowlistMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/allowlist$/);
      if (botAllowlistMatch?.[1]) {
        const botId = decodeURIComponent(botAllowlistMatch[1]);
        if (!this.harness.getBot(botId)) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        if (method === 'GET') {
          const entries = this.harness.repos.commandAllowlist.listByBot(botId);
          sendJson(res, 200, { entries });
          return;
        }
        if (method === 'POST') {
          if (!requireTrustedChannel(channel, res, 'bots.allowlist.add')) return;
          const body = await readJsonBody(req);
          const cmd =
            typeof body.commandExact === 'string'
              ? body.commandExact
              : typeof body.command === 'string'
                ? body.command
                : '';
          const entry = this.harness.repos.commandAllowlist.add(botId, cmd);
          sendJson(res, 201, { entry });
          return;
        }
      }

      const botThreadsListMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/threads$/);
      if (method === 'GET' && botThreadsListMatch?.[1]) {
        const botId = decodeURIComponent(botThreadsListMatch[1]);
        if (!this.harness.getBot(botId)) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        sendJson(res, 200, { threads: this.harness.repos.threads.listByBot(botId) });
        return;
      }

      const botThreadsReorderMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/threads\/reorder$/);
      if (method === 'POST' && botThreadsReorderMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'threads.reorder')) return;
        const botId = decodeURIComponent(botThreadsReorderMatch[1]);
        if (!this.harness.getBot(botId)) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const body = await readJsonBody(req);
        if (
          !Array.isArray(body.orderedThreadIds) ||
          body.orderedThreadIds.some((id) => typeof id !== 'string')
        ) {
          sendError(
            res,
            400,
            'validation_error',
            'Field "orderedThreadIds" (string[]) is required.',
          );
          return;
        }
        const threads = this.harness.reorderThreads(botId, body.orderedThreadIds as string[]);
        sendJson(res, 200, { threads });
        return;
      }

      const botWorkspaceSlotMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/workspace-slot$/);
      if (method === 'PATCH' && botWorkspaceSlotMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.workspaceSlot')) return;
        const botId = decodeURIComponent(botWorkspaceSlotMatch[1]);
        const body = await readJsonBody(req);
        if (!isValidWorkspaceSlot(body.activeSlot)) {
          sendError(
            res,
            400,
            'validation_error',
            'Field "activeSlot" must be an integer between 1 and 5.',
          );
          return;
        }
        const bot = this.harness.setActiveWorkspaceSlot(botId, body.activeSlot);
        if (!bot) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        sendJson(res, 200, { bot });
        return;
      }

      const botThreadAssignSlotMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/threads\/([^/]+)\/assign-slot$/,
      );
      if (method === 'POST' && botThreadAssignSlotMatch?.[1] && botThreadAssignSlotMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'threads.assignSlot')) return;
        const botId = decodeURIComponent(botThreadAssignSlotMatch[1]);
        const threadId = decodeURIComponent(botThreadAssignSlotMatch[2]);
        const body = await readJsonBody(req);
        if (!isValidWorkspaceSlot(body.slot)) {
          sendError(
            res,
            400,
            'validation_error',
            'Field "slot" must be an integer between 1 and 5.',
          );
          return;
        }
        if (body.displaceToHistory !== undefined && typeof body.displaceToHistory !== 'boolean') {
          sendError(res, 400, 'validation_error', 'Field "displaceToHistory" must be a boolean.');
          return;
        }
        try {
          const result = this.harness.assignThreadToSlot(
            botId,
            threadId,
            body.slot,
            body.displaceToHistory === true,
          );
          sendJson(res, 200, result);
        } catch (err) {
          if (err instanceof StorageError && err.code === 'conflict') {
            sendError(res, 409, 'slot_occupied', err.message, {
              reason: 'slot_occupied',
              botId,
              threadId,
              slot: body.slot,
            });
            return;
          }
          throw err;
        }
        return;
      }

      const botIdMatch = pathname.match(/^\/v1\/bots\/([^/]+)$/);
      if (botIdMatch?.[1]) {
        const botId = decodeURIComponent(botIdMatch[1]);
        if (method === 'GET') {
          const bot = this.harness.getBot(botId);
          if (!bot) {
            sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
            return;
          }
          sendJson(res, 200, { bot });
          return;
        }

        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          if (body.autonomyLevel !== undefined || body.allowSendAsUser !== undefined) {
            if (!requireTrustedChannel(channel, res, 'bots.update.permissions')) return;
          }
          const autonomy =
            body.autonomyLevel !== undefined
              ? AutonomyLevelSchema.parse(body.autonomyLevel)
              : undefined;
          const providerId =
            body.providerId !== undefined ? ProviderIdSchema.parse(body.providerId) : undefined;
          const voiceProvider =
            body.voiceProvider !== undefined
              ? BotVoiceProviderSchema.parse(body.voiceProvider)
              : undefined;
          if (typeof body.voiceTtsUrl === 'string' && body.voiceTtsUrl.trim()) {
            assertLoopbackUrl(body.voiceTtsUrl.trim());
          }
          if (typeof body.voiceSttUrl === 'string' && body.voiceSttUrl.trim()) {
            assertLoopbackUrl(body.voiceSttUrl.trim());
          }
          let parsedRoleSettings: ReturnType<typeof RoleSettingsSchema.parse> | null | undefined;
          if (body.roleSettings !== undefined) {
            if (body.roleSettings === null) {
              parsedRoleSettings = null;
            } else {
              const rs = RoleSettingsSchema.safeParse(body.roleSettings);
              if (!rs.success) {
                sendError(res, 400, 'validation_error', 'Invalid roleSettings.');
                return;
              }
              parsedRoleSettings = rs.data;
            }
          }

          const updated = this.harness.updateBot(botId, {
            ...(parsedRoleSettings !== undefined ? { roleSettings: parsedRoleSettings } : {}),
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.job === 'string' ? { job: body.job } : {}),
            ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
            ...(body.avatar !== undefined
              ? { avatar: typeof body.avatar === 'string' ? body.avatar : null }
              : {}),
            ...(providerId ? { providerId } : {}),
            ...(typeof body.modelId === 'string' ? { modelId: body.modelId } : {}),
            ...(body.runtimeId !== undefined
              ? {
                  runtimeId:
                    typeof body.runtimeId === 'string' && body.runtimeId.trim()
                      ? body.runtimeId.trim()
                      : null,
                }
              : {}),
            ...(typeof body.voiceEnabled === 'boolean' ? { voiceEnabled: body.voiceEnabled } : {}),
            ...(voiceProvider ? { voiceProvider } : {}),
            ...(body.voiceId !== undefined
              ? { voiceId: typeof body.voiceId === 'string' ? body.voiceId : null }
              : {}),
            ...(body.voiceTtsUrl !== undefined
              ? {
                  voiceTtsUrl:
                    typeof body.voiceTtsUrl === 'string' && body.voiceTtsUrl.trim()
                      ? body.voiceTtsUrl.trim()
                      : null,
                }
              : {}),
            ...(body.voiceSttUrl !== undefined
              ? {
                  voiceSttUrl:
                    typeof body.voiceSttUrl === 'string' && body.voiceSttUrl.trim()
                      ? body.voiceSttUrl.trim()
                      : null,
                }
              : {}),
            ...(autonomy ? { autonomyLevel: autonomy } : {}),
            ...(typeof body.allowSendAsUser === 'boolean'
              ? { allowSendAsUser: body.allowSendAsUser }
              : {}),
            ...(typeof body.computerEnabled === 'boolean'
              ? { computerEnabled: body.computerEnabled }
              : {}),
            ...(body.backgroundJson !== undefined
              ? {
                  backgroundJson:
                    typeof body.backgroundJson === 'string' ? body.backgroundJson : null,
                }
              : {}),
          });
          if (!updated) {
            sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
            return;
          }
          sendJson(res, 200, { bot: updated });
          return;
        }

        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'bots.delete')) return;
          const deleted = await this.harness.deleteBot(botId);
          if (!deleted) {
            sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // --- Bot Model Switch ---
      const switchModelMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/switch-model$/);
      if (method === 'POST' && switchModelMatch?.[1]) {
        const botId = decodeURIComponent(switchModelMatch[1]);
        const body = await readJsonBody(req);
        const providerParsed = ProviderIdSchema.safeParse(body.providerId);
        const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
        if (!providerParsed.success || !modelId) {
          sendError(res, 400, 'validation_error', 'Valid providerId and modelId are required.');
          return;
        }
        const updated = this.harness.switchBotModel(botId, providerParsed.data, modelId);
        if (!updated) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        sendJson(res, 200, { bot: updated });
        return;
      }

      // --- Bot Memories CRUD ---
      const botMemMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/memories$/);
      if (botMemMatch?.[1]) {
        const botId = decodeURIComponent(botMemMatch[1]);
        if (method === 'GET') {
          sendJson(res, 200, { memories: this.harness.listMemories(botId) });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const category = MemoryCategorySchema.parse(body.category ?? 'fact');
          const provenance = MemoryProvenanceSchema.parse(body.provenance ?? 'user');
          const content = typeof body.content === 'string' ? body.content : '';
          const memory = this.harness.createMemory({
            botId,
            category,
            content,
            pinned: body.pinned === true,
            provenance,
          });
          sendJson(res, 201, { memory });
          return;
        }
      }

      const memItemMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/memories\/([^/]+)$/);
      if (memItemMatch?.[2]) {
        const memId = decodeURIComponent(memItemMatch[2]);
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = this.harness.updateMemory(memId, {
            ...(body.category !== undefined
              ? { category: MemoryCategorySchema.parse(body.category) }
              : {}),
            ...(typeof body.content === 'string' ? { content: body.content } : {}),
            ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
          });
          if (!updated) {
            sendError(res, 404, 'not_found', `Memory ${memId} not found.`);
            return;
          }
          sendJson(res, 200, { memory: updated });
          return;
        }
        if (method === 'DELETE') {
          const ok = this.harness.deleteMemory(memId);
          if (!ok) {
            sendError(res, 404, 'not_found', `Memory ${memId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // --- Bot Activity, Usage & Pending Approvals ---
      const activityMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/activity$/);
      if (method === 'GET' && activityMatch?.[1]) {
        const botId = decodeURIComponent(activityMatch[1]);
        const limit = Number(url.searchParams.get('limit') ?? '100');
        sendJson(res, 200, {
          events: this.harness.listActivityEvents(botId, Number.isFinite(limit) ? limit : 100),
        });
        return;
      }

      const botTracesMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/traces$/);
      if (method === 'GET' && botTracesMatch?.[1]) {
        const botId = decodeURIComponent(botTracesMatch[1]);
        const limit = Number(url.searchParams.get('limit') ?? '100');
        sendJson(res, 200, {
          traces: this.harness.listRunTraces(botId, Number.isFinite(limit) ? limit : 100),
        });
        return;
      }

      const runTracesMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/traces$/);
      if (method === 'GET' && runTracesMatch?.[1]) {
        const runId = decodeURIComponent(runTracesMatch[1]);
        sendJson(res, 200, {
          traces: this.harness.listRunTracesByRun(runId),
        });
        return;
      }

      const runContextMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/context$/);
      if (method === 'GET' && runContextMatch?.[1]) {
        const runId = decodeURIComponent(runContextMatch[1]);
        const breakdown = this.harness.getRunContextBreakdown(runId);
        if (!breakdown) {
          sendError(res, 404, 'not_found', `No context breakdown for run ${runId}.`);
          return;
        }
        sendJson(res, 200, { breakdown });
        return;
      }

      const threadContextMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/context$/);
      if (method === 'GET' && threadContextMatch?.[1]) {
        const threadId = decodeURIComponent(threadContextMatch[1]);
        sendJson(res, 200, {
          breakdown: this.harness.getLatestThreadContextBreakdown(threadId),
        });
        return;
      }

      const botEntitiesMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/entities$/);
      if (method === 'GET' && botEntitiesMatch?.[1]) {
        const botId = decodeURIComponent(botEntitiesMatch[1]);
        const includeGlobal = url.searchParams.get('includeGlobal') !== 'false';
        sendJson(res, 200, this.harness.listEntities(botId, includeGlobal));
        return;
      }

      const deleteEntityMatch = pathname.match(/^\/v1\/entities\/([^/]+)$/);
      if (method === 'DELETE' && deleteEntityMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'entities.delete')) return;
        const entityId = decodeURIComponent(deleteEntityMatch[1]);
        const deleted = this.harness.deleteEntity(entityId);
        if (!deleted) {
          sendError(res, 404, 'not_found', `Entity ${entityId} not found.`);
          return;
        }
        sendJson(res, 200, { deleted: true, entityId });
        return;
      }

      const attachmentMatch = pathname.match(/^\/v1\/attachments\/([^/]+)$/);
      if (method === 'GET' && attachmentMatch?.[1]) {
        const attId = decodeURIComponent(attachmentMatch[1]);
        const file = this.harness.getAttachmentBinary(attId);
        if (!file) {
          sendError(res, 404, 'not_found', `Attachment ${attId} not found.`);
          return;
        }
        res.writeHead(200, {
          'content-type': file.mimeType,
          'content-length': String(file.data.length),
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=3600',
        });
        res.end(file.data);
        return;
      }

      const usageMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/usage$/);
      if (method === 'GET' && usageMatch?.[1]) {
        const botId = decodeURIComponent(usageMatch[1]);
        sendJson(res, 200, { usage: this.harness.listUsageDaily(botId) });
        return;
      }

      const botApprovalsMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/approvals$/);
      if (method === 'GET' && botApprovalsMatch?.[1]) {
        const botId = decodeURIComponent(botApprovalsMatch[1]);
        sendJson(res, 200, { approvals: this.harness.listPendingApprovals(botId) });
        return;
      }

      // --- Threads & Messages ---
      if (method === 'GET' && pathname === '/v1/threads') {
        const botId = url.searchParams.get('botId') ?? undefined;
        sendJson(res, 200, { threads: this.harness.listThreads(botId) });
        return;
      }

      if (method === 'POST' && pathname === '/v1/threads') {
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'New Chat';
        const primaryBotId = typeof body.primaryBotId === 'string' ? body.primaryBotId : null;
        if (
          body.workspaceSlot !== undefined &&
          body.workspaceSlot !== null &&
          !isValidWorkspaceSlot(body.workspaceSlot)
        ) {
          sendError(
            res,
            400,
            'validation_error',
            'Field "workspaceSlot" must be null or an integer between 1 and 5.',
          );
          return;
        }
        try {
          const thread = this.harness.createThread({
            kind: body.kind === 'room' ? 'room' : 'direct',
            title,
            primaryBotId,
            ...(typeof body.tabOpen === 'boolean' ? { tabOpen: body.tabOpen } : {}),
            ...(typeof body.tabOrder === 'number' ? { tabOrder: body.tabOrder } : {}),
            ...(body.workspaceSlot !== undefined
              ? { workspaceSlot: body.workspaceSlot as number | null }
              : {}),
            ...(typeof body.isActiveTab === 'boolean' ? { isActiveTab: body.isActiveTab } : {}),
          });
          sendJson(res, 201, { thread });
        } catch (err) {
          if (err instanceof StorageError && err.code === 'conflict') {
            sendError(res, 409, 'slot_occupied', err.message, {
              reason: 'slot_occupied',
              workspaceSlot: body.workspaceSlot ?? null,
            });
            return;
          }
          throw err;
        }
        return;
      }

      const threadIdMatch = pathname.match(/^\/v1\/threads\/([^/]+)$/);
      if (threadIdMatch?.[1]) {
        const threadId = decodeURIComponent(threadIdMatch[1]);
        if (method === 'GET') {
          const thread = this.harness.getThread(threadId);
          if (!thread) {
            sendError(res, 404, 'not_found', `Thread ${threadId} not found.`);
            return;
          }
          sendJson(res, 200, { thread });
          return;
        }
        if (method === 'PATCH') {
          if (!requireTrustedChannel(channel, res, 'threads.update')) return;
          const body = await readJsonBody(req);
          if (body.title !== undefined && typeof body.title !== 'string') {
            sendError(res, 400, 'validation_error', 'Field "title" must be a string.');
            return;
          }
          if (body.tabOpen !== undefined && typeof body.tabOpen !== 'boolean') {
            sendError(res, 400, 'validation_error', 'Field "tabOpen" must be a boolean.');
            return;
          }
          if (body.tabOrder !== undefined && typeof body.tabOrder !== 'number') {
            sendError(res, 400, 'validation_error', 'Field "tabOrder" must be a number.');
            return;
          }
          if (
            body.workspaceSlot !== undefined &&
            body.workspaceSlot !== null &&
            !isValidWorkspaceSlot(body.workspaceSlot)
          ) {
            sendError(
              res,
              400,
              'validation_error',
              'Field "workspaceSlot" must be null or an integer between 1 and 5.',
            );
            return;
          }
          if (body.isActiveTab !== undefined && typeof body.isActiveTab !== 'boolean') {
            sendError(res, 400, 'validation_error', 'Field "isActiveTab" must be a boolean.');
            return;
          }
          try {
            const updated = this.harness.updateThread(threadId, {
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(typeof body.tabOpen === 'boolean' ? { tabOpen: body.tabOpen } : {}),
              ...(typeof body.tabOrder === 'number' ? { tabOrder: body.tabOrder } : {}),
              ...(body.workspaceSlot !== undefined
                ? { workspaceSlot: body.workspaceSlot as number | null }
                : {}),
              ...(typeof body.isActiveTab === 'boolean' ? { isActiveTab: body.isActiveTab } : {}),
            });
            if (!updated) {
              sendError(res, 404, 'not_found', `Thread ${threadId} not found.`);
              return;
            }
            sendJson(res, 200, { thread: updated });
          } catch (err) {
            if (err instanceof StorageError && err.code === 'conflict') {
              sendError(res, 409, 'slot_occupied', err.message, {
                reason: 'slot_occupied',
                threadId,
                workspaceSlot: body.workspaceSlot ?? null,
              });
              return;
            }
            throw err;
          }
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'threads.delete')) return;
          const deleted = await this.harness.deleteThread(threadId);
          if (!deleted) {
            sendError(res, 404, 'not_found', `Thread ${threadId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      const threadMsgRerunMatch = pathname.match(
        /^\/v1\/threads\/([^/]+)\/messages\/([^/]+)\/rerun$/,
      );
      if (method === 'POST' && threadMsgRerunMatch?.[1] && threadMsgRerunMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'messages.rerun')) return;
        const threadId = decodeURIComponent(threadMsgRerunMatch[1]);
        const msgId = decodeURIComponent(threadMsgRerunMatch[2]);
        const body = await readJsonBody(req);
        if (body.contentMd !== undefined && typeof body.contentMd !== 'string') {
          sendError(res, 400, 'validation_error', 'Field "contentMd" must be a string.');
          return;
        }
        const result = await this.harness.rerunFromUserMessage(
          threadId,
          msgId,
          typeof body.contentMd === 'string' ? body.contentMd : undefined,
        );
        sendJson(res, 202, {
          message: result.message,
          run: result.runHandle.run,
          deletedMessages: result.deletedMessages,
          priorSideEffectsCount: result.priorSideEffectsCount,
        });
        return;
      }

      const threadMsgItemMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/messages\/([^/]+)$/);
      if (threadMsgItemMatch?.[1] && threadMsgItemMatch?.[2]) {
        const threadId = decodeURIComponent(threadMsgItemMatch[1]);
        const msgId = decodeURIComponent(threadMsgItemMatch[2]);
        if (method === 'PATCH') {
          if (!requireTrustedChannel(channel, res, 'messages.update')) return;
          const body = await readJsonBody(req);
          const contentMd = typeof body.contentMd === 'string' ? body.contentMd : '';
          const rawImages = Array.isArray(body.images) ? body.images : [];
          if (!contentMd.trim() && rawImages.length === 0) {
            sendError(res, 400, 'validation_error', 'Field "contentMd" or "images" is required.');
            return;
          }
          let validatedImages: Array<import('@sanctum/contracts').ChatImageInput> | undefined;
          if (rawImages.length > 0) {
            if (rawImages.length > MAX_IMAGES_PER_MESSAGE) {
              sendError(
                res,
                400,
                'invalid_attachment',
                `At most ${MAX_IMAGES_PER_MESSAGE} images can be attached per message.`,
              );
              return;
            }
            const parsedImgs = rawImages.map((item) => ChatImageInputSchema.safeParse(item));
            if (parsedImgs.some((r) => !r.success)) {
              sendError(res, 400, 'invalid_attachment', 'Invalid image attachment payload.');
              return;
            }
            validatedImages = parsedImgs.map((r) => (r as { success: true; data: import('@sanctum/contracts').ChatImageInput }).data);
          }
          if (body.rerun === true) {
            const result = await this.harness.rerunFromUserMessage(threadId, msgId, contentMd);
            sendJson(res, 202, {
              message: result.message,
              run: result.runHandle.run,
              deletedMessages: result.deletedMessages,
              priorSideEffectsCount: result.priorSideEffectsCount,
            });
            return;
          }
          const message = await this.harness.editUserMessage(threadId, msgId, contentMd);
          sendJson(res, 200, { message });
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'messages.delete')) return;
          const deleted = await this.harness.deleteUserMessage(threadId, msgId);
          if (!deleted) {
            sendError(res, 404, 'not_found', `Message ${msgId} not found.`);
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      const threadExportMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/export$/);
      if (method === 'POST' && threadExportMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'threads.export')) return;
        const threadId = decodeURIComponent(threadExportMatch[1]);
        const thread = this.harness.repos.threads.getById(threadId);
        if (!thread) {
          sendError(res, 404, 'not_found', `Thread ${threadId} not found.`);
          return;
        }
        const body = await readJsonBody(req);
        const parsed = ThreadExportRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid export options.');
          return;
        }
        const bot = thread.primaryBotId ? this.harness.repos.bots.getById(thread.primaryBotId) : null;
        const messages = this.harness.listMessages(threadId, 0);
        const toolInvocations = this.harness.repos.toolInvocations.listByThread(threadId);
        const result = exportThreadContent({
          thread,
          bot,
          messages,
          toolInvocations,
          options: parsed.data,
          scrubText: (s) => this.harness.scrubExternalText(s),
        });
        sendJson(res, 200, result);
        return;
      }

      const threadMsgsMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/messages$/);
      if (threadMsgsMatch?.[1]) {
        const threadId = decodeURIComponent(threadMsgsMatch[1]);
        if (method === 'GET') {
          const afterSeq = Number(url.searchParams.get('after') ?? '0');
          sendJson(res, 200, {
            messages: this.harness.listMessages(threadId, Number.isFinite(afterSeq) ? afterSeq : 0),
          });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const contentMd = typeof body.contentMd === 'string' ? body.contentMd : '';
          const rawImages = Array.isArray(body.images) ? body.images : [];
          if (!contentMd.trim() && rawImages.length === 0) {
            sendError(res, 400, 'validation_error', 'Field "contentMd" or "images" is required.');
            return;
          }
          let validatedImages: Array<import('@sanctum/contracts').ChatImageInput> | undefined;
          if (rawImages.length > 0) {
            if (rawImages.length > MAX_IMAGES_PER_MESSAGE) {
              sendError(
                res,
                400,
                'invalid_attachment',
                `At most ${MAX_IMAGES_PER_MESSAGE} images can be attached per message.`,
              );
              return;
            }
            const parsedImgs = rawImages.map((item) => ChatImageInputSchema.safeParse(item));
            if (parsedImgs.some((r) => !r.success)) {
              sendError(res, 400, 'invalid_attachment', 'Invalid image attachment payload.');
              return;
            }
            validatedImages = parsedImgs.map((r) => (r as { success: true; data: import('@sanctum/contracts').ChatImageInput }).data);
          }
          const headerKey = req.headers['idempotency-key'];
          const idempotencyKey =
            typeof body.idempotencyKey === 'string'
              ? body.idempotencyKey
              : typeof headerKey === 'string'
                ? headerKey
                : undefined;

          const researchParsed =
            body.research != null ? ResearchRunOptionsSchema.safeParse(body.research) : null;
          if (researchParsed && !researchParsed.success) {
            sendError(res, 400, 'validation_error', 'Invalid research options.');
            return;
          }
          const inboxParsed =
            body.inbox != null ? InboxRunOptionsSchema.safeParse(body.inbox) : null;
          if (inboxParsed && !inboxParsed.success) {
            sendError(res, 400, 'validation_error', 'Invalid inbox options.');
            return;
          }
          const codingParsed =
            body.coding != null ? CodeRunOptionsSchema.safeParse(body.coding) : null;
          if (codingParsed && !codingParsed.success) {
            sendError(res, 400, 'validation_error', 'Invalid coding options.');
            return;
          }
          const { message, runHandle, deduplicated } = await this.harness.sendUserMessage(
            threadId,
            contentMd || '(Image attached)',
            {
              idempotencyKey,
              images: validatedImages,
              research: researchParsed?.success ? researchParsed.data : undefined,
              inbox: inboxParsed?.success ? inboxParsed.data : undefined,
              coding: codingParsed?.success ? codingParsed.data : undefined,
            },
          );
          sendJson(res, deduplicated ? 200 : 202, {
            message,
            run: runHandle.run,
            deduplicated,
          });
          return;
        }
      }

      const botResearchMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/research-jobs$/);
      if (method === 'GET' && botResearchMatch?.[1]) {
        const botId = decodeURIComponent(botResearchMatch[1]);
        sendJson(res, 200, { jobs: this.harness.repos.research.listJobsByBot(botId) });
        return;
      }

      const researchJobMatch = pathname.match(/^\/v1\/research-jobs\/([^/]+)$/);
      if (method === 'GET' && researchJobMatch?.[1]) {
        const jobId = decodeURIComponent(researchJobMatch[1]);
        const job = this.harness.repos.research.getJob(jobId);
        if (!job) {
          sendError(res, 404, 'not_found', `Research job ${jobId} not found.`);
          return;
        }
        let reportMarkdown: string | null = null;
        if (job.reportPath) {
          try {
            reportMarkdown = fs.readFileSync(job.reportPath, 'utf8');
          } catch {
            reportMarkdown = null;
          }
        }
        sendJson(res, 200, {
          job,
          sources: this.harness.repos.research.listSources(jobId),
          claims: this.harness.repos.research.listClaims(jobId),
          reportMarkdown,
        });
        return;
      }

      // --- Inbox Helper routes (spec/09 §5) ---
      const botInboxDigestsMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/inbox\/digests$/);
      if (method === 'GET' && botInboxDigestsMatch?.[1]) {
        const botId = decodeURIComponent(botInboxDigestsMatch[1]);
        sendJson(res, 200, { digests: this.harness.repos.inbox.listDigestsByBot(botId) });
        return;
      }

      const botInboxDigestDetailMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/inbox\/digests\/([^/]+)$/,
      );
      if (method === 'GET' && botInboxDigestDetailMatch?.[1] && botInboxDigestDetailMatch?.[2]) {
        const digestId = decodeURIComponent(botInboxDigestDetailMatch[2]);
        const digest = this.harness.repos.inbox.getDigest(digestId);
        if (!digest) {
          sendError(res, 404, 'not_found', `Inbox digest ${digestId} not found.`);
          return;
        }
        sendJson(res, 200, {
          digest,
          items: this.harness.repos.inbox.listItemsByDigest(digestId),
          drafts: this.harness.repos.inbox.listDraftsByDigest(digestId),
        });
        return;
      }

      const botVoiceProfileMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/inbox\/voice-profile$/);
      if (botVoiceProfileMatch?.[1]) {
        const botId = decodeURIComponent(botVoiceProfileMatch[1]);
        if (method === 'GET') {
          sendJson(res, 200, { profile: this.harness.repos.inbox.getVoiceProfile(botId) });
          return;
        }
        if (method === 'PUT') {
          if (!requireTrustedChannel(channel, res, 'inbox.voice_profile.update')) return;
          const body = await readJsonBody(req);
          const parsed = VoiceProfileSchema.safeParse({
            ...body,
            botId,
            updatedAt: new Date().toISOString(),
          });
          if (!parsed.success) {
            sendError(res, 400, 'validation_error', 'Invalid voice profile payload.');
            return;
          }
          sendJson(res, 200, { profile: this.harness.repos.inbox.saveVoiceProfile(parsed.data) });
          return;
        }
        if (method === 'DELETE') {
          if (!requireTrustedChannel(channel, res, 'inbox.voice_profile.delete')) return;
          const deleted = this.harness.repos.inbox.deleteVoiceProfile(botId);
          sendJson(res, 200, { deleted });
          return;
        }
      }

      const botVoiceBuildMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/inbox\/voice-profile\/build$/,
      );
      if (method === 'POST' && botVoiceBuildMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'inbox.voice_profile.build')) return;
        const botId = decodeURIComponent(botVoiceBuildMatch[1]);
        const body = await readJsonBody(req);
        const profile = await this.harness.buildInboxVoiceProfile(
          botId,
          body.includeInBackup === true,
        );
        sendJson(res, 200, { profile });
        return;
      }

      const botInboxItemFeedbackMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/inbox\/items\/([^/]+)\/feedback$/,
      );
      if (method === 'POST' && botInboxItemFeedbackMatch?.[1] && botInboxItemFeedbackMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'inbox.item.feedback')) return;
        const itemId = decodeURIComponent(botInboxItemFeedbackMatch[2]);
        const body = await readJsonBody(req);
        const parsed = InboxItemFeedbackSchema.safeParse(body);
        if (!parsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid inbox item feedback.');
          return;
        }
        const updated = this.harness.repos.inbox.setItemFeedback(itemId, {
          dismissed: parsed.data.action === 'dismiss' || parsed.data.action === 'not_important',
          snoozedUntil: parsed.data.action === 'snooze' ? (parsed.data.snoozeUntil ?? null) : null,
        });
        if (!updated) {
          sendError(res, 404, 'not_found', `Inbox item ${itemId} not found.`);
          return;
        }
        sendJson(res, 200, { item: updated });
        return;
      }

      const botInboxDefaultRoutineMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/inbox\/routine\/default$/,
      );
      if (method === 'POST' && botInboxDefaultRoutineMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'inbox.routine.default')) return;
        const botId = decodeURIComponent(botInboxDefaultRoutineMatch[1]);
        if (!this.routineEngine) {
          sendError(res, 500, 'internal_error', 'Routine engine is not configured.');
          return;
        }
        const routine = this.routineEngine.upsert(createDefaultInboxRoutineInput(botId));
        sendJson(res, 201, { routine });
        return;
      }

      // --- Coding Buddy / Reviewer routes (spec/09 §6) ---
      const botCodeSessionsMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/code\/sessions$/);
      if (method === 'GET' && botCodeSessionsMatch?.[1]) {
        const botId = decodeURIComponent(botCodeSessionsMatch[1]);
        sendJson(res, 200, { sessions: this.harness.repos.coding.listSessionsByBot(botId) });
        return;
      }

      const botCodeSessionDetailMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/code\/sessions\/([^/]+)$/,
      );
      if (method === 'GET' && botCodeSessionDetailMatch?.[1] && botCodeSessionDetailMatch?.[2]) {
        const sessionId = decodeURIComponent(botCodeSessionDetailMatch[2]);
        const session = this.harness.repos.coding.getSession(sessionId);
        if (!session) {
          sendError(res, 404, 'not_found', `Code session ${sessionId} not found.`);
          return;
        }
        sendJson(res, 200, {
          session,
          findings: this.harness.repos.coding.listFindingsBySession(sessionId),
        });
        return;
      }

      const botCodeFindingStatusMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/code\/findings\/([^/]+)\/status$/,
      );
      if (method === 'POST' && botCodeFindingStatusMatch?.[1] && botCodeFindingStatusMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'code.finding.status')) return;
        const findingId = decodeURIComponent(botCodeFindingStatusMatch[2]);
        const body = await readJsonBody(req);
        const parsed = ReviewFindingStatusSchema.safeParse(body.status);
        if (!parsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid finding status.');
          return;
        }
        const updated = this.harness.repos.coding.updateFindingStatus(findingId, parsed.data);
        if (!updated) {
          sendError(res, 404, 'not_found', `Review finding ${findingId} not found.`);
          return;
        }
        sendJson(res, 200, { finding: updated });
        return;
      }

      const threadToolInvocationsMatch = pathname.match(
        /^\/v1\/threads\/([^/]+)\/tool-invocations$/,
      );
      if (method === 'GET' && threadToolInvocationsMatch?.[1]) {
        const threadId = decodeURIComponent(threadToolInvocationsMatch[1]);
        const thread = this.harness.getThread(threadId);
        if (!thread) {
          sendError(res, 404, 'not_found', `Thread ${threadId} not found.`);
          return;
        }
        sendJson(res, 200, { invocations: this.harness.listToolInvocations(threadId) });
        return;
      }

      // --- Thread SSE Stream (?after=<seq>) ---
      const threadEventsMatch = pathname.match(/^\/v1\/threads\/([^/]+)\/events$/);
      if (method === 'GET' && threadEventsMatch?.[1]) {
        const threadId = decodeURIComponent(threadEventsMatch[1]);
        const afterSeq = Number(url.searchParams.get('after') ?? '0');
        const safeAfter = Number.isFinite(afterSeq) && afterSeq >= 0 ? afterSeq : 0;

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        this.sseResponses.add(res);

        const writeEvent = (ev: ProtocolEvent) => {
          if (res.writableEnded) return;
          res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        };

        // Replay missed events
        const backlog = this.harness.getThreadEventsAfter(threadId, safeAfter);
        let lastSent = safeAfter;
        for (const ev of backlog) {
          lastSent = ev.seq;
          writeEvent(ev);
        }

        const unsubscribe = this.harness.addThreadEventListener(threadId, (ev) => {
          if (ev.seq <= lastSent) return;
          lastSent = ev.seq;
          writeEvent(ev);
        });

        req.on('close', () => {
          unsubscribe();
          this.sseResponses.delete(res);
        });
        return;
      }

      // --- v2.3 Memory Stack (Standard built-in notes or user-defined Custom stack) ---
      if (method === 'GET' && pathname === '/v1/memory-layers/status') {
        const botId = url.searchParams.get('botId') ?? undefined;
        let customConfig = this.harness.repos.settings.getNewBotDefaults().memoryLayerConfig ?? null;
        if (botId) {
          const bot = this.harness.repos.bots.getById(botId);
          if (bot?.memoryLayerConfigJson) {
            customConfig = parseMemoryLayerConfig(bot.memoryLayerConfigJson);
          }
        }
        const statuses = await buildMemoryLayerStatuses({
          customClient: this.customMemoryClient,
          customConfig,
        });
        sendJson(res, 200, { layers: statuses });
        return;
      }

      if (method === 'POST' && pathname === '/v1/memory-layers/test') {
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
        const cfgParsed = MemoryLayerConfigSchema.safeParse(body.config ?? {});
        if (!cfgParsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid custom memory stack configuration.');
          return;
        }
        if (!this.customMemoryClient) {
          sendError(res, 503, 'provider_unavailable', 'Custom memory client is not configured.');
          return;
        }
        const health = await this.customMemoryClient.health(cfgParsed.data);
        sendJson(res, health.ok ? 200 : 502, {
          ok: health.ok,
          version: health.version,
          models: health.models,
          detail: health.detail,
        });
        return;
      }

      const botMemLayerMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/memory-layer$/);
      if (method === 'PUT' && botMemLayerMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.memory_layer.update')) return;
        const botId = decodeURIComponent(botMemLayerMatch[1]);
        const existingBot = this.harness.repos.bots.getById(botId);
        if (!existingBot) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const body = await readJsonBody(req);
        const layerParsed = MemoryLayerIdSchema.safeParse(body.memoryLayer);
        if (!layerParsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid memoryLayer. Must be sanctum or custom.');
          return;
        }
        const currentCfg = parseMemoryLayerConfig(existingBot.memoryLayerConfigJson);
        const nextCfg =
          body.config && typeof body.config === 'object'
            ? MemoryLayerConfigSchema.parse({ ...currentCfg, ...body.config })
            : currentCfg;
        const updated = this.harness.repos.bots.update(botId, {
          memoryLayer: layerParsed.data,
          memoryLayerConfigJson: JSON.stringify(nextCfg),
        });
        sendJson(res, 200, { bot: updated, config: nextCfg });
        return;
      }

      const threadMemLayerMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/threads\/([^/]+)\/memory-layer$/,
      );
      if (method === 'PATCH' && threadMemLayerMatch?.[1] && threadMemLayerMatch[2]) {
        if (!requireTrustedChannel(channel, res, 'threads.memory_layer.override')) return;
        const botId = decodeURIComponent(threadMemLayerMatch[1]);
        const threadId = decodeURIComponent(threadMemLayerMatch[2]);
        const thread = this.harness.repos.threads.getById(threadId);
        if (!thread || thread.primaryBotId !== botId) {
          sendError(res, 404, 'not_found', `Thread ${threadId} not found for bot ${botId}.`);
          return;
        }
        const body = await readJsonBody(req);
        if (body.memoryLayerOverride === null) {
          const updated = this.harness.repos.threads.update(threadId, {
            memoryLayerOverride: null,
          });
          sendJson(res, 200, { thread: updated });
          return;
        }
        const layerParsed = MemoryLayerIdSchema.safeParse(body.memoryLayerOverride);
        if (!layerParsed.success) {
          sendError(res, 400, 'validation_error', 'Invalid memoryLayerOverride.');
          return;
        }
        const updated = this.harness.repos.threads.update(threadId, {
          memoryLayerOverride: layerParsed.data,
        });
        sendJson(res, 200, { thread: updated });
        return;
      }

      const botMemConsolidateMatch = pathname.match(
        /^\/v1\/bots\/([^/]+)\/memory-layer\/consolidate$/,
      );
      if (method === 'POST' && botMemConsolidateMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.memory_layer.consolidate')) return;
        const botId = decodeURIComponent(botMemConsolidateMatch[1]);
        const existingBot = this.harness.repos.bots.getById(botId);
        if (!existingBot) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
        const targetLayer =
          typeof body.layer === 'string' && MemoryLayerIdSchema.safeParse(body.layer).success
            ? MemoryLayerIdSchema.parse(body.layer)
            : (existingBot.memoryLayer ?? 'sanctum');
        if (targetLayer === 'custom') {
          if (!this.customMemoryClient) {
            sendError(res, 503, 'provider_unavailable', 'Custom memory client is not configured.');
            return;
          }
          const cfg = parseMemoryLayerConfig(existingBot.memoryLayerConfigJson);
          const mode = typeof body.mode === 'string' ? body.mode : 'default';
          const result = await this.customMemoryClient.consolidate(cfg, { botId, mode });
          sendJson(res, result.ok ? 200 : 502, result);
          return;
        }
        sendJson(res, 200, {
          ok: true,
          layer: 'sanctum',
          mode: 'none',
          summary: 'Standard SQLite notes do not require consolidation.',
          detail: {},
        });
        return;
      }

      const botMemExportMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/memory-layer\/export$/);
      if (method === 'GET' && botMemExportMatch?.[1]) {
        const botId = decodeURIComponent(botMemExportMatch[1]);
        const existingBot = this.harness.repos.bots.getById(botId);
        if (!existingBot) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const targetLayer = url.searchParams.get('layer') ?? existingBot.memoryLayer ?? 'sanctum';
        const lines: string[] = [
          `# Saved Memory — ${existingBot.name}`,
          '',
          `- **Engine:** ${targetLayer}`,
          `- **Bot ID:** \`${botId}\``,
          `- **Generated:** ${new Date().toISOString()}`,
          '',
        ];
        let itemCount = 0;

        if (targetLayer === 'custom') {
          const cfg = parseMemoryLayerConfig(existingBot.memoryLayerConfigJson);
          lines.push(`## Custom Memory Stack — ${cfg.customLabel || 'Custom memory'}`);
          if (cfg.baseUrl.trim()) {
            lines.push(`- **Mode:** \`${cfg.customMode}\``);
            lines.push(`- **Endpoint:** \`${cfg.baseUrl.trim()}\``);
          }
          if (this.customMemoryClient && cfg.exportEndpoint.trim() && cfg.baseUrl.trim()) {
            const exported = await this.customMemoryClient.exportMemory(cfg, { botId });
            if (exported.ok) {
              lines.push('', '```json', JSON.stringify(exported.data, null, 2), '```');
              itemCount += 1;
            } else {
              lines.push('- Could not export data from the custom endpoint.');
            }
          } else {
            lines.push('- No export endpoint configured for this custom stack.');
          }
        } else {
          const notes = this.harness.repos.memories.listByBot(botId);
          lines.push(`## Saved Notes (${notes.length})`);
          if (notes.length === 0) {
            lines.push('_No saved notes yet._');
          } else {
            for (const n of notes) {
              lines.push(`- **[${n.category}]**${n.pinned ? ' (pinned)' : ''} ${n.content}`);
              itemCount += 1;
            }
          }
        }

        const markdown = lines.join('\n') + '\n';
        let filePath: string | null = null;
        if (this.dataDir) {
          const outDir = path.join(this.dataDir, 'bots', botId);
          fs.mkdirSync(outDir, { recursive: true });
          filePath = path.join(outDir, 'memory-snapshot.md');
          fs.writeFileSync(filePath, markdown, 'utf8');
        }
        sendJson(res, 200, { ok: true, layer: targetLayer, filePath, markdown, itemCount });
        return;
      }

      const botMemClearMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/memory-layer\/data$/);
      if (method === 'DELETE' && botMemClearMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'bots.memory_layer.clear')) return;
        const botId = decodeURIComponent(botMemClearMatch[1]);
        const existingBot = this.harness.repos.bots.getById(botId);
        if (!existingBot) {
          sendError(res, 404, 'not_found', `Bot ${botId} not found.`);
          return;
        }
        const targetLayer = url.searchParams.get('layer') ?? existingBot.memoryLayer ?? 'sanctum';
        if (targetLayer === 'custom' && this.customMemoryClient) {
          const cfg = parseMemoryLayerConfig(existingBot.memoryLayerConfigJson);
          const ok = await this.customMemoryClient.clearNamespace(cfg, { botId });
          sendJson(res, ok ? 200 : 502, { ok, layer: 'custom' });
          return;
        }
        sendJson(res, 200, { ok: true, layer: 'sanctum' });
        return;
      }

      // --- Local Companions (Docker, SearXNG, Firecrawl Local, Bot Image) ---
      if (method === 'GET' && pathname === '/v1/companions') {
        const companions: CompanionStatus[] = this.companionManager
          ? await this.companionManager.getStatuses()
          : COMPANION_NAMES.map((name) => ({
              name,
              status: 'unavailable',
              detail: 'Companion manager is not configured.',
            }));
        sendJson(res, 200, { companions });
        return;
      }

      const companionStartMatch = pathname.match(/^\/v1\/companions\/([^/]+)\/start$/);
      if (method === 'POST' && companionStartMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'companions.start')) return;
        let rawName: string;
        try {
          rawName = decodeURIComponent(companionStartMatch[1]);
        } catch {
          sendError(res, 400, 'validation_error', 'Malformed companion name encoding.');
          return;
        }
        const parsedName = CompanionNameSchema.safeParse(rawName);
        if (!parsedName.success) {
          sendError(
            res,
            400,
            'validation_error',
            `Invalid companion "${rawName}". Must be one of: ${COMPANION_NAMES.join(', ')}.`,
          );
          return;
        }
        if (!this.companionManager) {
          sendError(res, 503, 'provider_unavailable', 'Companion manager is not configured.');
          return;
        }
        const companion = await this.companionManager.startCompanion(parsedName.data);
        sendJson(res, 200, { companion });
        return;
      }

      // --- v1.4 Skills Installer & Per-Bot Skills ---
      if (method === 'GET' && pathname === '/v1/skills/installed') {
        const skills = this.harness.repos.installedSkills.list();
        sendJson(res, 200, { skills });
        return;
      }

      if (method === 'GET' && pathname === '/v1/skills/search') {
        const q = url.searchParams.get('q') ?? '';
        const items = await this.skillInstaller.searchDirectory(q);
        sendJson(res, 200, { items });
        return;
      }

      if (method === 'POST' && pathname === '/v1/skills/preview') {
        const body = await readJsonBody(req);
        const source = typeof body.source === 'string' ? body.source : '';
        const preview = await this.skillInstaller.previewFromSource(source);
        sendJson(res, 200, { preview });
        return;
      }

      if (method === 'POST' && pathname === '/v1/skills/install') {
        if (!requireTrustedChannel(channel, res, 'skills.install')) return;
        const body = await readJsonBody(req);
        const preview = (body.preview ?? body) as SkillPreview;
        const skill = this.skillInstaller.installFromPreview(preview);
        this.harness.auditLog.append(
          'skill_installed',
          {
            skillId: skill.id,
            slug: skill.slug,
            sourceRepo: skill.sourceRepo,
            sourceCommit: skill.sourceCommit,
            osiApproved: skill.osiApproved,
          },
          {},
        );
        sendJson(res, 201, { skill });
        return;
      }

      const skillCheckUpdateMatch = pathname.match(/^\/v1\/skills\/([^/]+)\/check-update$/);
      if (method === 'POST' && skillCheckUpdateMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'skills.check_update')) return;
        const skillId = decodeURIComponent(skillCheckUpdateMatch[1]);
        const result = await this.skillInstaller.checkUpdate(skillId);
        sendJson(res, 200, result);
        return;
      }

      const skillApplyUpdateMatch = pathname.match(/^\/v1\/skills\/([^/]+)\/apply-update$/);
      if (method === 'POST' && skillApplyUpdateMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'skills.apply_update')) return;
        const skillId = decodeURIComponent(skillApplyUpdateMatch[1]);
        const body = await readJsonBody(req);
        const preview = (body.preview ?? body) as SkillPreview;
        const skill = this.skillInstaller.applyUpdate(skillId, preview);
        this.harness.auditLog.append(
          'skill_updated',
          { skillId: skill.id, slug: skill.slug, sourceCommit: skill.sourceCommit },
          {},
        );
        sendJson(res, 200, { skill });
        return;
      }

      const skillDeleteMatch = pathname.match(/^\/v1\/skills\/([^/]+)$/);
      if (method === 'DELETE' && skillDeleteMatch?.[1]) {
        if (!requireTrustedChannel(channel, res, 'skills.uninstall')) return;
        const skillId = decodeURIComponent(skillDeleteMatch[1]);
        const deleted = this.skillInstaller.uninstall(skillId);
        if (!deleted) {
          sendError(res, 404, 'not_found', `Installed skill "${skillId}" not found.`);
          return;
        }
        this.harness.auditLog.append('skill_uninstalled', { skillId }, {});
        sendJson(res, 200, { ok: true, skillId });
        return;
      }

      const botSkillsListMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/skills$/);
      if (method === 'GET' && botSkillsListMatch?.[1]) {
        const botId = decodeURIComponent(botSkillsListMatch[1]);
        if (!this.harness.repos.bots.getById(botId)) {
          sendError(res, 404, 'not_found', `Bot "${botId}" not found.`);
          return;
        }
        const enabledSkills = this.harness.repos.botSkills.listEnabledInstalledForBot(botId);
        const tokenEstimate = estimateSkillPromptTokens(enabledSkills);
        sendJson(res, 200, {
          skills: enabledSkills,
          maxEnabled: MAX_ENABLED_SKILLS_PER_BOT,
          tokenEstimate,
        });
        return;
      }

      const botSkillToggleMatch = pathname.match(/^\/v1\/bots\/([^/]+)\/skills\/([^/]+)$/);
      if (method === 'PUT' && botSkillToggleMatch?.[1] && botSkillToggleMatch?.[2]) {
        if (!requireTrustedChannel(channel, res, 'bot.skills.toggle')) return;
        const botId = decodeURIComponent(botSkillToggleMatch[1]);
        const skillId = decodeURIComponent(botSkillToggleMatch[2]);
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendError(res, 400, 'validation_error', 'Body must include boolean "enabled".');
          return;
        }
        const botSkill = this.harness.repos.botSkills.setInstalledSkillEnabled(
          botId,
          skillId,
          body.enabled,
          MAX_ENABLED_SKILLS_PER_BOT,
        );
        this.harness.auditLog.append(
          'bot_skill_toggled',
          { skillId, enabled: body.enabled },
          { botId },
        );
        sendJson(res, 200, { botSkill });
        return;
      }

      // --- Runs ---
      const runGetMatch = pathname.match(/^\/v1\/runs\/([^/]+)$/);
      if (method === 'GET' && runGetMatch?.[1]) {
        const run = this.harness.getRun(decodeURIComponent(runGetMatch[1]));
        if (!run) {
          sendError(res, 404, 'not_found', 'Run not found.');
          return;
        }
        sendJson(res, 200, { run });
        return;
      }

      const runStopMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/stop$/);
      if (method === 'POST' && runStopMatch?.[1]) {
        const stopped = await this.harness.stopRun(decodeURIComponent(runStopMatch[1]));
        sendJson(res, 200, { ok: stopped });
        return;
      }

      sendError(res, 404, 'not_found', `Unknown route ${method} ${pathname}`);
    } catch (err) {
      if (err instanceof StorageError) {
        const status =
          err.code === 'not_found'
            ? 404
            : err.code === 'forbidden'
              ? 403
              : err.code === 'conflict' ||
                  err.code === 'memory_cap_exceeded' ||
                  err.code === 'slot_occupied'
                ? 409
                : 400;
        sendError(res, status, err.code, err.message);
        return;
      }
      if (err instanceof SecretVaultError) {
        const status =
          err.code === 'not_found'
            ? 404
            : err.code === 'forbidden' ||
                err.code === 'secret_grant_required' ||
                err.code === 'secret_origin_mismatch'
              ? 403
              : 400;
        sendError(res, status, err.code, err.message);
        return;
      }
      if (err instanceof SkillInstallerError) {
        const status =
          err.code === 'offline_mode_enabled'
            ? 403
            : err.code === 'not_found'
              ? 404
              : err.code === 'provider_unavailable'
                ? 502
                : 400;
        sendError(res, status, err.code, err.message);
        return;
      }
      if (err instanceof LoopbackValidationError) {
        sendError(res, 400, 'non_loopback_provider_rejected', err.message);
        return;
      }
      if (err instanceof AppLockError) {
        sendError(res, err.statusCode, err.code, err.message);
        return;
      }
      if (err instanceof AttachmentValidationError) {
        sendError(res, 400, 'invalid_attachment', err.message);
        return;
      }
      if (err instanceof BackupError) {
        sendError(res, 400, 'validation_error', err.message, { backupCode: err.code });
        return;
      }
      if (err instanceof URIError) {
        sendError(res, 400, 'validation_error', 'Malformed URL path encoding.');
        return;
      }
      sendError(
        res,
        500,
        'internal_error',
        err instanceof Error ? err.message : 'Internal server error',
      );
    }
  }
}
