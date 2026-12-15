import { z } from 'zod';

/**
 * Researcher role contracts (spec/09-bot-roles.md §4, §9). Pure data + schemas only.
 */

export const ResearchStageSchema = z.enum([
  'scope',
  'plan',
  'search',
  'read',
  'verify',
  'synthesize',
  'cite_check',
  'report',
]);
export type ResearchStage = z.infer<typeof ResearchStageSchema>;

export const ResearchStageStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'skipped',
  'failed',
]);
export type ResearchStageStatus = z.infer<typeof ResearchStageStatusSchema>;

export const StageUpdateSchema = z.object({
  jobId: z.string().min(1),
  stage: ResearchStageSchema,
  status: ResearchStageStatusSchema,
  message: z.string().optional(),
  progress: z.number().min(0).max(1).optional(),
  detail: z.record(z.unknown()).optional(),
});
export type StageUpdate = z.infer<typeof StageUpdateSchema>;

export const ResearchDepthSchema = z.enum(['quick', 'deep']);
export type ResearchDepth = z.infer<typeof ResearchDepthSchema>;

export const ResearchBriefSchema = z.object({
  question: z.string().min(1),
  depth: ResearchDepthSchema.default('deep'),
  timeRange: z.string().nullable().default(null),
  mustCover: z.array(z.string()).default([]),
  outputFormat: z.literal('markdown').default('markdown'),
});
export type ResearchBrief = z.infer<typeof ResearchBriefSchema>;

export const ResearchSubQuestionStatusSchema = z.enum([
  'pending',
  'searching',
  'reading',
  'verified',
  'gap',
  'done',
]);
export type ResearchSubQuestionStatus = z.infer<typeof ResearchSubQuestionStatusSchema>;

export const ResearchSubQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  status: ResearchSubQuestionStatusSchema.default('pending'),
  round: z.number().int().nonnegative().default(0),
});
export type ResearchSubQuestion = z.infer<typeof ResearchSubQuestionSchema>;

export const ResearchPlanSchema = z.object({
  subQuestions: z.array(ResearchSubQuestionSchema).min(1).max(12),
});
export type ResearchPlan = z.infer<typeof ResearchPlanSchema>;

export const ResearchJobStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'stopped',
  'failed',
]);
export type ResearchJobStatus = z.infer<typeof ResearchJobStatusSchema>;

export const ResearchBudgetLimitsSchema = z.object({
  maxQueries: z.number().int().positive(),
  maxSources: z.number().int().positive(),
  maxFollowUpRounds: z.number().int().nonnegative(),
  maxChunksPerSource: z.number().int().positive(),
});
export type ResearchBudgetLimits = z.infer<typeof ResearchBudgetLimitsSchema>;

export const ResearchSearchQuerySchema = z.object({
  subqId: z.string().min(1),
  query: z.string().min(1),
});
export type ResearchSearchQuery = z.infer<typeof ResearchSearchQuerySchema>;

export const ResearchCandidateSchema = z.object({
  url: z.string().min(1),
  title: z.string(),
  snippet: z.string(),
  domain: z.string(),
  subqId: z.string().min(1),
  score: z.number().optional(),
});
export type ResearchCandidate = z.infer<typeof ResearchCandidateSchema>;

export const ResearchJobBudgetSchema = z.object({
  maxQueries: z.number().int().positive(),
  maxSources: z.number().int().positive(),
  maxFollowUpRounds: z.number().int().nonnegative(),
  maxChunksPerSource: z.number().int().positive(),
  queriesRun: z.number().int().nonnegative().default(0),
  sourceCount: z.number().int().nonnegative().default(0),
  claimCount: z.number().int().nonnegative().default(0),
  followUpRounds: z.number().int().nonnegative().default(0),
  completedStages: z.array(ResearchStageSchema).default([]),
  searchQueries: z.array(ResearchSearchQuerySchema).default([]),
  candidates: z.array(ResearchCandidateSchema).default([]),
  synthesisSections: z.record(z.string()).default({}),
  warnings: z.array(z.string()).default([]),
});
export type ResearchJobBudget = z.infer<typeof ResearchJobBudgetSchema>;

export const ResearchSourceSchema = z.object({
  id: z.string().min(1),
  jobId: z.string().min(1),
  url: z.string().min(1),
  canonicalUrl: z.string().min(1),
  domain: z.string().min(1),
  title: z.string(),
  fetchedAt: z.string().min(1),
  contentHash: z.string().min(1),
  textPath: z.string().min(1),
  reliability: z.string().min(1),
});
export type ResearchSource = z.infer<typeof ResearchSourceSchema>;

export const ResearchClaimSchema = z.object({
  id: z.string().min(1),
  jobId: z.string().min(1),
  sourceId: z.string().min(1),
  quote: z.string().min(1),
  claim: z.string().min(1),
  subqId: z.string().min(1),
  supportsFinal: z.boolean(),
});
export type ResearchClaim = z.infer<typeof ResearchClaimSchema>;

export const ResearchJobSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().min(1).nullable(),
  brief: ResearchBriefSchema,
  plan: ResearchPlanSchema.nullable(),
  status: ResearchJobStatusSchema,
  stage: ResearchStageSchema,
  budget: ResearchJobBudgetSchema,
  reportPath: z.string().min(1).nullable(),
  startedAt: z.string().min(1),
  finishedAt: z.string().nullable(),
});
export type ResearchJob = z.infer<typeof ResearchJobSchema>;

export const ResearchRunOptionsSchema = z.object({
  depth: ResearchDepthSchema.optional(),
  timeRange: z.string().max(120).nullable().optional(),
  mustCover: z.array(z.string().max(300)).max(8).optional(),
  autoApprovePlan: z.boolean().optional(),
});
export type ResearchRunOptions = z.infer<typeof ResearchRunOptionsSchema>;

export const ResearchCitationSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  claimId: z.string().min(1),
  sourceIndex: z.number().int().positive(),
  number: z.number().int().positive(),
  quote: z.string(),
  claim: z.string(),
  subQuestionId: z.string().min(1),
});
export type ResearchCitation = z.infer<typeof ResearchCitationSchema>;

export const ResearchFindingSchema = z.object({
  subQuestionId: z.string().min(1),
  question: z.string(),
  status: ResearchSubQuestionStatusSchema,
  text: z.string(),
  citationIds: z.array(z.string()),
  sourceIndexes: z.array(z.number().int().positive()),
});
export type ResearchFinding = z.infer<typeof ResearchFindingSchema>;

export const ResearchConflictSchema = z.object({
  description: z.string(),
  claimIds: z.array(z.string()),
  sourceIndexes: z.array(z.number().int().positive()),
});
export type ResearchConflict = z.infer<typeof ResearchConflictSchema>;

export const ResearchReportSourceSchema = z.object({
  index: z.number().int().positive(),
  id: z.string().min(1),
  title: z.string(),
  url: z.string().min(1),
  domain: z.string().min(1),
  fetchedAt: z.string().min(1),
  reliability: z.string().min(1),
});
export type ResearchReportSource = z.infer<typeof ResearchReportSourceSchema>;

export const ResearchCitationCheckSchema = z.object({
  ok: z.boolean(),
  totalCitations: z.number().int().nonnegative(),
  unresolvedCitationIds: z.array(z.string()),
  invalidQuoteClaimIds: z.array(z.string()),
  uncitedSentences: z.number().int().nonnegative(),
  removedSentences: z.number().int().nonnegative(),
  repairPasses: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});
export type ResearchCitationCheck = z.infer<typeof ResearchCitationCheckSchema>;

export const ResearchReportMethodSchema = z.object({
  depth: ResearchDepthSchema,
  queriesRun: z.number().int().nonnegative(),
  sourceCount: z.number().int().nonnegative(),
  claimCount: z.number().int().nonnegative(),
  supportedClaimCount: z.number().int().nonnegative(),
  singleSourceClaimCount: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  stagesCompleted: z.array(ResearchStageSchema),
});
export type ResearchReportMethod = z.infer<typeof ResearchReportMethodSchema>;

export const ResearchReportSchema = z.object({
  jobId: z.string().min(1),
  botId: z.string().min(1),
  question: z.string().min(1),
  title: z.string().min(1),
  depth: ResearchDepthSchema,
  summary: z.string(),
  findings: z.array(ResearchFindingSchema),
  conflicts: z.array(ResearchConflictSchema),
  gaps: z.array(z.string()),
  uncertainties: z.array(z.string()),
  sources: z.array(ResearchReportSourceSchema),
  citations: z.array(ResearchCitationSchema),
  method: ResearchReportMethodSchema,
  warnings: z.array(z.string()),
  citationCheck: ResearchCitationCheckSchema,
  markdown: z.string(),
  generatedAt: z.string().min(1),
  partial: z.boolean(),
});
export type ResearchReport = z.infer<typeof ResearchReportSchema>;

export const ArtifactDescriptorSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  title: z.string(),
  path: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  jobId: z.string().min(1).optional(),
  createdAt: z.string().min(1).optional(),
});
export type ArtifactDescriptor = z.infer<typeof ArtifactDescriptorSchema>;
