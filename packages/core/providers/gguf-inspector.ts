import crypto from 'node:crypto';
import fs from 'node:fs';
import type {
  GgufModelMetadata,
  HardwareTopology,
  ModelFitEstimate,
  PlacementStrategy,
} from '@sanctum/contracts';

/**
 * Bounds-checked, seek-based GGUF v2/v3 metadata inspector.
 *
 * Reads the entire GGUF KV metadata header without loading model weights or
 * allocating multi-megabyte tokenizer arrays: large arrays (such as
 * `tokenizer.ggml.tokens`) are skipped via exact byte-offset seeks while
 * computing a compact vocab fingerprint for draft-model compatibility checks.
 */

const GGUF_MAGIC = 0x46554747; // "GGUF" little-endian
const MAX_KV_COUNT = 65_536;
const MAX_TENSOR_COUNT = 200_000;
const MAX_KEY_BYTES = 4096;
const MAX_STRING_READ_BYTES = 512 * 1024; // 512 KB cap (chat templates are typically < 16 KB)
const MAX_ARRAY_LEN = 2_000_000;
const MAX_NESTING_DEPTH = 4;

// GGUF metadata value types (spec: ggml/include/gguf.h)
const GGUF_TYPE_UINT8 = 0;
const GGUF_TYPE_INT8 = 1;
const GGUF_TYPE_UINT16 = 2;
const GGUF_TYPE_INT16 = 3;
const GGUF_TYPE_UINT32 = 4;
const GGUF_TYPE_INT32 = 5;
const GGUF_TYPE_FLOAT32 = 6;
const GGUF_TYPE_BOOL = 7;
const GGUF_TYPE_STRING = 8;
const GGUF_TYPE_ARRAY = 9;
const GGUF_TYPE_UINT64 = 10;
const GGUF_TYPE_INT64 = 11;
const GGUF_TYPE_FLOAT64 = 12;

const FIXED_SCALAR_BYTES: Readonly<Record<number, number>> = {
  [GGUF_TYPE_UINT8]: 1,
  [GGUF_TYPE_INT8]: 1,
  [GGUF_TYPE_UINT16]: 2,
  [GGUF_TYPE_INT16]: 2,
  [GGUF_TYPE_UINT32]: 4,
  [GGUF_TYPE_INT32]: 4,
  [GGUF_TYPE_FLOAT32]: 4,
  [GGUF_TYPE_BOOL]: 1,
  [GGUF_TYPE_UINT64]: 8,
  [GGUF_TYPE_INT64]: 8,
  [GGUF_TYPE_FLOAT64]: 8,
};

const FILE_TYPE_LABELS: Readonly<Record<number, string>> = {
  0: 'F32',
  1: 'F16',
  2: 'Q4_0',
  3: 'Q4_1',
  7: 'Q8_0',
  8: 'Q5_0',
  9: 'Q5_1',
  10: 'Q2_K',
  11: 'Q3_K_S',
  12: 'Q3_K_M',
  13: 'Q3_K_L',
  14: 'Q4_K_S',
  15: 'Q4_K_M',
  16: 'Q5_K_S',
  17: 'Q5_K_M',
  18: 'Q6_K',
  19: 'IQ2_XXS',
  20: 'IQ2_XS',
  21: 'IQ3_XXS',
  22: 'IQ1_S',
  23: 'IQ4_NL',
  24: 'IQ3_S',
  25: 'IQ2_S',
  26: 'IQ4_XS',
  27: 'IQ1_M',
  28: 'BF16',
};

export class GgufInspectError extends Error {
  public readonly code: string;
  constructor(message: string, code = 'invalid_gguf') {
    super(message);
    this.name = 'GgufInspectError';
    this.code = code;
  }
}

class BoundedFileCursor {
  public offset = 0;
  private readonly scratch = Buffer.allocUnsafe(8);

  constructor(
    private readonly fd: number,
    public readonly fileSize: number,
  ) {}

  private assertRemaining(bytes: number): void {
    if (bytes < 0 || !Number.isFinite(bytes) || this.offset + bytes > this.fileSize) {
      throw new GgufInspectError(
        `GGUF truncated or out-of-bounds read at offset ${this.offset} (requested ${bytes}, fileSize ${this.fileSize}).`,
        'gguf_out_of_bounds',
      );
    }
  }

  public skip(bytes: number): void {
    this.assertRemaining(bytes);
    this.offset += bytes;
  }

  public readBytes(bytes: number): Buffer {
    this.assertRemaining(bytes);
    const buf = Buffer.allocUnsafe(bytes);
    let total = 0;
    while (total < bytes) {
      const n = fs.readSync(this.fd, buf, total, bytes - total, this.offset + total);
      if (n <= 0) {
        throw new GgufInspectError('Unexpected EOF while reading GGUF header.', 'gguf_eof');
      }
      total += n;
    }
    this.offset += bytes;
    return buf;
  }

  public readUInt8(): number {
    this.assertRemaining(1);
    fs.readSync(this.fd, this.scratch, 0, 1, this.offset);
    this.offset += 1;
    return this.scratch.readUInt8(0);
  }

  public readUInt32(): number {
    this.assertRemaining(4);
    fs.readSync(this.fd, this.scratch, 0, 4, this.offset);
    this.offset += 4;
    return this.scratch.readUInt32LE(0);
  }

  public readInt32(): number {
    this.assertRemaining(4);
    fs.readSync(this.fd, this.scratch, 0, 4, this.offset);
    this.offset += 4;
    return this.scratch.readInt32LE(0);
  }

  public readUInt64AsNumber(): number {
    this.assertRemaining(8);
    fs.readSync(this.fd, this.scratch, 0, 8, this.offset);
    this.offset += 8;
    const big = this.scratch.readBigUInt64LE(0);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new GgufInspectError(`GGUF uint64 value exceeds safe integer range: ${big.toString()}`, 'gguf_overflow');
    }
    return Number(big);
  }

  public readString(maxBytes: number): string {
    const len = this.readUInt64AsNumber();
    if (len > maxBytes) {
      throw new GgufInspectError(
        `GGUF string length ${len} exceeds safety limit ${maxBytes}.`,
        'gguf_string_too_large',
      );
    }
    if (len === 0) return '';
    return this.readBytes(len).toString('utf8');
  }

  public skipString(maxBytes = 16 * 1024 * 1024): void {
    const len = this.readUInt64AsNumber();
    if (len > maxBytes) {
      throw new GgufInspectError(`GGUF skipped string length ${len} exceeds safety limit.`, 'gguf_string_too_large');
    }
    this.skip(len);
  }
}

function readOrSkipValue(
  cursor: BoundedFileCursor,
  valueType: number,
  capture: boolean,
  fingerprintArray: boolean,
  depth = 0,
): { value: unknown; arrayFingerprint?: string } {
  if (depth > MAX_NESTING_DEPTH) {
    throw new GgufInspectError('GGUF metadata array nesting too deep.', 'gguf_nesting_limit');
  }

  const fixedSize = FIXED_SCALAR_BYTES[valueType];
  if (fixedSize !== undefined) {
    if (!capture) {
      cursor.skip(fixedSize);
      return { value: undefined };
    }
    switch (valueType) {
      case GGUF_TYPE_UINT8:
        return { value: cursor.readUInt8() };
      case GGUF_TYPE_BOOL:
        return { value: cursor.readUInt8() !== 0 };
      case GGUF_TYPE_UINT32:
        return { value: cursor.readUInt32() };
      case GGUF_TYPE_INT32:
        return { value: cursor.readInt32() };
      case GGUF_TYPE_UINT64:
        return { value: cursor.readUInt64AsNumber() };
      default: {
        const raw = cursor.readBytes(fixedSize);
        if (valueType === GGUF_TYPE_INT8) return { value: raw.readInt8(0) };
        if (valueType === GGUF_TYPE_UINT16) return { value: raw.readUInt16LE(0) };
        if (valueType === GGUF_TYPE_INT16) return { value: raw.readInt16LE(0) };
        if (valueType === GGUF_TYPE_FLOAT32) return { value: raw.readFloatLE(0) };
        if (valueType === GGUF_TYPE_FLOAT64) return { value: raw.readDoubleLE(0) };
        return { value: Number(raw.readBigInt64LE(0)) };
      }
    }
  }

  if (valueType === GGUF_TYPE_STRING) {
    if (capture) {
      return { value: cursor.readString(MAX_STRING_READ_BYTES) };
    }
    cursor.skipString();
    return { value: undefined };
  }

  if (valueType === GGUF_TYPE_ARRAY) {
    const elemType = cursor.readUInt32();
    const count = cursor.readUInt64AsNumber();
    if (count > MAX_ARRAY_LEN) {
      throw new GgufInspectError(
        `GGUF array length ${count} exceeds safety limit ${MAX_ARRAY_LEN}.`,
        'gguf_array_too_large',
      );
    }

    const elemFixed = FIXED_SCALAR_BYTES[elemType];
    if (elemFixed !== undefined) {
      const byteSpan = count * elemFixed;
      cursor.skip(byteSpan);
      return { value: undefined };
    }

    // String arrays (e.g. tokenizer.ggml.tokens): seek past elements while optionally hashing header + sample tokens
    const hash = fingerprintArray ? crypto.createHash('sha256') : null;
    if (hash) {
      hash.update(`arr:${elemType}:${count}:`);
    }
    for (let i = 0; i < count; i += 1) {
      if (elemType === GGUF_TYPE_STRING) {
        const shouldSample = Boolean(hash && (i < 16 || i >= count - 16));
        if (shouldSample) {
          const sampleStr = cursor.readString(4096);
          hash!.update(sampleStr);
          hash!.update('\0');
        } else {
          cursor.skipString();
        }
      } else {
        readOrSkipValue(cursor, elemType, false, false, depth + 1);
      }
    }
    return {
      value: undefined,
      ...(hash ? { arrayFingerprint: hash.digest('hex').slice(0, 16) } : {}),
    };
  }

  throw new GgufInspectError(`Unknown GGUF metadata value type: ${valueType}`, 'gguf_unknown_type');
}

function shouldCaptureKey(key: string): boolean {
  return (
    key === 'general.architecture' ||
    key === 'general.name' ||
    key === 'general.file_type' ||
    key === 'tokenizer.chat_template' ||
    key.endsWith('.block_count') ||
    key.endsWith('.context_length') ||
    key.endsWith('.embedding_length') ||
    key.endsWith('.attention.head_count') ||
    key.endsWith('.attention.head_count_kv')
  );
}

function asPositiveInt(val: unknown): number | null {
  return typeof val === 'number' && Number.isInteger(val) && val > 0 ? val : null;
}

/**
 * Inspect any local `.gguf` file via bounds-checked seeking (never loads weights).
 */
export function inspectGgufFile(filePath: string): GgufModelMetadata {
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size < 24) {
    throw new GgufInspectError('File is not a valid GGUF model (too small).', 'gguf_too_small');
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const cursor = new BoundedFileCursor(fd, stat.size);
    const magic = cursor.readUInt32();
    if (magic !== GGUF_MAGIC) {
      throw new GgufInspectError(`Invalid GGUF magic header: 0x${magic.toString(16)}`, 'gguf_bad_magic');
    }
    const version = cursor.readUInt32();
    if (version !== 2 && version !== 3) {
      throw new GgufInspectError(`Unsupported GGUF version ${version} (expected 2 or 3).`, 'gguf_bad_version');
    }
    const tensorCount = cursor.readUInt64AsNumber();
    const kvCount = cursor.readUInt64AsNumber();
    if (tensorCount > MAX_TENSOR_COUNT) {
      throw new GgufInspectError(`GGUF tensor count ${tensorCount} exceeds safety limit.`, 'gguf_tensor_limit');
    }
    if (kvCount > MAX_KV_COUNT) {
      throw new GgufInspectError(`GGUF metadata count ${kvCount} exceeds safety limit.`, 'gguf_kv_limit');
    }

    const captured = new Map<string, unknown>();
    let vocabFingerprint: string | null = null;

    for (let i = 0; i < kvCount; i += 1) {
      const key = cursor.readString(MAX_KEY_BYTES);
      const valueType = cursor.readUInt32();
      const capture = shouldCaptureKey(key);
      const fingerprintVocab = key === 'tokenizer.ggml.tokens';
      const res = readOrSkipValue(cursor, valueType, capture, fingerprintVocab, 0);
      if (capture) {
        captured.set(key, res.value);
      }
      if (fingerprintVocab && res.arrayFingerprint) {
        vocabFingerprint = res.arrayFingerprint;
      }
    }

    const architecture =
      typeof captured.get('general.architecture') === 'string' &&
      (captured.get('general.architecture') as string).trim()
        ? (captured.get('general.architecture') as string).trim()
        : 'unknown';
    const modelName =
      typeof captured.get('general.name') === 'string'
        ? (captured.get('general.name') as string).trim() || null
        : null;
    const fileTypeNum = asPositiveInt(captured.get('general.file_type'));
    const quantization =
      fileTypeNum !== null ? (FILE_TYPE_LABELS[fileTypeNum] ?? `type_${fileTypeNum}`) : null;

    const getArchInt = (suffix: string): number | null => {
      const direct = asPositiveInt(captured.get(`${architecture}.${suffix}`));
      if (direct !== null) return direct;
      for (const [k, v] of captured.entries()) {
        if (k.endsWith(`.${suffix}`)) {
          const n = asPositiveInt(v);
          if (n !== null) return n;
        }
      }
      return null;
    };

    const blockCount = getArchInt('block_count');
    const contextLength = getArchInt('context_length');
    const embeddingLength = getArchInt('embedding_length');
    const headCount = getArchInt('attention.head_count');
    const headCountKv = getArchInt('attention.head_count_kv') ?? headCount;

    const chatTemplate =
      typeof captured.get('tokenizer.chat_template') === 'string'
        ? (captured.get('tokenizer.chat_template') as string)
        : null;

    const hasNativeTools = Boolean(
      chatTemplate &&
        (chatTemplate.includes('tools') ||
          chatTemplate.includes('tool_call') ||
          chatTemplate.includes('function_call')),
    );
    const hasThinkingTags = Boolean(
      chatTemplate && (chatTemplate.includes('<think>') || chatTemplate.includes('enable_thinking')),
    );

    let kvBytesPerTokenF16: number | null = null;
    let kvBytesPerTokenQ8: number | null = null;
    if (blockCount && embeddingLength && headCount && headCountKv) {
      const headDim = Math.max(1, Math.floor(embeddingLength / headCount));
      // K + V tensors across all layers
      kvBytesPerTokenF16 = 2 * blockCount * headCountKv * headDim * 2;
      kvBytesPerTokenQ8 = Math.ceil(2 * blockCount * headCountKv * headDim * 1.0625);
    }

    return {
      filePath,
      fileSizeBytes: stat.size,
      ggufVersion: version,
      tensorCount,
      architecture,
      modelName,
      quantization,
      blockCount,
      contextLength,
      embeddingLength,
      headCount,
      headCountKv,
      chatTemplate,
      hasNativeTools,
      hasThinkingTags,
      vocabFingerprint,
      kvBytesPerTokenQ8,
      kvBytesPerTokenF16,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Pure, deterministic fit & placement estimator for ANY GGUF model on ANY hardware topology.
 * Never assumes GPU+iGPU pooling is faster — marks `dgpu_igpu_pooled` only as a candidate
 * when a model overflows dGPU VRAM and an iGPU UMA budget exists (verified by hardware-calibrator).
 */
export function estimateModelFit(
  meta: Pick<
    GgufModelMetadata,
    'fileSizeBytes' | 'blockCount' | 'contextLength' | 'kvBytesPerTokenQ8'
  >,
  topology: HardwareTopology,
  targetNumCtx?: number,
): ModelFitEstimate {
  const ramCapCtx = topology.totalRamMb <= 16_896 ? 8192 : topology.totalRamMb <= 33_280 ? 16_384 : 32_768;
  const modelCtx = meta.contextLength ?? 8192;
  const recommendedNumCtx = Math.max(
    2048,
    Math.min(targetNumCtx ?? modelCtx, modelCtx, ramCapCtx),
  );

  const estimatedWeightMb = Math.ceil(meta.fileSizeBytes / (1024 * 1024));
  const kvPerTok = meta.kvBytesPerTokenQ8 ?? 131_072; // fallback ~128 KB/tok
  const estimatedKvCacheMb = Math.ceil((kvPerTok * recommendedNumCtx) / (1024 * 1024));
  const runtimeOverheadMb = 384;
  const totalNeededMb = estimatedWeightMb + estimatedKvCacheMb + runtimeOverheadMb;
  const totalLayers = meta.blockCount ?? 32;

  const discreteGpus = topology.devices
    .filter((d) => !d.isIntegrated && d.dedicatedVramMb > 0)
    .sort((a, b) => b.dedicatedVramMb - a.dedicatedVramMb);
  const integratedGpus = topology.devices
    .filter((d) => d.isIntegrated && d.sharedUmaBudgetMb > 0)
    .sort((a, b) => b.sharedUmaBudgetMb - a.sharedUmaBudgetMb);

  const primaryDgpu = discreteGpus[0];
  const primaryIgpu = integratedGpus[0];
  // Keep >= 4.5 GB headroom for Windows + Electron + SQLite on 16 GB laptops
  const safeCpuRamBudgetMb = Math.max(1024, Math.floor(topology.totalRamMb * 0.65));

  if (primaryDgpu && primaryDgpu.dedicatedVramMb >= totalNeededMb) {
    return {
      fits: true,
      strategy: 'dgpu_only',
      recommendedGpuLayers: totalLayers + 1,
      recommendedNumCtx,
      estimatedWeightMb,
      estimatedKvCacheMb,
      availableBudgetMb: primaryDgpu.dedicatedVramMb,
      reason: `Fits 100% inside ${primaryDgpu.name} VRAM (${primaryDgpu.dedicatedVramMb} MB).`,
    };
  }

  if (primaryDgpu) {
    const usableVram = Math.max(0, primaryDgpu.dedicatedVramMb - estimatedKvCacheMb - 256);
    const ratio = estimatedWeightMb > 0 ? Math.min(1, usableVram / estimatedWeightMb) : 0;
    const dgpuLayers = Math.max(0, Math.floor(totalLayers * ratio));
    const pooledBudget =
      primaryDgpu.dedicatedVramMb + (primaryIgpu ? primaryIgpu.sharedUmaBudgetMb : 0);

    let strategy: PlacementStrategy = 'dgpu_cpu_overflow';
    let reason = `Offloads ${dgpuLayers}/${totalLayers} layers to ${primaryDgpu.name}, remainder on CPU.`;
    if (primaryIgpu && pooledBudget >= totalNeededMb) {
      strategy = 'dgpu_igpu_pooled';
      reason = `Exceeds ${primaryDgpu.name} VRAM; eligible for dGPU + ${primaryIgpu.name} pooling or CPU overflow (selected by micro-benchmark).`;
    }

    const totalSystemBudget = primaryDgpu.dedicatedVramMb + safeCpuRamBudgetMb;
    return {
      fits: totalNeededMb <= totalSystemBudget,
      strategy,
      recommendedGpuLayers: dgpuLayers,
      recommendedNumCtx,
      estimatedWeightMb,
      estimatedKvCacheMb,
      availableBudgetMb: totalSystemBudget,
      reason,
    };
  }

  if (primaryIgpu && primaryIgpu.sharedUmaBudgetMb >= 1024) {
    const usableUma = Math.max(0, primaryIgpu.sharedUmaBudgetMb - estimatedKvCacheMb - 256);
    const ratio = estimatedWeightMb > 0 ? Math.min(1, usableUma / estimatedWeightMb) : 0;
    const igpuLayers = Math.max(0, Math.floor(totalLayers * ratio));
    return {
      fits: totalNeededMb <= safeCpuRamBudgetMb,
      strategy: 'igpu_uma_hybrid',
      recommendedGpuLayers: igpuLayers,
      recommendedNumCtx,
      estimatedWeightMb,
      estimatedKvCacheMb,
      availableBudgetMb: safeCpuRamBudgetMb,
      reason: `Laptop UMA hybrid: Vulkan prefill + up to ${igpuLayers}/${totalLayers} layers on ${primaryIgpu.name}, decode calibrated with CPU.`,
    };
  }

  return {
    fits: totalNeededMb <= safeCpuRamBudgetMb,
    strategy: 'cpu_only',
    recommendedGpuLayers: 0,
    recommendedNumCtx,
    estimatedWeightMb,
    estimatedKvCacheMb,
    availableBudgetMb: safeCpuRamBudgetMb,
    reason:
      totalNeededMb <= safeCpuRamBudgetMb
        ? `Runs on CPU (${topology.cpuPerformanceCores}P/${topology.cpuEfficiencyCores}E cores, ${safeCpuRamBudgetMb} MB RAM budget).`
        : `Model + KV cache (${totalNeededMb} MB) exceeds safe RAM budget (${safeCpuRamBudgetMb} MB); use a smaller quantization or model.`,
  };
}
