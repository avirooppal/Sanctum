import { z } from 'zod';

/**
 * Coding Buddy / Reviewer role contracts (spec/09-bot-roles.md §6). Pure data + schemas only.
 */

export const CodeModeSchema = z.enum(['build', 'review']);
export type CodeMode = z.infer<typeof CodeModeSchema>;

export const CodeStageSchema = z.enum([
  'explore',
  'plan',
  'edit',
  'run',
  'diagnose',
  'review_prepass',
  'review_analyze',
  'summary',
]);
export type CodeStage = z.infer<typeof CodeStageSchema>;

export const CodeSessionStatusSchema = z.enum(['running', 'completed', 'stopped', 'failed']);
export type CodeSessionStatus = z.infer<typeof CodeSessionStatusSchema>;

export const ReviewSeveritySchema = z.enum(['blocker', 'major', 'minor', 'nit']);
export type ReviewSeverity = z.infer<typeof ReviewSeveritySchema>;

export const ReviewCategorySchema = z.enum([
  'bug',
  'security',
  'perf',
  'design',
  'tests',
  'style',
]);
export type ReviewCategory = z.infer<typeof ReviewCategorySchema>;

export const ReviewVerdictSchema = z.enum(['approve', 'changes_requested']);
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const ReviewFindingStatusSchema = z.enum(['open', 'applied', 'dismissed']);
export type ReviewFindingStatus = z.infer<typeof ReviewFindingStatusSchema>;

export const ReviewFindingSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  botId: z.string().min(1),
  severity: ReviewSeveritySchema,
  category: ReviewCategorySchema,
  filePath: z.string().min(1),
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  title: z.string().min(1).max(200),
  evidence: z.string().max(1000),
  explanation: z.string().max(1000),
  suggestedPatch: z.string().nullable(),
  status: ReviewFindingStatusSchema,
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const CodeSessionSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().nullable(),
  mode: CodeModeSchema,
  workingFolder: z.string().min(1),
  status: CodeSessionStatusSchema,
  planJson: z.string().nullable(),
  verdict: ReviewVerdictSchema.nullable(),
  testSummary: z.string().nullable(),
  diffSummary: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type CodeSession = z.infer<typeof CodeSessionSchema>;

export const CodeRunOptionsSchema = z.object({
  mode: CodeModeSchema.optional(),
  diffInput: z.string().max(200_000).optional(),
  reviewTarget: z.enum(['working_tree', 'staged', 'branch', 'patch']).optional(),
  baseBranch: z.string().max(120).optional(),
  testCommand: z.string().max(300).optional(),
});
export type CodeRunOptions = z.infer<typeof CodeRunOptionsSchema>;
