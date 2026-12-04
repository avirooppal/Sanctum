export const CONNECTORS_MODULE = 'connectors' as const;

export {
  McpClientManager,
  stripSecretEnvVars,
  type McpStdioConfig,
  type McpUrlConfig,
  type McpToolDescriptor,
  type McpCallResult,
  type RegisterMcpServerInput,
  type McpClientManagerOptions,
} from './mcp-client.js';

export {
  GitHubConnector,
  GITHUB_TOOL_NAMES,
  type GitHubConnectorOptions,
} from './github-connector.js';

export {
  LinearConnector,
  LINEAR_TOOL_NAMES,
  type LinearConnectorOptions,
} from './linear-connector.js';

export {
  GmailConnector,
  GMAIL_TOOL_NAMES,
  type GmailCredentials,
  type GmailMessageSummary,
  type GmailMessageDetail,
  type GmailTransport,
  type GmailConnectorOptions,
} from './gmail-connector.js';

export {
  ConnectorRegistry,
  MAX_TOOLS_PER_BUILTIN_APP,
  type ConnectorRegistryOptions,
} from './connector-registry.js';
