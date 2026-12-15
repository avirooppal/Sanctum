import { describe, expect, it } from 'vitest';
import {
  LocalRuntimeRegistry,
  LoopbackValidationError,
  UniversalLocalProvider,
  discoverLocalRuntimes,
  extractStructuredJsonToolCalls,
} from '@sanctum/core/providers';

function makeSseStream(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of events) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });
}

describe('UniversalLocalProvider & LocalRuntime discovery', () => {
  it('rejects any non-loopback / cloud provider URL', () => {
    expect(
      () =>
        new UniversalLocalProvider({
          kind: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1',
        }),
    ).toThrow(LoopbackValidationError);
    expect(
      () =>
        new UniversalLocalProvider({
          kind: 'ollama',
          baseUrl: 'https://api.anthropic.com',
        }),
    ).toThrow(LoopbackValidationError);
  });

  it('lists models and detects loaded models across Ollama, LM Studio, llama.cpp, and KoboldCpp', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith(':11434/api/tags')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'qwen3:4b', size: 2_500_000_000 }] }),
          { status: 200 },
        );
      }
      if (url.endsWith(':11434/api/ps')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'qwen3:4b', size: 2_500_000_000 }] }),
          { status: 200 },
        );
      }
      if (url.endsWith(':1234/api/v0/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'lmstudio-qwen3', state: 'loaded' }] }),
          { status: 200 },
        );
      }
      if (url.endsWith(':8080/v1/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'llama-3.2-3b.gguf' }] }),
          { status: 200 },
        );
      }
      if (url.endsWith(':8080/props')) {
        return new Response(
          JSON.stringify({ model_alias: 'llama-3.2-3b.gguf' }),
          { status: 200 },
        );
      }
      if (url.endsWith(':5001/api/v1/model')) {
        return new Response(JSON.stringify({ result: 'kobold-mistral-7b' }), { status: 200 });
      }
      if (url.endsWith(':5001/v1/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 404 });
      }
      return new Response('Not found', { status: 404 });
    };

    const discovered = await discoverLocalRuntimes({
      fetchFn: mockFetch,
      sshTunnelLocalPorts: [{ name: 'Remote Box', localPort: 18080 }],
      timeoutMs: 500,
    });

    const ollama = discovered.find((r) => r.kind === 'ollama');
    const lm = discovered.find((r) => r.kind === 'lmstudio');
    const llama = discovered.find((r) => r.baseUrl === 'http://127.0.0.1:8080');
    const kobold = discovered.find((r) => r.kind === 'koboldcpp');

    expect(ollama?.online).toBe(true);
    expect(ollama?.loadedModels).toEqual(['qwen3:4b']);
    expect(lm?.online).toBe(true);
    expect(lm?.loadedModels).toEqual(['lmstudio-qwen3']);
    expect(llama?.online).toBe(true);
    expect(llama?.loadedModels).toEqual(['llama-3.2-3b.gguf']);
    expect(kobold?.online).toBe(true);
    expect(kobold?.models[0]?.id).toBe('kobold-mistral-7b');
  });

  it('automatically falls back to structured JSON prompt tools when runtime rejects native tools', async () => {
    let callCount = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        tools?: unknown[];
        messages?: Array<{ role: string; content: string }>;
      };
      if (callCount === 1) {
        expect(body.tools).toBeDefined();
        return new Response('This jinja template does not support tools', { status: 400 });
      }
      expect(body.tools).toBeUndefined();
      expect(body.messages?.[0]?.content).toContain('<tool_call>');
      return new Response(
        makeSseStream([
          'data: {"choices":[{"delta":{"content":"<tool_call>{\\"name\\":\\"read_file\\",\\"arguments\\":{\\"path\\":\\"notes.md\\"}}</tool_call>"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };

    const provider = new UniversalLocalProvider({
      kind: 'llamacpp',
      baseUrl: 'http://127.0.0.1:8080',
      fetchFn: mockFetch,
    });

    const deltas: string[] = [];
    const result = await provider.streamChat(
      {
        model: 'local-gguf',
        messages: [{ role: 'user', content: 'Read notes.md' }],
        tools: [
          {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
      },
      (d) => {
        if (d.type === 'tool_call' && d.toolCall) deltas.push(d.toolCall.name);
      },
      new AbortController().signal,
    );

    expect(callCount).toBe(2);
    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.name).toBe('read_file');
    expect(result.toolCalls[0]?.arguments).toEqual({ path: 'notes.md' });
    expect(deltas).toEqual(['read_file']);
  });

  it('extracts structured JSON tool calls from fenced blocks and ignores unknown tools', () => {
    const tools = [
      { name: 'list_dir', description: 'List dir', parameters: { type: 'object' } },
    ];
    const parsed = extractStructuredJsonToolCalls(
      'Sure:\n```json\n{"tool":"list_dir","arguments":{"path":"."}}\n```',
      tools,
    );
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0]?.name).toBe('list_dir');
    expect(parsed.toolCalls[0]?.arguments).toEqual({ path: '.' });

    const registry = new LocalRuntimeRegistry();
    const now = new Date().toISOString();
    registry.sync([
      {
        id: 'rt_1',
        name: 'Custom vLLM',
        kind: 'vllm',
        baseUrl: 'http://127.0.0.1:8000',
        hasApiKey: false,
        enabled: true,
        isAutoDiscovered: false,
        defaultModelId: 'qwen3-8b',
        createdAt: now,
        updatedAt: now,
      },
    ]);
    expect(registry.resolveForBot({ runtimeId: 'rt_1', providerId: 'openai-local' }, {})).toBeTruthy();
  });
});
