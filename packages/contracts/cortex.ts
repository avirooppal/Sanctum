import { z } from 'zod';
import type { ChatRequest, IModelProvider, StreamDelta, TurnResult } from './interfaces.js';

/**
 * Sanctum Cortex contracts — pure TypeScript + Zod schemas (zero Node I/O).
 * Shared across renderer (telemetry/UI), daemon (RPC/policy), and core adapters/harness.
 */

export const CortexBackendSchema = z.enum(['cuda', 'vulkan', 'cpu']);
export type CortexBackend = z.infer<typeof CortexBackendSchema>;

export const HardwareTierSchema = z.enum(['compact', 'balanced', 'performance']);
export type HardwareTier = z.infer<typeof HardwareTierSchema>;

export const HardwareDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  vendor: z.enum(['nvidia', 'amd', 'intel', 'apple', 'unknown']),
  backend: CortexBackendSchema,
  isIntegrated: z.boolean(),
  dedicatedVramMb: z.number().nonnegative(),
  sharedUmaBudgetMb: z.number().nonnegative(),
});
export type HardwareDevice = z.infer<typeof HardwareDeviceSchema>;

export const HardwareTopologySchema = z.object({
  platform: z.string().min(1),
  arch: z.string().min(1),
  totalRamMb: z.number().positive(),
  freeRamMb: z.number().nonnegative(),
  cpuModel: z.string(),
  cpuLogicalCores: z.number().int().positive(),
  cpuPhysicalCores: z.number().int().positive(),
  cpuPerformanceCores: z.number().int().positive(),
  cpuEfficiencyCores: z.number().int().nonnegative(),
  devices: z.array(HardwareDeviceSchema),
  recommendedTier: HardwareTierSchema,
});
export type HardwareTopology = z.infer<typeof HardwareTopologySchema>;

export const PlacementStrategySchema = z.enum([
  'dgpu_only',
  'dgpu_cpu_overflow',
  'dgpu_igpu_pooled',
  'igpu_uma_hybrid',
  'cpu_only',
]);
export type PlacementStrategy = z.infer<typeof PlacementStrategySchema>;

export const HardwareCalibrationProfileSchema = z.object({
  fingerprint: z.string().min(1),
  calibratedAt: z.string().min(1),
  backend: CortexBackendSchema,
  strategy: PlacementStrategySchema,
  devices: z.array(z.string()),
  gpuLayers: z.number().int().nonnegative(),
  tensorSplit: z.array(z.number().positive()).optional(),
  decodeThreads: z.number().int().positive(),
  batchThreads: z.number().int().positive(),
  flashAttention: z.boolean(),
  kvCacheType: z.enum(['q8_0', 'f16']),
  measuredDecodeTokPerSec: z.number().nonnegative(),
  measuredPrefillTokPerSec: z.number().nonnegative(),
  promptLookupEnabled: z.boolean(),
});
export type HardwareCalibrationProfile = z.infer<typeof HardwareCalibrationProfileSchema>;

export const GgufModelMetadataSchema = z.object({
  filePath: z.string().min(1),
  fileSizeBytes: z.number().int().nonnegative(),
  ggufVersion: z.number().int().min(2).max(3),
  tensorCount: z.number().int().nonnegative(),
  architecture: z.string().min(1),
  modelName: z.string().nullable(),
  quantization: z.string().nullable(),
  blockCount: z.number().int().positive().nullable(),
  contextLength: z.number().int().positive().nullable(),
  embeddingLength: z.number().int().positive().nullable(),
  headCount: z.number().int().positive().nullable(),
  headCountKv: z.number().int().positive().nullable(),
  chatTemplate: z.string().nullable(),
  hasNativeTools: z.boolean(),
  hasThinkingTags: z.boolean(),
  vocabFingerprint: z.string().nullable(),
  kvBytesPerTokenQ8: z.number().int().nonnegative().nullable(),
  kvBytesPerTokenF16: z.number().int().nonnegative().nullable(),
});
export type GgufModelMetadata = z.infer<typeof GgufModelMetadataSchema>;

export const ModelFitEstimateSchema = z.object({
  fits: z.boolean(),
  strategy: PlacementStrategySchema,
  recommendedGpuLayers: z.number().int().nonnegative(),
  recommendedNumCtx: z.number().int().positive(),
  estimatedWeightMb: z.number().nonnegative(),
  estimatedKvCacheMb: z.number().nonnegative(),
  availableBudgetMb: z.number().nonnegative(),
  reason: z.string().min(1),
});
export type ModelFitEstimate = z.infer<typeof ModelFitEstimateSchema>;

/**
 * Dynamic Grounding Constraints enforced at decode time (LLGuidance / Suffix Automaton)
 * and re-verified deterministically after decode.
 */
export const GroundingConstraintSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('json_schema'),
    name: z.string().min(1).optional(),
    schema: z.record(z.unknown()),
  }),
  z.object({
    kind: z.literal('path_trie'),
    field: z.string().min(1),
    allowedPaths: z.array(z.string().min(1)).max(5000),
  }),
  z.object({
    kind: z.literal('substring_automaton'),
    field: z.string().min(1),
    sourceText: z.string().min(1),
    minChars: z.number().int().positive().optional(),
  }),
]);
export type GroundingConstraint = z.infer<typeof GroundingConstraintSchema>;

export const EntropyForkPolicySchema = z.object({
  enabled: z.boolean(),
  /** Shannon entropy threshold (bits) that triggers a batched K-way KV fork. */
  entropyThresholdBits: z.number().positive().default(1.4),
  /** Number of parallel KV branches decoded in one shared-weight batch pass. */
  branchCount: z.number().int().min(2).max(4).default(3),
  /** Cap tokens per speculative branch before verifier scoring. */
  maxForkTokens: z.number().int().min(16).max(512).default(160),
});
export type EntropyForkPolicy = z.infer<typeof EntropyForkPolicySchema>;

export const NliLabelSchema = z.enum(['entailment', 'contradiction', 'neutral']);
export type NliLabel = z.infer<typeof NliLabelSchema>;

export const NliEntailmentResultSchema = z.object({
  claim: z.string(),
  quote: z.string(),
  label: NliLabelSchema,
  confidence: z.number().min(0).max(1),
});
export type NliEntailmentResult = z.infer<typeof NliEntailmentResultSchema>;

export const CortexTelemetrySchema = z.object({
  backend: CortexBackendSchema,
  strategy: PlacementStrategySchema,
  tokensPerSec: z.number().nonnegative(),
  ttftMs: z.number().nonnegative(),
  kvCacheHitRatio: z.number().min(0).max(1),
  promptLookupAcceptanceRatio: z.number().min(0).max(1),
  branchesEvaluated: z.number().int().nonnegative(),
  groundingViolationsBlocked: z.number().int().nonnegative(),
});
export type CortexTelemetry = z.infer<typeof CortexTelemetrySchema>;

export interface CortexDecodeRequest extends ChatRequest {
  /** Stable slot/prefix key for RadixKV reuse across multi-step loops. */
  readonly radixPrefixKey?: string;
  /** Optional KV checkpoint id to resume or rewind from. */
  readonly kvCheckpointId?: string;
  /** Dynamic grounding constraints (schema + workspace path trie + source suffix automaton). */
  readonly groundingConstraints?: readonly GroundingConstraint[];
  /** Optional entropy-triggered batched KV-forking policy. */
  readonly entropyFork?: EntropyForkPolicy;
  /** Enable zero-RAM context-trie prompt-lookup speculative decoding. */
  readonly promptLookup?: boolean;
  /** Optional per-request hot-swappable LoRA adapter id. */
  readonly loraAdapterId?: string;
}

export interface CortexTurnResult extends TurnResult {
  readonly checkpointId?: string;
  readonly telemetry?: CortexTelemetry;
  /** Additional candidate branches when entropy forking was triggered. */
  readonly candidateBranches?: ReadonlyArray<{
    readonly branchIndex: number;
    readonly content: string;
    readonly checkpointId?: string;
    readonly avgLogprob?: number;
  }>;
}

/**
 * Extended local SLM provider interface implemented by Sanctum Cortex.
 * Backward compatible with `IModelProvider`; external runtimes (Ollama/LM Studio)
 * degrade gracefully when these methods are absent.
 */
export interface ICortexProvider extends IModelProvider {
  readonly supportsCortexPrimitives: true;
  decodeCortex(
    req: CortexDecodeRequest,
    onDelta: (delta: StreamDelta) => void,
    signal: AbortSignal,
  ): Promise<CortexTurnResult>;
  createKvCheckpoint(prefixKey: string): Promise<string>;
  rewindKvCheckpoint(checkpointId: string): Promise<void>;
  rankPassages?(
    query: string,
    passages: readonly string[],
    topK: number,
    signal?: AbortSignal,
  ): Promise<Array<{ readonly index: number; readonly score: number }>>;
  verifyEntailment?(
    pairs: ReadonlyArray<{ readonly claim: string; readonly quote: string }>,
    signal?: AbortSignal,
  ): Promise<NliEntailmentResult[]>;
}
