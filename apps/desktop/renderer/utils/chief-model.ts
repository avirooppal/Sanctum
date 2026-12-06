/**
 * Parse a local model's parameter count in billions (e.g. `smollm2:135m` -> 0.135,
 * `qwen3:0.6b` -> 0.6, `qwen3:4b` -> 4, `mock-qwen3:1.7b-q4` -> 1.7).
 * Returns `null` when no parameter size token is present in the model ID.
 */
export function parseModelParamsB(modelId: string | null | undefined): number | null {
  if (!modelId) return null;
  const trimmed = modelId.trim();
  if (!trimmed) return null;

  const re = /(?:^|[:\-_/\s])(\d+(?:\.\d+)?)\s*([bm])(?=$|[^a-z0-9])/gi;
  let match: RegExpExecArray | null = null;
  let lastParsed: number | null = null;

  while ((match = re.exec(trimmed)) !== null) {
    const rawNum = Number.parseFloat(match[1] ?? '');
    const unit = (match[2] ?? '').toLowerCase();
    if (!Number.isFinite(rawNum) || rawNum <= 0) continue;
    lastParsed = unit === 'm' ? rawNum / 1000 : rawNum;
  }

  return lastParsed;
}

/**
 * Returns true when the model ID encodes a parameter count strictly below
 * `minRecommendedParamsB` (empirically measured as 2B in T-25).
 */
export function isModelBelowChiefMinimum(
  modelId: string | null | undefined,
  minRecommendedParamsB: number,
): boolean {
  const paramsB = parseModelParamsB(modelId);
  if (paramsB === null) return false;
  return paramsB < minRecommendedParamsB;
}
