import type { ModelCapabilities } from '@sanctum/contracts';

export type ModelTier = 'minimal' | 'standard' | 'full';

export const MAX_ACTIVE_TOOLS_PER_TURN = 10;

export interface TierConfig {
  readonly tier: ModelTier;
  readonly maxSteps: number;
  readonly maxTools: number;
}

export const TIER_CONFIGS: Record<ModelTier, TierConfig> = {
  minimal: { tier: 'minimal', maxSteps: 10, maxTools: 6 },
  standard: { tier: 'standard', maxSteps: 16, maxTools: 8 },
  full: { tier: 'full', maxSteps: 24, maxTools: MAX_ACTIVE_TOOLS_PER_TURN },
};

/**
 * Select model tier (`minimal` / `standard` / `full`) from probed capabilities
 * (02-requirements.md REQ-006).
 */
export function selectModelTier(caps: ModelCapabilities): TierConfig {
  if (!caps.tools || caps.contextLength < 8192) {
    return TIER_CONFIGS.minimal;
  }
  if (caps.contextLength < 32768 || (caps.sizeBytes > 0 && caps.sizeBytes < 6_000_000_000)) {
    return TIER_CONFIGS.standard;
  }
  return TIER_CONFIGS.full;
}
