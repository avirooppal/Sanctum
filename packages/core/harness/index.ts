export const HARNESS_MODULE = 'harness' as const;

export {
  assessModelSuitabilityForBot,
  deriveProfileTier,
  effectiveProfileConfig,
  probeModelCapabilities,
  type ModelProfileScores,
  type ProfileExecutionConfig,
} from './model-profiles.js';

export {
  MAX_ACTIVE_TOOLS_PER_TURN,
  TIER_CONFIGS,
  selectModelTier,
  type ModelTier,
  type TierConfig,
} from './model-tiering.js';

export {
  buildTaskContract,
  defaultDoneCheck,
  formatStructuredError,
  formatTaskContractBlock,
  isProtectedTestOrCheckPath,
  type DoneCheckEvidence,
  type DoneCheckFn,
  type DoneCheckResult,
  type ExecutedToolEvidence,
  type TaskContract,
} from './task-loop.js';

export {
  repairJsonString,
  parseAndValidateToolCall,
  buildSchemaHint,
  stripThinkingTags,
  createThinkingStreamFilter,
  truncateToolResult,
  type ToolSchemaSpec,
  type ToolCallParseResult,
} from './tool-call-parser.js';

export {
  ToolInfrastructureError,
  isToolInfrastructureError,
  looksLikeInfrastructureError,
} from './tool-errors.js';

export {
  AgentHarness,
  type AgentHarnessOptions,
  type BotToolResolver,
  type HarnessTool,
  type SuperpowerAvailabilityMap,
  type SuperpowerAvailabilityProvider,
  type ToolExecutionContext,
  type ToolInvocationMeta,
  type RunHandle,
  type RerunResult,
} from './agent-harness.js';

export {
  CHIEF_DELEGATION_TOOL_NAMES,
  CHIEF_MEASURED_MODELS,
  CHIEF_OF_STAFF_INSTRUCTIONS,
  DEFAULT_CHIEF_MIN_PARAMS_B,
  DEFAULT_DELEGATION_TIMEOUT_MS,
  DelegationManager,
  MAX_DELEGATED_TASKS_PER_RUN,
  MAX_DELEGATION_DEPTH,
  type ChiefMeasuredModel,
  type DelegationManagerOptions,
} from './delegation-manager.js';

export {
  RoomOrchestrator,
  extractMentionedBots,
  type CreateRoomInput,
  type UpdateRoomInput,
  type RoomDispatchResult,
} from './room-orchestrator.js';
export { composeBotPersona } from './role-persona.js';
export { ResearchPipeline, RESEARCH_BUDGETS, canonicalizeUrl, isVerbatimQuote, chunkText, type ResearchServices, type ResearchComplete, type ResearchSearchHit } from './research-pipeline.js';
export {
  InboxPipeline,
  extractEmailAddress,
  stripHtmlAndQuotes,
  detectBulkSignal,
  detectOtpOrSecurityMail,
  redactPiiAndSecrets,
  scoreInboxItem,
  buildVoiceProfileFromSent,
  createDefaultInboxRoutineInput,
  type MailSource,
  type RawMailSummary,
  type RawMailMessage,
  type InboxComplete,
  type InboxPipelineDeps,
  type InboxPipelineResult,
} from './inbox-pipeline.js';
export {
  CodingPipeline,
  resolveSafeRepoPath,
  buildRepoMap,
  applyValidatedEdit,
  rewindEdit,
  parseUnifiedDiff,
  runReviewPrepass,
  type CodingCommandResult,
  type CodingServices,
  type CodingComplete,
  type CodingPipelineDeps,
  type CodingPipelineResult,
  type EditUndoCheckpoint,
  type RepoMap,
  type RepoMapEntry,
  type DiffHunkFile,
  type ReviewPrepassFinding,
} from './coding-pipeline.js';
export {
  routeAssistantMode,
  isResearchHeavyPrompt,
  buildAssistantModePrompt,
  detectMemorySuggestion,
  compactConversationHistory,
  generateThreadTitle,
  isAssistantToolAllowed,
  type AssistantMode,
  type MemorySuggestion,
} from './assistant-role.js';
export {
  compileContext,
  type ContextCompileInput,
  type ContextCompileOutput,
} from './context-compiler.js';
export {
  PriorityInferenceQueue,
  type InferencePriority,
  type PriorityQueueOptions,
} from './priority-inference-queue.js';
export { ThreadWriteMutex } from './thread-mutex.js';
export {
  isCortexProvider,
  runGroundedStep,
  verifyDraftGrounding,
  detectTestHardcoding,
  verifyResearchClaimsBatch,
  type GroundedStepValidation,
  type GroundedStepOptions,
  type GroundedStepResult,
  type DraftGroundingWarning,
  type DraftGroundingReport,
  type HardcodingSuspicion,
  type ResearchClaimCandidate,
  type VerifiedResearchClaim,
} from './cortex-orchestrator.js';
