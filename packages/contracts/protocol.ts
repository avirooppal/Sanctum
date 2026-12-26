import { z } from 'zod';
import {
  ApprovalSchema,
  BotStatusSchema,
  IsoTimestampSchema,
  MessageSchema,
  RunStatusSchema,
  SuperpowerIdSchema,
  ToolInvocationStatusSchema,
} from './domain.js';
import {
  ArtifactDescriptorSchema,
  ResearchStageSchema,
  ResearchStageStatusSchema,
} from './research.js';
import { InboxStageSchema } from './inbox.js';
import { CodeStageSchema } from './coding.js';
import { ContextBreakdownSchema } from './context.js';

export const PROTOCOL_VERSION = 'v1' as const;

export const ErrorCodeSchema = z.enum([
  'trusted_channel_required',
  'unauthorized',
  'forbidden',
  'not_found',
  'validation_error',
  'conflict',
  'slot_occupied',
  'non_loopback_provider_rejected',
  'provider_unavailable',
  'invalid_approval_binding',
  'approval_expired',
  'offline_mode_active',
  'offline_mode_enabled',
  'egress_blocked',
  'secret_origin_mismatch',
  'secret_grant_required',
  'memory_cap_exceeded',
  'skill_cap_exceeded',
  'run_stopped',
  'pairing_rate_limited',
  'app_locked',
  'invalid_attachment',
  'internal_error',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ProtocolErrorSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.record(z.unknown()).optional(),
});
export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;

const BaseEventFields = {
  seq: z.number().int().nonnegative(),
  timestamp: IsoTimestampSchema,
  threadId: z.string().min(1).optional(),
  botId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
};

export const ProtocolEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...BaseEventFields,
    type: z.literal('message_created'),
    message: MessageSchema,
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('run_status_changed'),
    runId: z.string().min(1),
    status: RunStatusSchema,
    errorMessage: z.string().nullable().optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('token_delta'),
    runId: z.string().min(1),
    text: z.string(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('tool_call_started'),
    runId: z.string().min(1),
    callId: z.string().min(1),
    toolName: z.string().min(1),
    powerId: SuperpowerIdSchema.optional(),
    summary: z.string(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('tool_call_finished'),
    runId: z.string().min(1),
    callId: z.string().min(1),
    toolName: z.string().min(1),
    powerId: SuperpowerIdSchema.optional(),
    ok: z.boolean(),
    status: ToolInvocationStatusSchema.optional(),
    summary: z.string(),
    detailJson: z.string().nullable().optional(),
    diffText: z.string().nullable().optional(),
    checkpointId: z.string().nullable().optional(),
    citationsJson: z.string().nullable().optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('approval_requested'),
    approval: ApprovalSchema,
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('approval_resolved'),
    approvalId: z.string().min(1),
    decision: z.enum(['approved', 'edited_approved', 'denied', 'expired']),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('takeover_requested'),
    botId: z.string().min(1),
    runId: z.string().min(1),
    reason: z.string(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('takeover_resumed'),
    botId: z.string().min(1),
    runId: z.string().min(1),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('bot_status_changed'),
    botId: z.string().min(1),
    status: BotStatusSchema,
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('global_stop'),
    reason: z.literal('user_global_stop'),
    stoppedRunIds: z.array(z.string()),
  }),
  // --- Additive v1.6 role pipeline events (spec/09 §9) ---
  z.object({
    ...BaseEventFields,
    type: z.literal('stage.update'),
    runId: z.string().min(1),
    jobId: z.string().min(1),
    stage: z.union([ResearchStageSchema, InboxStageSchema, CodeStageSchema]),
    status: ResearchStageStatusSchema,
    message: z.string().optional(),
    progress: z.number().min(0).max(1).optional(),
    detail: z.record(z.unknown()).optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('artifact.created'),
    runId: z.string().min(1),
    artifact: ArtifactDescriptorSchema,
  }),
  // --- Additive v2.4 context & app lock events ---
  z.object({
    ...BaseEventFields,
    type: z.literal('context_compiled'),
    runId: z.string().min(1),
    breakdown: ContextBreakdownSchema,
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('app_lock_changed'),
    locked: z.boolean(),
    reason: z.enum(['manual', 'idle', 'startup', 'unlock']),
  }),
]);
export type ProtocolEvent = z.infer<typeof ProtocolEventSchema>;
