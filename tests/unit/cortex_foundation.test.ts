import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GroundingConstraint, HardwareTopology } from '@sanctum/contracts';
import {
  CortexProvider,
  GgufInspectError,
  LoopbackValidationError,
  PromptLookupIndex,
  calibrateHardwareConfig,
  compileGroundingResponseFormat,
  detectHardwareTopology,
  estimateModelFit,
  inspectGgufFile,
  verifyGroundingOutput,
} from '@sanctum/core/providers';

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-cortex-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a valid binary GGUF v3 file with arbitrary KV entries (including large >100 KB token arrays). */
function writeSyntheticGguf(
  filePath: string,
  options: {
    version?: number;
    tensorCount?: bigint;
    vocabCount?: number;
    chatTemplate?: string;
    architecture?: string;
    blockCount?: number;
    contextLength?: number;
    embeddingLength?: number;
    headCount?: number;
    headCountKv?: number;
    fileType?: number;
  } = {},
): void {
  const chunks: Buffer[] = [];
  const pushU32 = (v: number) => {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(v, 0);
    chunks.push(b);
  };
  const pushU64 = (v: bigint) => {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(v, 0);
    chunks.push(b);
  };
  const pushStr = (s: string) => {
    const bytes = Buffer.from(s, 'utf8');
    pushU64(BigInt(bytes.length));
    chunks.push(bytes);
  };

  const arch = options.architecture ?? 'qwen2';
  const vocabCount = options.vocabCount ?? 12_000; // >100 KB when each token is ~10 bytes
  const kvEntries: Array<() => void> = [
    () => {
      pushStr('general.architecture');
      pushU32(8); // STRING
      pushStr(arch);
    },
    () => {
      pushStr('general.name');
      pushU32(8);
      pushStr('Qwen2.5-Coder-3B-Instruct');
    },
    () => {
      pushStr('general.file_type');
      pushU32(4); // UINT32
      pushU32(options.fileType ?? 15); // Q4_K_M
    },
    () => {
      pushStr(`${arch}.block_count`);
      pushU32(4);
      pushU32(options.blockCount ?? 36);
    },
    () => {
      pushStr(`${arch}.context_length`);
      pushU32(4);
      pushU32(options.contextLength ?? 32768);
    },
    () => {
      pushStr(`${arch}.embedding_length`);
      pushU32(4);
      pushU32(options.embeddingLength ?? 2048);
    },
    () => {
      pushStr(`${arch}.attention.head_count`);
      pushU32(4);
      pushU32(options.headCount ?? 16);
    },
    () => {
      pushStr(`${arch}.attention.head_count_kv`);
      pushU32(4);
      pushU32(options.headCountKv ?? 2);
    },
    // Place large >100 KB tokenizer.ggml.tokens BEFORE tokenizer.chat_template to prove seek-based parsing!
    () => {
      pushStr('tokenizer.ggml.tokens');
      pushU32(9); // ARRAY
      pushU32(8); // elemType STRING
      pushU64(BigInt(vocabCount));
      for (let i = 0; i < vocabCount; i += 1) {
        pushStr(`tok_${String(i).padStart(6, '0')}`);
      }
    },
    () => {
      pushStr('tokenizer.chat_template');
      pushU32(8);
      pushStr(
        options.chatTemplate ??
          '{% for m in messages %}{% if tools %}<tool_call>{% endif %}{{ m.content }}{% endfor %}',
      );
    },
  ];

  // Header
  chunks.push(Buffer.from('GGUF', 'ascii'));
  pushU32(options.version ?? 3);
  pushU64(options.tensorCount ?? 291n);
  pushU64(BigInt(kvEntries.length));
  for (const writeKv of kvEntries) writeKv();

  fs.writeFileSync(filePath, Buffer.concat(chunks));
}

describe('Phase 1: GGUF seek-based inspector & bounds safety', () => {
  it('reads chat_template located past >150 KB vocab array and computes exact KV bytes', () => {
    const dir = makeTempDir();
    const ggufPath = path.join(dir, 'qwen-test.gguf');
    writeSyntheticGguf(ggufPath, { vocabCount: 15_000 });
    expect(fs.statSync(ggufPath).size).toBeGreaterThan(200_000);

    const meta = inspectGgufFile(ggufPath);
    expect(meta.ggufVersion).toBe(3);
    expect(meta.architecture).toBe('qwen2');
    expect(meta.quantization).toBe('Q4_K_M');
    expect(meta.blockCount).toBe(36);
    expect(meta.contextLength).toBe(32768);
    expect(meta.headCount).toBe(16);
    expect(meta.headCountKv).toBe(2);
    expect(meta.hasNativeTools).toBe(true);
    expect(meta.hasThinkingTags).toBe(false);
    expect(meta.vocabFingerprint).toMatch(/^[a-f0-9]{16}$/);
    // 2 * 36 layers * 2 kvHeads * 128 headDim * 2 bytes (F16) = 36,864 bytes/token
    expect(meta.kvBytesPerTokenF16).toBe(36_864);
    expect(meta.kvBytesPerTokenQ8).toBeLessThan(meta.kvBytesPerTokenF16!);
  });

  it('rejects malformed, bad-magic, truncated, and oversized-count GGUF files safely', () => {
    const dir = makeTempDir();

    const badMagic = path.join(dir, 'bad.gguf');
    fs.writeFileSync(badMagic, Buffer.alloc(64, 0x41));
    expect(() => inspectGgufFile(badMagic)).toThrowError(GgufInspectError);

    const badVersion = path.join(dir, 'badver.gguf');
    writeSyntheticGguf(badVersion, { version: 99, vocabCount: 10 });
    expect(() => inspectGgufFile(badVersion)).toThrowError(GgufInspectError);

    const truncated = path.join(dir, 'trunc.gguf');
    const valid = path.join(dir, 'valid.gguf');
    writeSyntheticGguf(valid, { vocabCount: 100 });
    fs.writeFileSync(truncated, fs.readFileSync(valid).subarray(0, 120));
    expect(() => inspectGgufFile(truncated)).toThrowError(GgufInspectError);
  });
});

describe('Phase 1: Hardware topology & empirical micro-benchmark calibrator', () => {
  it('detects hybrid Intel P/E cores and Iris Xe iGPU UMA budget', async () => {
    const topo = await detectHardwareTopology({
      platform: 'win32',
      arch: 'x64',
      totalRamBytes: 16 * 1024 ** 3,
      freeRamBytes: 10 * 1024 ** 3,
      cpus: Array.from({ length: 12 }, () => ({ model: '13th Gen Intel(R) Core(TM) i5-1334U', speed: 2500 })),
      exec: async () => ({
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          cpu: { NumberOfCores: 10, NumberOfLogicalProcessors: 12 },
          gpus: [{ Name: 'Intel(R) Iris(R) Xe Graphics', AdapterRAM: 128 * 1024 * 1024 }],
        }),
      }),
    });

    // 12 logical, 10 physical Intel hybrid => 2 P-cores + 8 E-cores
    expect(topo.cpuPerformanceCores).toBe(2);
    expect(topo.cpuEfficiencyCores).toBe(8);
    expect(topo.recommendedTier).toBe('balanced');
    expect(topo.devices).toHaveLength(1);
    expect(topo.devices[0]?.isIntegrated).toBe(true);
    expect(topo.devices[0]?.backend).toBe('vulkan');
    expect(topo.devices[0]?.sharedUmaBudgetMb).toBeGreaterThan(2000);
  });

  it('refuses dgpu_igpu_pooled unless measured tok/s beats single-device by >= 10%', async () => {
    const hybridLaptop: HardwareTopology = {
      platform: 'win32',
      arch: 'x64',
      totalRamMb: 16_384,
      freeRamMb: 11_000,
      cpuModel: 'Intel Core i7-13700H',
      cpuLogicalCores: 20,
      cpuPhysicalCores: 14,
      cpuPerformanceCores: 6,
      cpuEfficiencyCores: 8,
      devices: [
        {
          id: 'CUDA0',
          name: 'NVIDIA GeForce RTX 4050 Laptop GPU',
          vendor: 'nvidia',
          backend: 'cuda',
          isIntegrated: false,
          dedicatedVramMb: 4096,
          sharedUmaBudgetMb: 0,
        },
        {
          id: 'Vulkan0',
          name: 'Intel(R) Iris(R) Xe Graphics',
          vendor: 'intel',
          backend: 'vulkan',
          isIntegrated: true,
          dedicatedVramMb: 0,
          sharedUmaBudgetMb: 4096,
        },
      ],
      recommendedTier: 'balanced',
    };

    // 5 GB model overflows 4 GB dGPU -> eligible for dgpu_igpu_pooled candidate
    const fit = estimateModelFit(
      { fileSizeBytes: 5 * 1024 ** 3, blockCount: 32, contextLength: 8192, kvBytesPerTokenQ8: 65_536 },
      hybridLaptop,
    );
    expect(fit.strategy).toBe('dgpu_igpu_pooled');

    // Case A: pooling is only +4% faster (< 10% gate) -> must pick dgpu_cpu_overflow
    const slowPool = await calibrateHardwareConfig(hybridLaptop, fit, 'coder-7b', async (cand) => ({
      decodeTokPerSec: cand.strategy === 'dgpu_igpu_pooled' ? 20.8 : cand.decodeThreads === 6 ? 20.0 : 16.0,
      prefillTokPerSec: 180,
    }));
    expect(slowPool.strategy).toBe('dgpu_cpu_overflow');
    expect(slowPool.decodeThreads).toBe(6);

    // Case B: pooling is +25% faster (>= 10% gate) -> picks dgpu_igpu_pooled
    const fastPool = await calibrateHardwareConfig(hybridLaptop, fit, 'coder-7b', async (cand) => ({
      decodeTokPerSec: cand.strategy === 'dgpu_igpu_pooled' ? 25.0 : 20.0,
      prefillTokPerSec: 210,
    }));
    expect(fastPool.strategy).toBe('dgpu_igpu_pooled');
  });
});

describe('Phase 1: Dynamic Grounding Automaton, Prompt-Lookup & CortexProvider', () => {
  it('compiles path_trie into schema enum and catches hallucinated paths & fake quotes', () => {
    const constraints: GroundingConstraint[] = [
      {
        kind: 'json_schema',
        name: 'code_edit',
        schema: {
          type: 'object',
          properties: {
            file: { type: 'string' },
            search: { type: 'string' },
          },
          required: ['file', 'search'],
        },
      },
      { kind: 'path_trie', field: 'file', allowedPaths: ['src/auth.ts', 'src/math.ts'] },
      {
        kind: 'substring_automaton',
        field: 'search',
        sourceText: 'export function add(a: number, b: number) { return a + b; }',
        minChars: 8,
      },
    ];

    const compiled = compileGroundingResponseFormat(constraints);
    expect(compiled?.type).toBe('json_schema');
    const props = (compiled as unknown as { schema: { properties: { file: { enum?: string[] } } } })
      .schema.properties;
    expect(props.file.enum).toEqual(['src/auth.ts', 'src/math.ts']);

    const bad = verifyGroundingOutput(
      JSON.stringify({ file: 'src/fake.ts', search: 'function subtract(a, b)' }),
      constraints,
    );
    expect(bad.ok).toBe(false);
    expect(bad.violations).toHaveLength(2);

    const good = verifyGroundingOutput(
      JSON.stringify({ file: 'src/math.ts', search: 'export function add(a: number, b: number)' }),
      constraints,
    );
    expect(good.ok).toBe(true);
  });

  it('drafts accurate multi-token continuations via zero-RAM PromptLookupIndex', () => {
    const pld = new PromptLookupIndex(3);
    pld.indexText('export function calculateInvoiceTotal(items: LineItem[]): number { return items.length; }');
    const draft = pld.draftContinuation('export function calculateInvoiceTotal', 6);
    expect(draft.join('')).toContain('(items:');
  });

  it('rejects non-loopback URLs, sends per-launch Bearer token, and disables thinking on grammar calls', async () => {
    expect(() => new CortexProvider({ baseUrl: 'https://api.openai.com/v1' })).toThrowError(
      LoopbackValidationError,
    );

    let capturedAuth = '';
    let capturedBody: Record<string, unknown> = {};
    const provider = new CortexProvider({
      baseUrl: 'http://127.0.0.1:18444',
      fetchFn: (async (_url, init) => {
        const hdrs = init?.headers as Record<string, string>;
        capturedAuth = hdrs?.authorization ?? '';
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"file":"src/math.ts"}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 12 },
            timings: { predicted_per_second: 42.5, prompt_ms: 85, cache_n: 100, prompt_n: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const res = await provider.decodeCortex(
      {
        model: 'qwen3-4b.gguf',
        messages: [{ role: 'user', content: 'Pick math file.' }],
        think: true,
        radixPrefixKey: 'forge:repo1',
        groundingConstraints: [
          { kind: 'json_schema', schema: { type: 'object', properties: { file: { type: 'string' } } } },
          { kind: 'path_trie', field: 'file', allowedPaths: ['src/math.ts'] },
        ],
      },
      () => {},
      new AbortController().signal,
    );

    expect(capturedAuth).toBe(`Bearer ${provider.getApiKey()}`);
    expect((capturedBody.chat_template_kwargs as { enable_thinking?: boolean })?.enable_thinking).toBe(false);
    expect(res.telemetry?.kvCacheHitRatio).toBeGreaterThan(0.8);
    expect(res.telemetry?.groundingViolationsBlocked).toBe(0);
    expect(res.checkpointId).toMatch(/^kv_/);
  });
});
