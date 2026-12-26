import type { BotMemory, MemoryEntity, UserProfileEntry } from '@sanctum/contracts';
import type { EmbeddingRow, V24Repository } from '../storage/index.js';

export interface ScoredItem<T> {
  readonly item: T;
  readonly score: number;
}

const RRF_K = 60;

export function cosineSimilarity(a: readonly number[] | Float32Array, b: readonly number[] | Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function lexicalOverlapScore(queryTokens: readonly string[], text: string): number {
  if (queryTokens.length === 0) return 0;
  const hay = text.toLowerCase();
  let hits = 0;
  for (const tok of queryTokens) {
    if (hay.includes(tok)) hits += 1;
  }
  return hits / queryTokens.length;
}

function tokenizeQuery(query: string): string[] {
  return Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter((t) => t.length >= 2),
    ),
  );
}

/**
 * Reciprocal Rank Fusion (RRF) combining lexical rank and optional local
 * embedding cosine-similarity rank (REQ-058).
 * Strictly scoped: caller passes only items belonging to the authorized scope.
 */
export function rankHybridItems<T extends { readonly id: string }>(
  items: readonly T[],
  getText: (item: T) => string,
  query: string,
  queryVector: readonly number[] | null,
  embeddingsByTargetId: ReadonlyMap<string, EmbeddingRow>,
  topK = 6,
): ScoredItem<T>[] {
  if (items.length === 0) return [];
  const queryTokens = tokenizeQuery(query);

  // 1. Lexical ranking
  const lexicalScored = items.map((item, idx) => ({
    item,
    idx,
    lex: lexicalOverlapScore(queryTokens, getText(item)),
  }));
  const lexicalSorted = [...lexicalScored].sort((a, b) => b.lex - a.lex || a.idx - b.idx);
  const lexicalRank = new Map<string, number>();
  lexicalSorted.forEach((entry, rank) => {
    if (entry.lex > 0) lexicalRank.set(entry.item.id, rank + 1);
  });

  // 2. Optional vector ranking
  const vectorRank = new Map<string, number>();
  if (queryVector && queryVector.length > 0 && embeddingsByTargetId.size > 0) {
    const vecScored: Array<{ id: string; sim: number }> = [];
    for (const item of items) {
      const emb = embeddingsByTargetId.get(item.id);
      if (!emb || emb.vector.length === 0) continue;
      const sim = cosineSimilarity(queryVector, emb.vector);
      if (sim > 0) vecScored.push({ id: item.id, sim });
    }
    vecScored.sort((a, b) => b.sim - a.sim);
    vecScored.forEach((entry, rank) => {
      vectorRank.set(entry.id, rank + 1);
    });
  }

  // 3. RRF merge
  const fused: ScoredItem<T>[] = items.map((item) => {
    const lRank = lexicalRank.get(item.id);
    const vRank = vectorRank.get(item.id);
    let score = 0;
    if (lRank !== undefined) score += 1 / (RRF_K + lRank);
    if (vRank !== undefined) score += 1 / (RRF_K + vRank);
    return { item, score };
  });

  fused.sort((a, b) => b.score - a.score);
  return fused.filter((f) => f.score > 0).slice(0, topK);
}

export interface HybridRecallResult {
  readonly userProfile: ScoredItem<UserProfileEntry>[];
  readonly botMemories: ScoredItem<BotMemory>[];
  readonly entities: ScoredItem<MemoryEntity>[];
}

export function performScopedHybridRecall(params: {
  readonly v24: V24Repository;
  readonly botId: string;
  readonly query: string;
  readonly userProfile: readonly UserProfileEntry[];
  readonly botMemories: readonly BotMemory[];
  readonly queryVector?: readonly number[] | null;
  readonly embeddingModelId?: string | null;
  readonly topK?: number;
}): HybridRecallResult {
  const topK = params.topK ?? 6;
  const entities = params.v24.listEntities(params.botId, true);

  const profileEmb = new Map<string, EmbeddingRow>();
  const botEmb = new Map<string, EmbeddingRow>();
  const entEmb = new Map<string, EmbeddingRow>();

  if (params.queryVector && params.embeddingModelId) {
    for (const e of params.v24.listEmbeddingsForScope('user_profile', null, params.embeddingModelId)) {
      profileEmb.set(e.targetId, e);
    }
    for (const e of params.v24.listEmbeddingsForScope('bot_memory', params.botId, params.embeddingModelId)) {
      botEmb.set(e.targetId, e);
    }
    for (const e of params.v24.listEmbeddingsForScope('entity', params.botId, params.embeddingModelId)) {
      entEmb.set(e.targetId, e);
    }
    for (const e of params.v24.listEmbeddingsForScope('entity', null, params.embeddingModelId)) {
      entEmb.set(e.targetId, e);
    }
  }

  return {
    userProfile: rankHybridItems(
      params.userProfile,
      (u) => `${u.category} ${u.content}`,
      params.query,
      params.queryVector ?? null,
      profileEmb,
      topK,
    ),
    botMemories: rankHybridItems(
      params.botMemories,
      (m) => `${m.category} ${m.content}`,
      params.query,
      params.queryVector ?? null,
      botEmb,
      topK,
    ),
    entities: rankHybridItems(
      entities,
      (e) => `${e.name} ${e.entityType} ${e.summary}`,
      params.query,
      params.queryVector ?? null,
      entEmb,
      topK,
    ),
  };
}
