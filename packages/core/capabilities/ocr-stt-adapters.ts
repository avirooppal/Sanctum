import { assertLoopbackUrl } from '../providers/index.js';
import { wrapUntrustedContent } from '../security/index.js';

export interface SidecarAdapterOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface SidecarHealthResult {
  readonly ok: boolean;
  readonly baseUrl: string;
  readonly engine?: string;
  readonly error?: string;
}

export interface OcrExtractRequest {
  readonly imageBase64: string;
  readonly mimeType?: string;
  readonly language?: string;
}

export interface OcrExtractResult {
  readonly text: string;
  readonly wrappedText: string;
  readonly confidence?: number;
}

export interface SttTranscribeRequest {
  readonly audioBase64: string;
  readonly mimeType?: string;
  readonly language?: string;
}

export interface SttTranscribeResult {
  readonly text: string;
  readonly language?: string;
  readonly durationSeconds?: number;
}

/**
 * Loopback-only offline OCR sidecar adapter (REQ-020).
 * Rejects any non-loopback URL via `assertLoopbackUrl`.
 */
export class OcrSidecarAdapter {
  public readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: SidecarAdapterOptions) {
    const validated = assertLoopbackUrl(options.baseUrl);
    this.baseUrl = validated.toString().replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  public async health(signal?: AbortSignal): Promise<SidecarHealthResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/health`, {
        method: 'GET',
        signal,
      });
      if (!res.ok) {
        return { ok: false, baseUrl: this.baseUrl, error: `HTTP ${res.status}` };
      }
      const data = (await res.json()) as Record<string, unknown>;
      return {
        ok: data.ok !== false,
        baseUrl: this.baseUrl,
        engine: typeof data.engine === 'string' ? data.engine : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        baseUrl: this.baseUrl,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async extractText(
    req: OcrExtractRequest,
    signal?: AbortSignal,
  ): Promise<OcrExtractResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/ocr`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          image_base64: req.imageBase64,
          mime_type: req.mimeType ?? 'image/png',
          ...(req.language ? { language: req.language } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`OCR sidecar error ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as Record<string, unknown>;
      const text = typeof data.text === 'string' ? data.text : '';
      return {
        text,
        wrappedText: wrapUntrustedContent('file', 'ocr-sidecar', text),
        confidence: typeof data.confidence === 'number' ? data.confidence : undefined,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Loopback-only offline Speech-to-Text sidecar adapter (REQ-020).
 * Rejects any non-loopback URL via `assertLoopbackUrl`.
 */
export class SttSidecarAdapter {
  public readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: SidecarAdapterOptions) {
    const validated = assertLoopbackUrl(options.baseUrl);
    this.baseUrl = validated.toString().replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  public async health(signal?: AbortSignal): Promise<SidecarHealthResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/health`, {
        method: 'GET',
        signal,
      });
      if (!res.ok) {
        return { ok: false, baseUrl: this.baseUrl, error: `HTTP ${res.status}` };
      }
      const data = (await res.json()) as Record<string, unknown>;
      return {
        ok: data.ok !== false,
        baseUrl: this.baseUrl,
        engine: typeof data.engine === 'string' ? data.engine : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        baseUrl: this.baseUrl,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async transcribe(
    req: SttTranscribeRequest,
    signal?: AbortSignal,
  ): Promise<SttTranscribeResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/transcribe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          audio_base64: req.audioBase64,
          mime_type: req.mimeType ?? 'audio/wav',
          ...(req.language ? { language: req.language } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`STT sidecar error ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as Record<string, unknown>;
      return {
        text: typeof data.text === 'string' ? data.text : '',
        language: typeof data.language === 'string' ? data.language : undefined,
        durationSeconds:
          typeof data.duration_seconds === 'number'
            ? data.duration_seconds
            : typeof data.durationSeconds === 'number'
              ? data.durationSeconds
              : undefined,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
