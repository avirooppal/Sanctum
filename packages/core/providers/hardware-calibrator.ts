import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import type {
  CortexBackend,
  HardwareCalibrationProfile,
  HardwareDevice,
  HardwareTier,
  HardwareTopology,
  ModelFitEstimate,
  PlacementStrategy,
} from '@sanctum/contracts';

/**
 * Silicon topology detector & empirical hardware micro-benchmark calibrator.
 *
 * Design rule ("Measured or Removed"):
 *   - Never trust static CPU thread counts or assume dGPU + iGPU pooling is faster.
 *   - Sweep candidate thread counts and device placements in a short micro-bench
 *     and cache the empirical winner.
 *   - Enable `dgpu_igpu_pooled` ONLY when measured decode tok/s beats single-device
 *     by at least `POOLING_MIN_GAIN_RATIO` (+10%).
 */

export const POOLING_MIN_GAIN_RATIO = 1.1;

export interface HardwareExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type HardwareExecFn = (
  command: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<HardwareExecResult>;

export interface DetectHardwareOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly totalRamBytes?: number;
  readonly freeRamBytes?: number;
  readonly cpus?: ReadonlyArray<{ readonly model: string; readonly speed: number }>;
  readonly exec?: HardwareExecFn;
}

const defaultExec: HardwareExecFn = (command, args, timeoutMs = 4000) =>
  new Promise((resolve) => {
    execFile(command, [...args], { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      const code =
        err && typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
          ? ((err as NodeJS.ErrnoException & { code?: number }).code ?? 1)
          : err
            ? 1
            : 0;
      resolve({
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        exitCode: code,
      });
    });
  });

function classifyVendor(name: string): HardwareDevice['vendor'] {
  const lower = name.toLowerCase();
  if (lower.includes('nvidia') || lower.includes('geforce') || lower.includes('rtx') || lower.includes('gtx') || lower.includes('quadro')) {
    return 'nvidia';
  }
  if (lower.includes('amd') || lower.includes('radeon')) {
    return 'amd';
  }
  if (lower.includes('intel') || lower.includes('iris') || lower.includes('uhd') || lower.includes('arc')) {
    return 'intel';
  }
  if (lower.includes('apple')) return 'apple';
  return 'unknown';
}

function isIntegratedGpuName(name: string, dedicatedVramMb: number): boolean {
  const lower = name.toLowerCase();
  if (
    lower.includes('iris') ||
    lower.includes('uhd graphics') ||
    lower.includes('hd graphics') ||
    lower.includes('radeon(tm) graphics') ||
    lower.includes('radeon 780m') ||
    lower.includes('radeon 890m') ||
    lower.includes('radeon 680m') ||
    lower.includes('vega 8') ||
    lower.includes('integrated')
  ) {
    return true;
  }
  // Intel Arc integrated (Core Ultra) vs discrete Arc A/B series
  if (lower.includes('intel') && lower.includes('arc') && dedicatedVramMb < 3500) {
    return true;
  }
  return dedicatedVramMb > 0 && dedicatedVramMb <= 2048 && !lower.includes('nvidia');
}

function estimateHybridCores(
  cpuModel: string,
  logicalCores: number,
  physicalCores: number,
): { pCores: number; eCores: number } {
  const safePhysical = Math.max(1, Math.min(physicalCores, logicalCores));
  // Intel 12th/13th/14th/Core Ultra hybrid topology: P-cores have HT (2 threads), E-cores have 1 thread.
  // Therefore: logical = 2 * P + E, physical = P + E  =>  P = logical - physical, E = physical - P.
  const isIntel = /intel/i.test(cpuModel);
  if (isIntel && logicalCores > safePhysical && logicalCores < safePhysical * 2) {
    const pCores = Math.max(1, logicalCores - safePhysical);
    const eCores = Math.max(0, safePhysical - pCores);
    return { pCores, eCores };
  }
  return { pCores: safePhysical, eCores: 0 };
}

function classifyHardwareTier(totalRamMb: number, devices: readonly HardwareDevice[]): HardwareTier {
  const maxDiscreteVram = devices
    .filter((d) => !d.isIntegrated)
    .reduce((max, d) => Math.max(max, d.dedicatedVramMb), 0);
  if (maxDiscreteVram >= 7800 || totalRamMb >= 24_000) {
    return 'performance';
  }
  if (totalRamMb >= 14_000 || maxDiscreteVram >= 3800) {
    return 'balanced';
  }
  return 'compact';
}

/**
 * Inspect host CPU, RAM, and GPU/iGPU topology (strictly local, zero network).
 */
export async function detectHardwareTopology(
  options: DetectHardwareOptions = {},
): Promise<HardwareTopology> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const totalRamMb = Math.round((options.totalRamBytes ?? os.totalmem()) / (1024 * 1024));
  const freeRamMb = Math.round((options.freeRamBytes ?? os.freemem()) / (1024 * 1024));
  const cpuList = options.cpus ?? os.cpus();
  const cpuLogicalCores = Math.max(1, cpuList.length);
  const cpuModel = (cpuList[0]?.model ?? 'Unknown CPU').trim();
  const exec = options.exec ?? defaultExec;

  let cpuPhysicalCores = Math.max(1, Math.floor(cpuLogicalCores / 2));
  const devices: HardwareDevice[] = [];

  if (platform === 'win32') {
    const psScript = [
      `$ErrorActionPreference='SilentlyContinue';`,
      `$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 NumberOfCores,NumberOfLogicalProcessors,Name;`,
      `$gpus = @(Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,PNPDeviceID);`,
      `[PSCustomObject]@{ cpu = $cpu; gpus = $gpus } | ConvertTo-Json -Compress -Depth 4`,
    ].join(' ');
    const res = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], 4500);
    if (res.exitCode === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout.trim()) as {
          cpu?: { NumberOfCores?: number; NumberOfLogicalProcessors?: number; Name?: string };
          gpus?: Array<{ Name?: string; AdapterRAM?: number; PNPDeviceID?: string }>;
        };
        if (typeof parsed.cpu?.NumberOfCores === 'number' && parsed.cpu.NumberOfCores > 0) {
          cpuPhysicalCores = parsed.cpu.NumberOfCores;
        }
        const rawGpus = Array.isArray(parsed.gpus) ? parsed.gpus : parsed.gpus ? [parsed.gpus] : [];
        let vulkanIdx = 0;
        let cudaIdx = 0;
        // Safe UMA shared RAM budget on laptops: <= 45% of free RAM, leaving >= 5.5 GB for OS+app
        const safeUmaBudgetMb = Math.max(
          0,
          Math.min(Math.floor(freeRamMb * 0.45), Math.max(0, totalRamMb - 5632)),
        );

        for (const gpu of rawGpus) {
          const name = (gpu.Name ?? '').trim();
          if (!name || /microsoft basic|remote desktop|virtual/i.test(name)) continue;
          const vendor = classifyVendor(name);
          const rawVramBytes = typeof gpu.AdapterRAM === 'number' && gpu.AdapterRAM > 0 ? gpu.AdapterRAM : 0;
          const dedicatedVramMb = Math.round(rawVramBytes / (1024 * 1024));
          const integrated = isIntegratedGpuName(name, dedicatedVramMb);
          const backend: CortexBackend = vendor === 'nvidia' && !integrated ? 'cuda' : 'vulkan';
          const id = backend === 'cuda' ? `CUDA${cudaIdx++}` : `Vulkan${vulkanIdx++}`;

          devices.push({
            id,
            name,
            vendor,
            backend,
            isIntegrated: integrated,
            dedicatedVramMb: integrated ? 0 : dedicatedVramMb,
            sharedUmaBudgetMb: integrated ? safeUmaBudgetMb : 0,
          });
        }
      } catch {
        // Fallback to os.cpus() defaults when CIM JSON is unavailable
      }
    }
  }

  const { pCores, eCores } = estimateHybridCores(cpuModel, cpuLogicalCores, cpuPhysicalCores);
  const recommendedTier = classifyHardwareTier(totalRamMb, devices);

  return {
    platform,
    arch,
    totalRamMb,
    freeRamMb,
    cpuModel,
    cpuLogicalCores,
    cpuPhysicalCores,
    cpuPerformanceCores: pCores,
    cpuEfficiencyCores: eCores,
    devices,
    recommendedTier,
  };
}

export interface CalibrationCandidate {
  readonly backend: CortexBackend;
  readonly strategy: PlacementStrategy;
  readonly devices: readonly string[];
  readonly gpuLayers: number;
  readonly tensorSplit?: readonly number[];
  readonly decodeThreads: number;
  readonly batchThreads: number;
}

export interface CalibrationMeasurement {
  readonly decodeTokPerSec: number;
  readonly prefillTokPerSec: number;
}

export type CalibrationBenchmarkFn = (
  candidate: CalibrationCandidate,
) => Promise<CalibrationMeasurement>;

export function computeHardwareFingerprint(topology: HardwareTopology, modelKey: string): string {
  const raw = JSON.stringify({
    cpu: topology.cpuModel,
    p: topology.cpuPerformanceCores,
    e: topology.cpuEfficiencyCores,
    ram: Math.round(topology.totalRamMb / 1024),
    devs: topology.devices.map((d) => `${d.id}:${d.name}:${d.dedicatedVramMb}`),
    modelKey,
  });
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/**
 * Build candidate hardware configurations to sweep in a 6-second micro-benchmark.
 */
export function buildCalibrationCandidates(
  topology: HardwareTopology,
  modelFit: ModelFitEstimate,
): CalibrationCandidate[] {
  const threadSet = new Set<number>();
  threadSet.add(Math.max(1, topology.cpuPerformanceCores));
  threadSet.add(Math.max(1, topology.cpuPhysicalCores));
  if (topology.cpuLogicalCores > 2) {
    threadSet.add(Math.max(2, topology.cpuLogicalCores - 2));
  }
  const threadCounts = [...threadSet].sort((a, b) => a - b);
  const batchThreads = Math.max(1, topology.cpuPhysicalCores);

  const dgpu = topology.devices.find((d) => !d.isIntegrated && d.dedicatedVramMb > 0);
  const igpu = topology.devices.find((d) => d.isIntegrated && d.sharedUmaBudgetMb > 0);

  const candidates: CalibrationCandidate[] = [];

  if (dgpu && modelFit.strategy === 'dgpu_only') {
    candidates.push({
      backend: dgpu.backend,
      strategy: 'dgpu_only',
      devices: [dgpu.id],
      gpuLayers: modelFit.recommendedGpuLayers,
      decodeThreads: Math.max(1, topology.cpuPerformanceCores),
      batchThreads,
    });
    return candidates;
  }

  if (dgpu) {
    for (const decodeThreads of threadCounts) {
      candidates.push({
        backend: dgpu.backend,
        strategy: 'dgpu_cpu_overflow',
        devices: [dgpu.id],
        gpuLayers: modelFit.recommendedGpuLayers,
        decodeThreads,
        batchThreads,
      });
    }
    if (igpu && modelFit.strategy === 'dgpu_igpu_pooled') {
      candidates.push({
        backend: 'vulkan',
        strategy: 'dgpu_igpu_pooled',
        devices: [dgpu.id, igpu.id],
        gpuLayers: modelFit.recommendedGpuLayers + 12,
        tensorSplit: [dgpu.dedicatedVramMb, igpu.sharedUmaBudgetMb],
        decodeThreads: Math.max(1, topology.cpuPerformanceCores),
        batchThreads,
      });
    }
    return candidates;
  }

  // Laptop iGPU + CPU candidates vs pure CPU sweep
  if (igpu) {
    candidates.push({
      backend: 'vulkan',
      strategy: 'igpu_uma_hybrid',
      devices: [igpu.id],
      gpuLayers: modelFit.recommendedGpuLayers,
      decodeThreads: Math.max(1, topology.cpuPerformanceCores),
      batchThreads,
    });
  }
  for (const decodeThreads of threadCounts) {
    candidates.push({
      backend: 'cpu',
      strategy: 'cpu_only',
      devices: [],
      gpuLayers: 0,
      decodeThreads,
      batchThreads,
    });
  }
  return candidates;
}

/**
 * Empirically sweep candidates and pick the fastest configuration.
 * Enforces `POOLING_MIN_GAIN_RATIO` so `dgpu_igpu_pooled` is only selected if it
 * genuinely beats single-device + CPU overflow by >= 10%.
 */
export async function calibrateHardwareConfig(
  topology: HardwareTopology,
  modelFit: ModelFitEstimate,
  modelKey: string,
  runBenchmark: CalibrationBenchmarkFn,
): Promise<HardwareCalibrationProfile> {
  const candidates = buildCalibrationCandidates(topology, modelFit);
  const scored: Array<{ candidate: CalibrationCandidate; meas: CalibrationMeasurement }> = [];

  for (const candidate of candidates) {
    try {
      const meas = await runBenchmark(candidate);
      if (Number.isFinite(meas.decodeTokPerSec) && meas.decodeTokPerSec > 0) {
        scored.push({ candidate, meas });
      }
    } catch {
      // Failed backend/device candidate is skipped cleanly
    }
  }

  if (scored.length === 0) {
    const fallback = candidates[candidates.length - 1] ?? {
      backend: 'cpu' as const,
      strategy: 'cpu_only' as const,
      devices: [],
      gpuLayers: 0,
      decodeThreads: Math.max(1, topology.cpuPerformanceCores),
      batchThreads: Math.max(1, topology.cpuPhysicalCores),
    };
    return {
      fingerprint: computeHardwareFingerprint(topology, modelKey),
      calibratedAt: new Date().toISOString(),
      backend: fallback.backend,
      strategy: fallback.strategy,
      devices: [...fallback.devices],
      gpuLayers: fallback.gpuLayers,
      ...(fallback.tensorSplit ? { tensorSplit: [...fallback.tensorSplit] } : {}),
      decodeThreads: fallback.decodeThreads,
      batchThreads: fallback.batchThreads,
      flashAttention: true,
      kvCacheType: 'q8_0',
      measuredDecodeTokPerSec: 0,
      measuredPrefillTokPerSec: 0,
      promptLookupEnabled: true,
    };
  }

  const nonPooledBest = scored
    .filter((s) => s.candidate.strategy !== 'dgpu_igpu_pooled')
    .sort((a, b) => b.meas.decodeTokPerSec - a.meas.decodeTokPerSec)[0];

  const pooledBest = scored
    .filter((s) => s.candidate.strategy === 'dgpu_igpu_pooled')
    .sort((a, b) => b.meas.decodeTokPerSec - a.meas.decodeTokPerSec)[0];

  let winner = nonPooledBest ?? pooledBest!;
  if (
    pooledBest &&
    nonPooledBest &&
    pooledBest.meas.decodeTokPerSec >= nonPooledBest.meas.decodeTokPerSec * POOLING_MIN_GAIN_RATIO
  ) {
    winner = pooledBest;
  }

  return {
    fingerprint: computeHardwareFingerprint(topology, modelKey),
    calibratedAt: new Date().toISOString(),
    backend: winner.candidate.backend,
    strategy: winner.candidate.strategy,
    devices: [...winner.candidate.devices],
    gpuLayers: winner.candidate.gpuLayers,
    ...(winner.candidate.tensorSplit ? { tensorSplit: [...winner.candidate.tensorSplit] } : {}),
    decodeThreads: winner.candidate.decodeThreads,
    batchThreads: winner.candidate.batchThreads,
    flashAttention: true,
    kvCacheType: 'q8_0',
    measuredDecodeTokPerSec: Number(winner.meas.decodeTokPerSec.toFixed(2)),
    measuredPrefillTokPerSec: Number(winner.meas.prefillTokPerSec.toFixed(2)),
    promptLookupEnabled: true,
  };
}
