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
  resolveModelPathAgainstGrants,
  type FolderGrantsReader,
} from './folder-sandbox.js';

export {
  WindowsRecycleBinAdapter,
  type RecycleBinAdapter,
} from './recycle-bin.js';

export { extractPdfText } from './pdf-extract.js';
export {
  extractDocumentText,
  isRichDocumentExtension,
  isProbablyBinaryBuffer,
  RICH_DOCUMENT_EXTENSIONS,
  type DocumentExtractResult,
} from './document-extract.js';

export {
  createLocalSuperpowerTools,
  type LocalSuperpowerToolsOptions,
} from './local-tools.js';

export {
  DEFAULT_SEARXNG_URL,
  SearxngClient,
  createWebSearchTool,
  type SearxngClientOptions,
  type SearxngSearchResult,
  type WebToolHealthResult,
} from './web-search.js';

export {
  DEFAULT_FIRECRAWL_LOCAL_URL,
  FirecrawlLocalClient,
  createWebReadTools,
  type FirecrawlCrawlOptions,
  type FirecrawlCrawlResult,
  type FirecrawlLocalClientOptions,
  type FirecrawlScrapeResult,
  type WebReadClientLike,
} from './firecrawl-local.js';

export {
  BuiltinLocalReader,
  HybridWebReader,
  extractHtmlTitle,
  htmlToMarkdown,
  isPathAllowedByRobots,
  parseRobotsTxt,
  type BuiltinLocalReaderOptions,
  type WebCrawlResult,
  type WebReadBackend,
  type WebReadResult,
} from './web-tools.js';

export {
  createSandboxAndBrowserTools,
  extractReadableDomText,
  type SandboxAndBrowserToolsOptions,
} from './sandbox-tools.js';

export {
  DEFAULT_SKILLS_DIRECTORY_URL,
  MAX_ENABLED_SKILLS_PER_BOT,
  OSI_APPROVED_LICENSES,
  SkillInstaller,
  SkillInstallerError,
  detectSpdxLicense,
  estimateSkillPromptTokens,
  formatSkillSummarySection,
  parseGitHubSkillSource,
  parseSkillFrontmatter,
  type ParsedGitHubSource,
  type SkillDirectoryItem,
  type SkillInstallerOptions,
  type SkillPreview,
  type SkillPromptTokenEstimate,
  type SkillScriptFile,
  type SkillUpdateCheckResult,
} from './skill-installer.js';

export {
  BUILTIN_SKILLS,
  listBuiltinSkills,
  getBuiltinSkillById,
  type BuiltinSkillDefinition,
} from './builtin-skills.js';

export {
  CustomMemoryClient,
  assertLoopbackMemoryUrl,
  formatCustomMemoryBlock,
  buildMemoryLayerStatuses,
  type CustomMemoryRetrieveResult,
  type CustomMemoryHealthResult,
  type CustomMemoryClientOptions,
} from './memory-layers.js';
export {
  cosineSimilarity,
  rankHybridItems,
  performScopedHybridRecall,
  type ScoredItem,
  type HybridRecallResult,
} from './hybrid-recall.js';
export {
  extractAndPersistEntities,
  type ExtractedEntityBatch,
} from './entity-graph.js';
export {
  AttachmentStore,
  AttachmentValidationError,
  detectImageMimeFromMagicBytes,
  type StoredImageRecord,
} from './attachment-store.js';
