import type {
  EntityScope,
  IModelProvider,
  MemoryEntity,
  MemoryRelation,
} from '@sanctum/contracts';
import type { V24Repository } from '../storage/index.js';
import { repairJsonString, stripThinkingTags } from '../harness/tool-call-parser.js';

export interface ExtractedEntityBatch {
  readonly entities: MemoryEntity[];
  readonly relations: MemoryRelation[];
}

interface RawExtractedPayload {
  entities?: Array<{
    name?: string;
    type?: string;
    summary?: string;
  }>;
  relations?: Array<{
    source?: string;
    relation?: string;
    target?: string;
  }>;
}

/**
 * Lightweight P1 background entity-relation extractor (REQ-058).
 * Parses strict JSON (max 5 entities, max 5 relations), scrubs text,
 * and enforces taint protection so tainted runs never overwrite trusted entities.
 */
export async function extractAndPersistEntities(params: {
  readonly v24: V24Repository;
  readonly provider: IModelProvider;
  readonly modelId: string;
  readonly scope: EntityScope;
  readonly botId: string | null;
  readonly userText: string;
  readonly assistantText: string;
  readonly tainted: boolean;
  readonly scrubText?: (text: string) => string;
  readonly signal: AbortSignal;
}): Promise<ExtractedEntityBatch> {
  const scrub = params.scrubText ?? ((s: string) => s);
  const res = await params.provider.streamChat(
    {
      model: params.modelId,
      temperature: 0,
      maxTokens: 320,
      think: false,
      responseFormat: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'Extract up to 5 key named entities (projects, tools, people, preferences) and up to 5 relations from the exchange. Reply ONLY with JSON: {"entities":[{"name":"","type":"","summary":""}],"relations":[{"source":"","relation":"","target":""}]}. Never include passwords or tokens.',
        },
        {
          role: 'user',
          content: `User: ${scrub(params.userText).slice(0, 800)}\nAssistant: ${scrub(params.assistantText).slice(0, 800)}`,
        },
      ],
    },
    () => undefined,
    params.signal,
  );

  if (params.signal.aborted || !res.content.trim()) {
    return { entities: [], relations: [] };
  }

  const cleaned = stripThinkingTags(res.content).trim();
  let parsed: RawExtractedPayload | null = null;
  try {
    parsed = JSON.parse(cleaned) as RawExtractedPayload;
  } catch {
    const repaired = repairJsonString(cleaned);
    if (repaired) {
      try {
        parsed = JSON.parse(repaired) as RawExtractedPayload;
      } catch {
        parsed = null;
      }
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { entities: [], relations: [] };
  }

  const savedEntities: MemoryEntity[] = [];
  const byCanonical = new Map<string, MemoryEntity>();

  for (const raw of (parsed.entities ?? []).slice(0, 5)) {
    const name = typeof raw?.name === 'string' ? scrub(raw.name).trim() : '';
    const summary = typeof raw?.summary === 'string' ? scrub(raw.summary).trim() : '';
    const entityType = typeof raw?.type === 'string' ? scrub(raw.type).trim() : 'concept';
    if (!name || !summary) continue;
    const ent = params.v24.upsertEntity({
      scope: params.scope,
      botId: params.scope === 'bot' ? params.botId : null,
      name: name.slice(0, 80),
      entityType: entityType.slice(0, 40) || 'concept',
      summary: summary.slice(0, 240),
      provenance: params.tainted ? 'tainted_run' : 'conversation',
      tainted: params.tainted,
    });
    savedEntities.push(ent);
    byCanonical.set(ent.canonicalName, ent);
  }

  const savedRelations: MemoryRelation[] = [];
  for (const raw of (parsed.relations ?? []).slice(0, 5)) {
    const srcName = typeof raw?.source === 'string' ? raw.source.trim().toLowerCase() : '';
    const tgtName = typeof raw?.target === 'string' ? raw.target.trim().toLowerCase() : '';
    const relName = typeof raw?.relation === 'string' ? scrub(raw.relation).trim() : '';
    if (!srcName || !tgtName || !relName) continue;
    const src = byCanonical.get(srcName);
    const tgt = byCanonical.get(tgtName);
    if (!src || !tgt || src.id === tgt.id) continue;
    const rel = params.v24.upsertRelation({
      scope: params.scope,
      botId: params.scope === 'bot' ? params.botId : null,
      sourceEntityId: src.id,
      relation: relName.slice(0, 60),
      targetEntityId: tgt.id,
      tainted: params.tainted,
    });
    savedRelations.push(rel);
  }

  return { entities: savedEntities, relations: savedRelations };
}
