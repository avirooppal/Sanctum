import { z } from 'zod';
import { IsoTimestampSchema } from './domain.js';

export const ContextSlotNameSchema = z.enum([
  'system',
  'user_profile',
  'bot_memory',
  'entity_graph',
  'rolling_summary',
  'recent_turns',
  'rag_web',
]);
export type ContextSlotName = z.infer<typeof ContextSlotNameSchema>;

export const ContextSlotUsageSchema = z.object({
  slot: ContextSlotNameSchema,
  allocatedTokens: z.number().int().nonnegative(),
  usedTokens: z.number().int().nonnegative(),
  truncated: z.boolean(),
  tainted: z.boolean(),
  itemCount: z.number().int().nonnegative(),
});
export type ContextSlotUsage = z.infer<typeof ContextSlotUsageSchema>;

export const RecalledMemoryKindSchema = z.enum(['user_profile', 'bot_memory', 'entity']);
export type RecalledMemoryKind = z.infer<typeof RecalledMemoryKindSchema>;

export const RecalledMemoryRefSchema = z.object({
  kind: RecalledMemoryKindSchema,
  id: z.string().min(1),
  label: z.string().min(1),
  snippet: z.string(),
  score: z.number().nonnegative(),
  tainted: z.boolean(),
});
export type RecalledMemoryRef = z.infer<typeof RecalledMemoryRefSchema>;

export const ContextBreakdownSchema = z.object({
  runId: z.string().min(1),
  threadId: z.string().min(1),
  botId: z.string().min(1),
  contextLimitTokens: z.number().int().positive(),
  totalUsedTokens: z.number().int().nonnegative(),
  slots: z.array(ContextSlotUsageSchema),
  recalledItems: z.array(RecalledMemoryRefSchema),
  createdAt: IsoTimestampSchema,
});
export type ContextBreakdown = z.infer<typeof ContextBreakdownSchema>;

export const EntityScopeSchema = z.enum(['global', 'bot']);
export type EntityScope = z.infer<typeof EntityScopeSchema>;

export const MemoryEntitySchema = z.object({
  id: z.string().min(1),
  scope: EntityScopeSchema,
  botId: z.string().nullable(),
  name: z.string().min(1),
  canonicalName: z.string().min(1),
  entityType: z.string().min(1),
  summary: z.string(),
  provenance: z.string().min(1),
  tainted: z.boolean(),
  mentionCount: z.number().int().positive(),
  lastSeenAt: IsoTimestampSchema,
  createdAt: IsoTimestampSchema,
});
export type MemoryEntity = z.infer<typeof MemoryEntitySchema>;

export const MemoryRelationSchema = z.object({
  id: z.string().min(1),
  scope: EntityScopeSchema,
  botId: z.string().nullable(),
  sourceEntityId: z.string().min(1),
  relation: z.string().min(1),
  targetEntityId: z.string().min(1),
  tainted: z.boolean(),
  updatedAt: IsoTimestampSchema,
});
export type MemoryRelation = z.infer<typeof MemoryRelationSchema>;
