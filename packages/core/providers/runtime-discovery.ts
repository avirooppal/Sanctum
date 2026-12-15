import type {
  DiscoveredRuntime,
  DiscoveredRuntimeModel,
  IModelProvider,
  LocalRuntime,
  LocalRuntimeKind,
  ModelInfo,
  ProviderId,
} from '@sanctum/contracts';
import { assertLoopbackUrl } from './loopback.js';
import { UniversalLocalProvider } from './universal-local-provider.js';

export interface ProbeTarget {
  readonly id: string;
  readonly name: string;
  readonly kind: LocalRuntimeKind;
  readonly baseUrl: string;
  readonly apiKey?: string;
}

export const DEFAULT_LOCAL_PROBE_TARGETS: readonly ProbeTarget[] = [
  { id: 'rt_ollama_default', name: 'Ollama', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434' },
  {
    id: 'rt_lmstudio_default',
    name: 'LM Studio',
    kind: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234',
  },
  {
    id: 'rt_llamacpp_8080',
    name: 'llama.cpp (8080)',
    kind: 'llamacpp',
    baseUrl: 'http://127.0.0.1:8080',
  },
  {
    id: 'rt_llamacpp_8081',
    name: 'llama.cpp (8081)',
    kind: 'llamacpp',
    baseUrl: 'http://127.0.0.1:8081',
  },
  { id: 'rt_vllm_default', name: 'vLLM', kind: 'vllm', baseUrl: 'http://127.0.0.1:8000' },
  {
    id: 'rt_koboldcpp_default',
    name: 'KoboldCpp',
    kind: 'koboldcpp',
    baseUrl: 'http://127.0.0.1:5001',
  },
  { id: 'rt_localai_default', name: 'LocalAI', kind: 'localai', baseUrl: 'http://127.0.0.1:8082' },
];

export interface DiscoverLocalRuntimesOptions {
  readonly customRuntimes?: readonly LocalRuntime[];
  readonly sshTunnelLocalPorts?: ReadonlyArray<{ readonly name: string; readonly localPort: number }>;
  readonly targets?: readonly ProbeTarget[];
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

async function probeSingleTarget(
  target: ProbeTarget,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<DiscoveredRuntime> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    assertLoopbackUrl(target.baseUrl);
    const provider = new UniversalLocalProvider({
      runtimeId: target.id,
      kind: target.kind,
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      fetchFn,
      maxPreDeltaRetries: 0,
    });

    // Quick liveness check with signal before fetching full model metadata
    const probePath =
      target.kind === 'ollama'
        ? '/api/tags'
        : target.kind === 'lmstudio'
          ? '/api/v0/models'
          : target.kind === 'koboldcpp'
            ? '/api/v1/model'
            : '/v1/models';
    const probeUrl = `${target.baseUrl.replace(/\/+$/, '')}${probePath}`;
    const probeRes = await fetchFn(probeUrl, {
      method: 'GET',
      signal: controller.signal,
      ...(target.apiKey ? { headers: { authorization: `Bearer ${target.apiKey}` } } : {}),
    });

    if (!probeRes.ok && target.kind === 'lmstudio') {
      const fallback = await fetchFn(`${target.baseUrl.replace(/\/+$/, '')}/v1/models`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!fallback.ok) {
        return {
          id: target.id,
          name: target.name,
          kind: target.kind,
          baseUrl: target.baseUrl,
          online: false,
          latencyMs: Date.now() - startedAt,
          models: [],
          loadedModels: [],
          error: `HTTP ${fallback.status}`,
        };
      }
    } else if (!probeRes.ok) {
      return {
        id: target.id,
        name: target.name,
        kind: target.kind,
        baseUrl: target.baseUrl,
        online: false,
        latencyMs: Date.now() - startedAt,
        models: [],
        loadedModels: [],
        error: `HTTP ${probeRes.status}`,
      };
    }

    const [models, loadedModels] = await Promise.all([
      provider.listModels().catch((): ModelInfo[] => []),
      provider.detectLoadedModels(controller.signal).catch((): string[] => []),
    ]);

    const mappedModels: DiscoveredRuntimeModel[] = models.map((m) => ({
      id: m.id,
      name: m.name,
      loaded: m.loaded ?? loadedModels.includes(m.id),
      sizeBytes: m.sizeBytes,
      parameterSize: m.parameterSize,
      quantization: m.quantization,
      family: m.family,
    }));

    return {
      id: target.id,
      name: target.name,
      kind: target.kind,
      baseUrl: target.baseUrl,
      online: true,
      latencyMs: Date.now() - startedAt,
      models: mappedModels,
      loadedModels,
      error: null,
    };
  } catch (err) {
    return {
      id: target.id,
      name: target.name,
      kind: target.kind,
      baseUrl: target.baseUrl,
      online: false,
      latencyMs: Date.now() - startedAt,
      models: [],
      loadedModels: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Concurrently probes standard local inference ports, user-configured runtimes,
 * and active SSH-tunneled loopback endpoints without blocking daemon startup.
 */
export async function discoverLocalRuntimes(
  options: DiscoverLocalRuntimesOptions = {},
): Promise<DiscoveredRuntime[]> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 800;

  const byUrl = new Map<string, ProbeTarget>();
  for (const t of options.targets ?? DEFAULT_LOCAL_PROBE_TARGETS) {
    byUrl.set(t.baseUrl.replace(/\/+$/, ''), t);
  }
  for (const rt of options.customRuntimes ?? []) {
    if (!rt.enabled) continue;
    const norm = rt.baseUrl.replace(/\/+$/, '');
    byUrl.set(norm, {
      id: rt.id,
      name: rt.name,
      kind: rt.kind,
      baseUrl: norm,
    });
  }
  for (const tun of options.sshTunnelLocalPorts ?? []) {
    const norm = `http://127.0.0.1:${tun.localPort}`;
    if (!byUrl.has(norm)) {
      byUrl.set(norm, {
        id: `rt_ssh_${tun.localPort}`,
        name: `${tun.name} (SSH :${tun.localPort})`,
        kind: 'openai-compatible',
        baseUrl: norm,
      });
    }
  }

  return Promise.all([...byUrl.values()].map((t) => probeSingleTarget(t, fetchFn, timeoutMs)));
}

export class LocalRuntimeRegistry {
  private readonly runtimes = new Map<string, LocalRuntime & { apiKey?: string }>();
  private readonly providerCache = new Map<string, UniversalLocalProvider>();
  private readonly fetchFn?: typeof fetch;

  constructor(options: { fetchFn?: typeof fetch } = {}) {
    this.fetchFn = options.fetchFn;
  }

  public sync(items: ReadonlyArray<LocalRuntime & { apiKey?: string }>): void {
    this.runtimes.clear();
    this.providerCache.clear();
    for (const item of items) {
      if (!item.enabled) continue;
      this.runtimes.set(item.id, item);
    }
  }

  public getProviderByRuntimeId(runtimeId: string): IModelProvider | null {
    const cached = this.providerCache.get(runtimeId);
    if (cached) return cached;
    const rt = this.runtimes.get(runtimeId);
    if (!rt) return null;
    const provider = new UniversalLocalProvider({
      runtimeId: rt.id,
      kind: rt.kind,
      baseUrl: rt.baseUrl,
      apiKey: rt.apiKey,
      fetchFn: this.fetchFn,
    });
    this.providerCache.set(runtimeId, provider);
    return provider;
  }

  public listRegistered(): LocalRuntime[] {
    return [...this.runtimes.values()].map(({ apiKey: _omit, ...rest }) => rest);
  }

  public resolveForBot(
    bot: { readonly runtimeId?: string | null; readonly providerId: ProviderId },
    legacyProviders: Readonly<Partial<Record<ProviderId, IModelProvider>>>,
  ): IModelProvider | null {
    if (bot.runtimeId) {
      const rtProvider = this.getProviderByRuntimeId(bot.runtimeId);
      if (rtProvider) return rtProvider;
    }
    return legacyProviders[bot.providerId] ?? null;
  }
}
