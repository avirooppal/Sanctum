import type {
  IModelProvider,
  ModelProfile,
  ModelProfileTier,
  ProviderId,
  RoleId,
} from '@sanctum/contracts';
import { repairJsonString, stripThinkingTags } from './tool-call-parser.js';

export interface ModelProfileScores {
  readonly validJsonScore: number;
  readonly toolChoiceScore: number;
  readonly instructionScore: number;
  readonly multiStepScore: number;
}

export interface ProfileExecutionConfig {
  readonly tier: ModelProfileTier;
  readonly maxTools: number;
  readonly maxSteps: number;
  readonly promptStyle: 'code_driven_blanks' | 'single_step_tools' | 'multi_step_plan';
  readonly contextLength: number;
}

/**
 * Derive Basic / Standard / Advanced purely from empirical capability test scores —
 * NEVER from parameter count or model name.
 */
export function deriveProfileTier(scores: ModelProfileScores): ModelProfileTier {
  if (
    scores.validJsonScore >= 1 &&
    scores.toolChoiceScore >= 1 &&
    scores.instructionScore >= 1 &&
    scores.multiStepScore >= 1
  ) {
    return 'advanced';
  }
  if (scores.validJsonScore >= 1 && (scores.toolChoiceScore >= 1 || scores.instructionScore >= 1)) {
    return 'standard';
  }
  return 'basic';
}

/**
 * Map a saved ModelProfile (respecting user overrides) to execution settings.
 * Profiles NEVER change permissions, approvals, or done checks.
 */
export function effectiveProfileConfig(profile: ModelProfile): ProfileExecutionConfig {
  const tier = profile.userOverrideTier ?? profile.tier;
  const contextLength = profile.userOverrideContextLength ?? profile.contextLength;
  switch (tier) {
    case 'basic':
      return {
        tier: 'basic',
        maxTools: 4,
        maxSteps: 10,
        promptStyle: 'code_driven_blanks',
        contextLength,
      };
    case 'standard':
      return {
        tier: 'standard',
        maxTools: 6,
        maxSteps: 16,
        promptStyle: 'single_step_tools',
        contextLength,
      };
    case 'advanced':
      return {
        tier: 'advanced',
        maxTools: 10,
        maxSteps: 24,
        promptStyle: 'multi_step_plan',
        contextLength,
      };
  }
}

/** Plain-language warning when a model's empirical test scores are too weak for a bot role. */
export function assessModelSuitabilityForBot(
  profile: ModelProfile,
  roleId: RoleId,
): string | null {
  const tier = profile.userOverrideTier ?? profile.tier;
  if (roleId === 'coding_buddy') {
    if (profile.validJsonScore < 1 || tier === 'basic') {
      return `Model "${profile.modelId}" failed structured JSON or multi-step checks (profile: ${tier}) and may be too weak for Forge coding tasks.`;
    }
    return null;
  }
  if (roleId === 'researcher') {
    if (profile.validJsonScore < 1 || tier === 'basic') {
      return `Model "${profile.modelId}" failed structured JSON or multi-step checks (profile: ${tier}) and may struggle with Scout research reports.`;
    }
    return null;
  }
  if (roleId === 'inbox_helper') {
    if (profile.validJsonScore < 1 && profile.instructionScore < 1) {
      return `Model "${profile.modelId}" struggled with JSON and instruction checks (profile: ${tier}) and may miss Dawn inbox classifications.`;
    }
    return null;
  }
  if (roleId === 'assistant') {
    if (profile.instructionScore < 1) {
      return `Model "${profile.modelId}" struggled to follow basic instructions during testing.`;
    }
    return null;
  }
  if (profile.toolChoiceScore < 1) {
    return `Model "${profile.modelId}" failed the tool-choice test (profile: ${tier}); custom bots with tools may fall back or need a stronger model.`;
  }
  return null;
}

/**
 * Run a fast 4-check empirical capability probe against any local LLM:
 * 1. Valid JSON output
 * 2. Tool choice (native or JSON fallback)
 * 3. Following exact instructions
 * 4. Multi-step state carry-over
 */
export async function probeModelCapabilities(
  provider: IModelProvider,
  providerId: ProviderId,
  modelId: string,
  signal: AbortSignal,
): Promise<Omit<ModelProfile, 'updatedAt'>> {
  const caps = await provider.getCapabilities(modelId);
  const contextLength =
    Number.isFinite(caps.contextLength) && caps.contextLength > 0 ? caps.contextLength : 8192;

  // 1. Valid JSON test
  let validJsonScore = 0;
  try {
    const res = await provider.streamChat(
      {
        model: modelId,
        messages: [
          { role: 'system', content: 'Reply with valid JSON only.' },
          { role: 'user', content: 'Return JSON: {"ok": true, "n": 42}' },
        ],
        temperature: 0,
        maxTokens: 120,
        think: false,
        responseFormat: { type: 'json_object' },
      },
      () => {},
      signal,
    );
    const parsed = JSON.parse(repairJsonString(res.content)) as Record<string, unknown>;
    if (parsed.ok === true && parsed.n === 42) validJsonScore = 1;
  } catch {
    validJsonScore = 0;
  }

  // 2. Tool choice test (works with native tools OR JSON fallback)
  let toolChoiceScore = 0;
  try {
    const res = await provider.streamChat(
      {
        model: modelId,
        messages: [
          { role: 'system', content: 'Call the right tool to answer the user.' },
          { role: 'user', content: 'Add 2 and 3 using a tool.' },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Get weather for a city',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
          {
            name: 'add_numbers',
            description: 'Add two numbers a and b',
            parameters: {
              type: 'object',
              properties: { a: { type: 'number' }, b: { type: 'number' } },
              required: ['a', 'b'],
            },
          },
        ],
        forceJsonToolFallback: !caps.tools,
        temperature: 0,
        maxTokens: 160,
        think: false,
      },
      () => {},
      signal,
    );
    if (res.toolCalls.some((tc) => tc.name === 'add_numbers')) {
      toolChoiceScore = 1;
    }
  } catch {
    toolChoiceScore = 0;
  }

  // 3. Instruction following test
  let instructionScore = 0;
  try {
    const res = await provider.streamChat(
      {
        model: modelId,
        messages: [
          { role: 'system', content: 'Follow the user instruction exactly.' },
          { role: 'user', content: 'Reply with the single word READY and nothing else.' },
        ],
        temperature: 0,
        maxTokens: 40,
        think: false,
      },
      () => {},
      signal,
    );
    const clean = stripThinkingTags(res.content).replace(/[^A-Za-z]/g, '').toUpperCase();
    if (clean === 'READY') instructionScore = 1;
  } catch {
    instructionScore = 0;
  }

  // 4. Multi-step state carry-over test
  let multiStepScore = 0;
  try {
    const res = await provider.streamChat(
      {
        model: modelId,
        messages: [
          { role: 'system', content: 'Use the tool output from step 1 and reply with valid JSON only.' },
          { role: 'user', content: 'Look up the access code and double it.' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'p1', name: 'lookup_code', arguments: {} }],
          },
          { role: 'tool', toolCallId: 'p1', content: '{"code": 21}' },
          { role: 'user', content: 'Now return JSON: {"doubled": <number>}' },
        ],
        temperature: 0,
        maxTokens: 120,
        think: false,
        responseFormat: { type: 'json_object' },
      },
      () => {},
      signal,
    );
    const parsed = JSON.parse(repairJsonString(res.content)) as Record<string, unknown>;
    if (parsed.doubled === 42) multiStepScore = 1;
  } catch {
    multiStepScore = 0;
  }

  const tier = deriveProfileTier({
    validJsonScore,
    toolChoiceScore,
    instructionScore,
    multiStepScore,
  });

  return {
    providerId,
    modelId,
    contextLength,
    validJsonScore,
    toolChoiceScore,
    instructionScore,
    multiStepScore,
    tier,
    testedAt: new Date().toISOString(),
  };
}
