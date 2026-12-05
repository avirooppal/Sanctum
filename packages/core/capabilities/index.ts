export const CAPABILITIES_MODULE = 'capabilities' as const;

export {
  RagVault,
  type RagDocumentInput,
  type RagChunk,
  type RagIndexedDocument,
  type RagSearchHit,
  type RagIngestResult,
  type RagVaultOptions,
} from './rag-vault.js';

export {
  OcrSidecarAdapter,
  SttSidecarAdapter,
  type SidecarAdapterOptions,
  type SidecarHealthResult,
  type OcrExtractRequest,
  type OcrExtractResult,
  type SttTranscribeRequest,
  type SttTranscribeResult,
} from './ocr-stt-adapters.js';

export {
  PlanModeManager,
  PlanApprovalRequiredError,
  type PlanState,
  type BotPlanRecord,
} from './plan-mode.js';

export {
  CheckpointStore,
  generateUnifiedDiff,
  type FileCheckpointMetadata,
  type RewindResult,
} from './checkpoints.js';

export {
  HostFolderSandbox,
  isCanonicalPathInside,
  type FolderGrantsReader,
} from './folder-sandbox.js';

export {
  WindowsRecycleBinAdapter,
  type RecycleBinAdapter,
} from './recycle-bin.js';

export { extractPdfText } from './pdf-extract.js';

export {
  createLocalSuperpowerTools,
  type LocalSuperpowerToolsOptions,
} from './local-tools.js';
