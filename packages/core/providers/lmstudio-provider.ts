import {
  LoopbackOpenAiProvider,
  type LoopbackOpenAiProviderOptions,
} from './loopback-openai-provider.js';

export const DEFAULT_LMSTUDIO_BASE_URL = 'http://127.0.0.1:1234';

export interface LmStudioProviderOptions
  extends Omit<LoopbackOpenAiProviderOptions, 'baseUrl' | 'providerId'> {
  readonly baseUrl?: string;
}

export class LmStudioProvider extends LoopbackOpenAiProvider {
  constructor(options: LmStudioProviderOptions = {}) {
    super({
      ...options,
      baseUrl: options.baseUrl ?? DEFAULT_LMSTUDIO_BASE_URL,
      providerId: 'lmstudio',
    });
  }

  /**
   * Auto-detect a local LM Studio server on `http://127.0.0.1:1234` (or custom loopback URL).
   * Returns a connected `LmStudioProvider` if reachable, or `null` otherwise.
   */
  public static async detect(
    options: LmStudioProviderOptions & { readonly timeoutMs?: number } = {},
  ): Promise<LmStudioProvider | null> {
    const provider = new LmStudioProvider(options);
    const timeoutMs = options.timeoutMs ?? 1500;
    const fetchFn = options.fetchFn ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const url = provider.buildUrl('/v1/models');
      const res = await fetchFn(url, {
        method: 'GET',
        headers: provider.buildHeaders(),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return provider;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
