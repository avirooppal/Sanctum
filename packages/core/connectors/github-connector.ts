import type Database from 'better-sqlite3';
import type { HarnessTool } from '../harness/index.js';
import {
  type SecretsVault,
  wrapUntrustedContent,
} from '../security/index.js';
import { StorageError, StorageRepositories } from '../storage/index.js';

export const GITHUB_TOOL_NAMES = [
  'github_list_issues',
  'github_get_issue',
  'github_create_issue',
  'github_list_prs',
  'github_comment_issue',
] as const;

export interface GitHubConnectorOptions {
  readonly db: Database.Database;
  readonly secretsVault: SecretsVault;
  readonly fetchImpl?: typeof fetch;
  readonly apiBaseUrl?: string;
}

function parseAllowedTools(json: string | null | undefined): Set<string> | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((s): s is string => typeof s === 'string'));
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Curated GitHub Built-In Connector (REQ-014):
 * - Exposes exactly 5 curated tools (`<= 6`).
 * - Resolves PAT via `SecretsVault` (`originDomain = 'github'`) so tokens never enter prompts/logs.
 * - Enforces per-bot opt-in (`bot_integrations`) + `allowed_tools_json`.
 * - Wraps external read responses in `<untrusted_web_content>`.
 */
export class GitHubConnector {
  private readonly repos: StorageRepositories;
  private readonly secretsVault: SecretsVault;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;

  constructor(options: GitHubConnectorOptions) {
    this.repos = new StorageRepositories(options.db);
    this.secretsVault = options.secretsVault;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  }

  private async resolveTokenForBot(
    botId: string,
    integrationId: string,
    toolName: string,
  ): Promise<string> {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration || integration.provider !== 'github' || !integration.enabled) {
      throw new StorageError('forbidden', 'GitHub integration is not enabled.');
    }
    const grant = this.repos.botIntegrations.get(botId, integrationId);
    if (!grant) {
      throw new StorageError('forbidden', `Bot "${botId}" has not opted in to GitHub.`);
    }
    const allowed = parseAllowedTools(grant.allowedToolsJson);
    if (allowed && !allowed.has(toolName)) {
      throw new StorageError('forbidden', `Tool "${toolName}" is not allowed for bot "${botId}".`);
    }
    if (!integration.secretId) {
      throw new StorageError('secret_grant_required', 'GitHub integration has no PAT secret linked.');
    }
    const resolved = await this.secretsVault.resolveForInternalUse(
      botId,
      integration.secretId,
      'github',
    );
    return resolved.value;
  }

  private async githubRequest(
    token: string,
    method: 'GET' | 'POST',
    endpointPath: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const res = await this.fetchImpl(`${this.apiBaseUrl}${endpointPath}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'sanctum-desktop',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    if (!res.ok) {
      throw new Error(`GitHub API error ${res.status}: ${await res.text()}`);
    }
    return res.json();
  }

  public buildToolsForBot(botId: string, integrationId: string): HarnessTool[] {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration || integration.provider !== 'github' || !integration.enabled) {
      return [];
    }
    const grant = this.repos.botIntegrations.get(botId, integrationId);
    if (!grant) return [];
    const allowed = parseAllowedTools(grant.allowedToolsJson);

    const allTools: HarnessTool[] = [
      {
        name: 'github_list_issues',
        description: 'List issues in a GitHub repository (owner/repo).',
        riskClass: 'read',
        untrustedOutput: 'web',
        parameters: {
          type: 'object',
          properties: {
            owner: { type: 'string' },
            repo: { type: 'string' },
            state: { type: 'string', enum: ['open', 'closed', 'all'] },
          },
          required: ['owner', 'repo'],
        },
        execute: async (args, ctx) => {
          const token = await this.resolveTokenForBot(ctx.bot.id, integrationId, 'github_list_issues');
          const owner = encodeURIComponent(String(args.owner ?? ''));
          const repo = encodeURIComponent(String(args.repo ?? ''));
          const state = encodeURIComponent(String(args.state ?? 'open'));
          const data = await this.githubRequest(
            token,
            'GET',
            `/repos/${owner}/${repo}/issues?state=${state}`,
            undefined,
            ctx.signal,
          );
          return wrapUntrustedContent('web', `github:${owner}/${repo}/issues`, JSON.stringify(data));
        },
      },
      {
        name: 'github_get_issue',
        description: 'Get details for a single GitHub issue by number.',
        riskClass: 'read',
        untrustedOutput: 'web',
        parameters: {
          type: 'object',
          properties: {
            owner: { type: 'string' },
            repo: { type: 'string' },
            issueNumber: { type: 'number' },
          },
          required: ['owner', 'repo', 'issueNumber'],
        },
        execute: async (args, ctx) => {
          const token = await this.resolveTokenForBot(ctx.bot.id, integrationId, 'github_get_issue');
          const owner = encodeURIComponent(String(args.owner ?? ''));
          const repo = encodeURIComponent(String(args.repo ?? ''));
          const num = Number(args.issueNumber);
          const data = await this.githubRequest(
            token,
            'GET',
            `/repos/${owner}/${repo}/issues/${num}`,
            undefined,
            ctx.signal,
          );
          return wrapUntrustedContent('web', `github:${owner}/${repo}#${num}`, JSON.stringify(data));
        },
      },
      {
        name: 'github_create_issue',
        description: 'Create a new issue in a GitHub repository.',
        riskClass: 'app_write',
        parameters: {
          type: 'object',
          properties: {
            owner: { type: 'string' },
            repo: { type: 'string' },
            title: { type: 'string' },
            body: { type: 'string' },
          },
          required: ['owner', 'repo', 'title'],
        },
        execute: async (args, ctx) => {
          const token = await this.resolveTokenForBot(ctx.bot.id, integrationId, 'github_create_issue');
          const owner = encodeURIComponent(String(args.owner ?? ''));
          const repo = encodeURIComponent(String(args.repo ?? ''));
          const data = await this.githubRequest(
            token,
            'POST',
            `/repos/${owner}/${repo}/issues`,
            {
              title: String(args.title ?? ''),
              ...(typeof args.body === 'string' ? { body: args.body } : {}),
            },
            ctx.signal,
          );
          return JSON.stringify(data);
        },
      },
      {
        name: 'github_list_prs',
        description: 'List pull requests in a GitHub repository.',
        riskClass: 'read',
        untrustedOutput: 'web',
        parameters: {
          type: 'object',
          properties: {
            owner: { type: 'string' },
            repo: { type: 'string' },
            state: { type: 'string', enum: ['open', 'closed', 'all'] },
          },
          required: ['owner', 'repo'],
        },
        execute: async (args, ctx) => {
          const token = await this.resolveTokenForBot(ctx.bot.id, integrationId, 'github_list_prs');
          const owner = encodeURIComponent(String(args.owner ?? ''));
          const repo = encodeURIComponent(String(args.repo ?? ''));
          const state = encodeURIComponent(String(args.state ?? 'open'));
          const data = await this.githubRequest(
            token,
            'GET',
            `/repos/${owner}/${repo}/pulls?state=${state}`,
            undefined,
            ctx.signal,
          );
          return wrapUntrustedContent('web', `github:${owner}/${repo}/pulls`, JSON.stringify(data));
        },
      },
      {
        name: 'github_comment_issue',
        description: 'Post a comment on a GitHub issue or pull request (sends in your name).',
        riskClass: 'send',
        parameters: {
          type: 'object',
          properties: {
            owner: { type: 'string' },
            repo: { type: 'string' },
            issueNumber: { type: 'number' },
            body: { type: 'string' },
          },
          required: ['owner', 'repo', 'issueNumber', 'body'],
        },
        execute: async (args, ctx) => {
          const token = await this.resolveTokenForBot(ctx.bot.id, integrationId, 'github_comment_issue');
          const owner = encodeURIComponent(String(args.owner ?? ''));
          const repo = encodeURIComponent(String(args.repo ?? ''));
          const num = Number(args.issueNumber);
          const data = await this.githubRequest(
            token,
            'POST',
            `/repos/${owner}/${repo}/issues/${num}/comments`,
            { body: String(args.body ?? '') },
            ctx.signal,
          );
          return JSON.stringify(data);
        },
      },
    ];

    return allowed ? allTools.filter((t) => allowed.has(t.name)) : allTools;
  }
}
