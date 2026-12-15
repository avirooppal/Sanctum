import { z } from 'zod';

/**
 * Inbox Helper role contracts (spec/09-bot-roles.md §5). Pure data + schemas only.
 */

export const InboxStageSchema = z.enum([
  'fetch',
  'normalize',
  'classify',
  'rank',
  'draft',
  'digest',
]);
export type InboxStage = z.infer<typeof InboxStageSchema>;

export const InboxCategorySchema = z.enum([
  'needs_reply',
  'needs_action',
  'fyi',
  'newsletter',
  'receipt',
  'spam_like',
]);
export type InboxCategory = z.infer<typeof InboxCategorySchema>;

export const InboxDigestStatusSchema = z.enum(['running', 'completed', 'stopped', 'failed']);
export type InboxDigestStatus = z.infer<typeof InboxDigestStatusSchema>;

export const InboxDraftStatusSchema = z.enum(['draft', 'edited', 'sent', 'discarded']);
export type InboxDraftStatus = z.infer<typeof InboxDraftStatusSchema>;

export const InboxClassificationSchema = z.object({
  category: InboxCategorySchema,
  urgency: z.number().int().min(0).max(3),
  deadline: z.string().max(120).nullable().default(null),
  asksUserDecision: z.boolean().default(false),
  reason: z.string().min(1).max(300),
});
export type InboxClassification = z.infer<typeof InboxClassificationSchema>;

export const InboxItemSchema = z.object({
  id: z.string().min(1),
  digestId: z.string().min(1),
  botId: z.string().min(1),
  messageId: z.string().min(1),
  threadId: z.string().nullable(),
  fromRaw: z.string(),
  fromEmail: z.string(),
  subject: z.string(),
  receivedAt: z.string(),
  category: InboxCategorySchema,
  urgency: z.number().int().min(0).max(3),
  score: z.number(),
  isNeedsYou: z.boolean(),
  rankPosition: z.number().int().positive().nullable(),
  deadline: z.string().nullable(),
  asksUserDecision: z.boolean(),
  reason: z.string(),
  summary: z.string(),
  dismissed: z.boolean(),
  snoozedUntil: z.string().nullable(),
});
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const InboxDraftSchema = z.object({
  id: z.string().min(1),
  digestId: z.string().min(1),
  itemId: z.string().min(1),
  botId: z.string().min(1),
  messageId: z.string().min(1),
  toAddr: z.string(),
  subject: z.string(),
  body: z.string(),
  remoteDraftId: z.string().nullable(),
  status: InboxDraftStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type InboxDraft = z.infer<typeof InboxDraftSchema>;

export const InboxDigestSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().nullable(),
  status: InboxDigestStatusSchema,
  messageCount: z.number().int().nonnegative(),
  needsYouCount: z.number().int().nonnegative(),
  draftCount: z.number().int().nonnegative(),
  fyiCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  sinceAt: z.string().nullable(),
  markdown: z.string(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type InboxDigest = z.infer<typeof InboxDigestSchema>;

export const VoiceExemplarSchema = z.object({
  recipientType: z.enum(['colleague', 'client', 'friend', 'general']),
  snippet: z.string().min(1).max(400),
});
export type VoiceExemplar = z.infer<typeof VoiceExemplarSchema>;

export const VoiceProfileSchema = z.object({
  botId: z.string().min(1),
  greetingHabits: z.array(z.string()).max(10).default([]),
  signoffHabits: z.array(z.string()).max(10).default([]),
  avgLengthWords: z.number().int().nonnegative().default(50),
  formality: z.number().int().min(0).max(4).default(2),
  usesEmoji: z.boolean().default(false),
  commonPhrases: z.array(z.string()).max(12).default([]),
  exemplars: z.array(VoiceExemplarSchema).max(8).default([]),
  sampleCount: z.number().int().nonnegative().default(0),
  includeInBackup: z.boolean().default(false),
  updatedAt: z.string(),
});
export type VoiceProfile = z.infer<typeof VoiceProfileSchema>;

export const InboxRunOptionsSchema = z.object({
  sinceAt: z.string().max(64).optional(),
  maxMessages: z.number().int().min(1).max(200).optional(),
  skipDrafts: z.boolean().optional(),
});
export type InboxRunOptions = z.infer<typeof InboxRunOptionsSchema>;

export const InboxItemFeedbackSchema = z.object({
  action: z.enum(['dismiss', 'snooze', 'not_important']),
  snoozeUntil: z.string().max(64).optional(),
});
export type InboxItemFeedback = z.infer<typeof InboxItemFeedbackSchema>;
