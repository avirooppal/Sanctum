import { describe, expect, it } from 'vitest';
import type { StreamDelta } from '@sanctum/contracts';
import { MockModelProvider } from '@sanctum/core/providers';

describe('MockModelProvider', () => {
  it('lists models, reports capabilities, streams text & tool calls, and tracks unloads', async () => {
    const provider = new MockModelProvider({
      scriptedTurns: [
        {
          thinking: 'Planning tool call',
          chunks: ['Hello ', 'world!'],
          toolCalls: [
            {
              id: 'call_1',
              name: 'read_file',
              arguments: { path: '/home/bot/notes.md' },
            },
          ],
        },
      ],
    });

    const models = await provider.listModels();
    expect(models.length).toBeGreaterThan(0);
    expect(models[0]?.id).toBe('mock-qwen3:4b');

    const caps = await provider.getCapabilities('mock-qwen3:4b');
    expect(caps.tools).toBe(true);
    expect(caps.contextLength).toBeGreaterThan(0);

    const deltas: StreamDelta[] = [];
    const controller = new AbortController();
    const result = await provider.streamChat(
      {
        model: 'mock-qwen3:4b',
        messages: [{ role: 'user', content: 'Read my notes' }],
      },
      (delta) => deltas.push(delta),
      controller.signal,
    );

    expect(result.content).toBe('Hello world!');
    expect(result.thinking).toBe('Planning tool call');
    expect(result.toolCalls).toHaveLength(1);
    expect(result.finishReason).toBe('tool_calls');
    expect(deltas.map((d) => d.type)).toEqual(['thinking', 'text', 'text', 'tool_call']);
    expect(provider.recordedRequests).toHaveLength(1);

    await provider.unload('mock-qwen3:4b');
    expect(provider.unloadedModels).toEqual(['mock-qwen3:4b']);
  });

  it('cancels cleanly on AbortSignal and simulates deterministic errors', async () => {
    const provider = new MockModelProvider({
      scriptedTurns: [
        { hangUntilAbort: true },
        { error: 'Simulated HTTP 503' },
      ],
    });

    const controller = new AbortController();
    const pending = provider.streamChat(
      { model: 'mock-qwen3:4b', messages: [{ role: 'user', content: 'Wait' }] },
      () => {},
      controller.signal,
    );
    controller.abort();
    const aborted = await pending;
    expect(aborted.finishReason).toBe('aborted');

    await expect(
      provider.streamChat(
        { model: 'mock-qwen3:4b', messages: [{ role: 'user', content: 'Fail' }] },
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toThrow('Simulated HTTP 503');
  });
});
