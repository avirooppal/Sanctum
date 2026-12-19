import { describe, expect, it } from 'vitest';
import {
  createThinkingStreamFilter,
  parseAndValidateToolCall,
  stripThinkingTags,
  truncateToolResult,
} from '@sanctum/core/harness';
import {
  extractStructuredJsonToolCalls,
  LmStudioProvider,
  OllamaProvider,
  UniversalLocalProvider,
} from '@sanctum/core/providers';

function makeStreamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'content-type': 'application/json' } });
}

describe('Stage 3: Reliable Calls', () => {
  it('strips inline thinking tags (closed, unclosed, and streaming chunks)', () => {
    expect(stripThinkingTags('<think>secret chain of thought</think>\nFinal answer.')).toBe('Final answer.');
    expect(stripThinkingTags('Before <think>unclosed truncated thought')).toBe('Before');
    expect(stripThinkingTags('[THINK]hidden[/THINK]Visible')).toBe('Visible');

    const filter = createThinkingStreamFilter();
    const parts = ['Hel', 'lo <thi', 'nk>hid', 'den</thi', 'nk> world!'];
    const out = parts.map((p) => filter.push(p)).join('') + filter.flush();
    expect(out).toBe('Hello  world!');
  });

  it('truncates long tool results while preserving untrusted closing delimiter', () => {
    const wrapped = `<untrusted_file_content source="read_file">\n${'A'.repeat(6000)}END_MARKER\n</untrusted_file_content>`;
    const shortened = truncateToolResult(wrapped, 1000);
    expect(shortened.length).toBeLessThanOrEqual(1020);
    expect(shortened).toContain('[truncated');
    expect(shortened).toContain('END_MARKER');
    expect(shortened.trim().endsWith('</untrusted_file_content>')).toBe(true);
  });

  it('validates enum, nested objects, array items, additionalProperties, and strips <think> before repair', () => {
    const schema = {
      name: 'set_mode',
      description: 'Set mode',
      parameters: {
        type: 'object',
        required: ['mode'],
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['fast', 'accurate'] },
          tags: { type: 'array', items: { type: 'string' } },
        },
      },
    };

    const badEnum = parseAndValidateToolCall(
      { id: '1', name: 'set_mode', arguments: { mode: 'turbo' } },
      schema,
    );
    expect(badEnum.ok).toBe(false);

    const extraProp = parseAndValidateToolCall(
      { id: '2', name: 'set_mode', arguments: { mode: 'fast', bogus: 1 } },
      schema,
    );
    expect(extraProp.ok).toBe(false);

    const badArrayItem = parseAndValidateToolCall(
      { id: '3', name: 'set_mode', arguments: { mode: 'fast', tags: ['ok', 42] } },
      schema,
    );
    expect(badArrayItem.ok).toBe(false);

    const withThink = parseAndValidateToolCall(
      {
        id: '4',
        name: 'set_mode',
        arguments: {},
        rawArguments: '<think>thinking {"ignored":true}</think>\n```json\n{ mode: "fast", tags: ["a"] }\n```',
      },
      schema,
    );
    expect(withThink.ok).toBe(true);
    if (withThink.ok) {
      expect(withThink.arguments).toEqual({ mode: 'fast', tags: ['a'] });
    }
  });

  it('extractStructuredJsonToolCalls ignores braces inside <think> blocks', () => {
    const tools = [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }];
    const text =
      '<think>Maybe I should call {"name":"read_file","arguments":{"path":"wrong.txt"}}</think>\n' +
      '<tool_call>{"name":"read_file","arguments":{"path":"right.txt"}}</tool_call>';
    const res = extractStructuredJsonToolCalls(text, tools);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]!.arguments).toEqual({ path: 'right.txt' });
  });

  it('OllamaProvider sends format/think and uses JSON tool fallback when forceJsonToolFallback=true', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchFn: typeof fetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return makeStreamResponse([
        `${JSON.stringify({
          message: { role: 'assistant', content: '<tool_call>{"name":"list_dir","arguments":{}}</tool_call>' },
          done: true,
          prompt_eval_count: 10,
          eval_count: 5,
        })}\n`,
      ]);
    };

    const ollama = new OllamaProvider({ baseUrl: 'http://127.0.0.1:11434', fetchFn, getRamUsageRatio: () => 0.2 });
    const res = await ollama.streamChat(
      {
        model: 'tiny-no-tools',
        messages: [{ role: 'user', content: 'List files' }],
        tools: [{ name: 'list_dir', description: 'List dir', parameters: { type: 'object' } }],
        forceJsonToolFallback: true,
        responseFormat: { type: 'json_object' },
        think: false,
      },
      () => {},
      new AbortController().signal,
    );

    expect(capturedBodies[0]!.tools).toBeUndefined();
    expect(capturedBodies[0]!.format).toBe('json');
    expect(capturedBodies[0]!.think).toBe(false);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]!.name).toBe('list_dir');
  });

  it('reads real context length from LM Studio /api/v0/models and llama.cpp /props', async () => {
    const lmFetch: typeof fetch = async (url) => {
      if (String(url).includes('/api/v0/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'my-model', loaded_context_length: 16384 }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const lm = new LmStudioProvider({ baseUrl: 'http://127.0.0.1:1234', fetchFn: lmFetch });
    const lmCaps = await lm.getCapabilities('my-model');
    expect(lmCaps.contextLength).toBe(16384);

    const llamaFetch: typeof fetch = async (url) => {
      if (String(url).includes('/props')) {
        return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 12288 } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const llama = new UniversalLocalProvider({ kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080', fetchFn: llamaFetch });
    const llamaCaps = await llama.getCapabilities('local.gguf');
    expect(llamaCaps.contextLength).toBe(12288);
  });
});
