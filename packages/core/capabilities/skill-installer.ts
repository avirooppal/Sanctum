import type { ErrorCode, InstalledSkill } from '@sanctum/contracts';
import type { StorageRepositories } from '../storage/index.js';
import { generateUnifiedDiff } from './checkpoints.js';

export const MAX_ENABLED_SKILLS_PER_BOT = 5;

export const OSI_APPROVED_LICENSES = new Set<string>([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MPL-2.0',
  'GPL-3.0',
  'AGPL-3.0',
  'LGPL-3.0',
  'Unlicense',
  '0BSD',
  'CC0-1.0',
]);

export const DEFAULT_SKILLS_DIRECTORY_URL = 'https://skills.sh/api/search';

const SCRIPT_EXTENSIONS = new Set([
  '.sh',
  '.py',
  '.js',
  '.ts',
  '.mjs',
  '.cjs',
  '.ps1',
  '.bat',
]);

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const COMMIT_SHA_RE = /^[a-f0-9]{40}$/i;

export class SkillInstallerError extends Error {
  public readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'SkillInstallerError';
    this.code = code;
  }
}

export interface ParsedGitHubSource {
  readonly owner: string;
  readonly repo: string;
  readonly subpath: string;
  readonly normalizedRepo: string;
  readonly slug: string;
}

export interface SkillScriptFile {
  readonly path: string;
  readonly content: string;
}

export interface SkillPreview {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sourceRepo: string;
  readonly sourceCommit: string;
  readonly licenseSpdx: string | null;
  readonly osiApproved: boolean;
  readonly licenseWarning: string | null;
  readonly skillMd: string;
  readonly scripts: readonly SkillScriptFile[];
}

export interface SkillDirectoryItem {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sourceRepo: string;
  readonly installs?: number;
}

export interface SkillUpdateCheckResult {
  readonly skillId: string;
  readonly hasUpdate: boolean;
  readonly currentCommit: string;
  readonly latestCommit: string;
  readonly diffText: string;
  readonly preview: SkillPreview;
}

export interface SkillPromptTokenEstimate {
  readonly skillCount: number;
  readonly summaryTokens: number;
  readonly fullBodyTokens: number;
  readonly savedTokens: number;
  readonly savingsPercent: number;
}

export interface SkillInstallerOptions {
  readonly repos: StorageRepositories;
  readonly isOfflineMode: () => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly skillsDirectoryUrl?: string;
}

export function parseGitHubSkillSource(rawInput: string): ParsedGitHubSource {
  const input = rawInput.trim();
  if (!input) {
    throw new SkillInstallerError('validation_error', 'Skill source must not be empty.');
  }
  if (input.includes('@') || input.includes('\\') || input.includes('..')) {
    throw new SkillInstallerError(
      'validation_error',
      'Skill source contains forbidden characters, credentials, or path traversal.',
    );
  }

  let segments: string[];
  if (/^https?:\/\//i.test(input)) {
    let parsed: URL;
    try {
      parsed = new URL(input);
    } catch {
      throw new SkillInstallerError('validation_error', 'Invalid GitHub URL.');
    }
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      throw new SkillInstallerError(
        'validation_error',
        'Only https://github.com repositories are supported.',
      );
    }
    if (parsed.username || parsed.password) {
      throw new SkillInstallerError(
        'validation_error',
        'Credentials in GitHub URLs are not allowed.',
      );
    }
    segments = parsed.pathname
      .replace(/\.git$/i, '')
      .split('/')
      .filter((s) => s.length > 0);
    // Support https://github.com/owner/repo/tree/<branch>/<subpath...>
    if (segments.length >= 4 && (segments[2] === 'tree' || segments[2] === 'blob')) {
      segments = [segments[0]!, segments[1]!, ...segments.slice(4)];
    }
  } else {
    segments = input
      .replace(/\.git$/i, '')
      .split('/')
      .filter((s) => s.length > 0);
  }

  if (segments.length < 2) {
    throw new SkillInstallerError(
      'validation_error',
      'Skill source must be "owner/repo", "owner/repo/path", or a https://github.com/owner/repo URL.',
    );
  }

  for (const seg of segments) {
    if (seg === '.' || seg === '..' || !GITHUB_SEGMENT_RE.test(seg)) {
      throw new SkillInstallerError(
        'validation_error',
        `Invalid path segment "${seg}" in skill source.`,
      );
    }
  }

  const owner = segments[0]!;
  const repo = segments[1]!;
  const subpath = segments.slice(2).join('/');
  const normalizedRepo = subpath ? `${owner}/${repo}/${subpath}` : `${owner}/${repo}`;
  const slug = normalizedRepo.toLowerCase().replace(/[^a-z0-9._/-]+/g, '-');

  return {
    owner,
    repo,
    subpath,
    normalizedRepo,
    slug,
  };
}

export function parseSkillFrontmatter(
  skillMd: string,
  fallbackName: string,
): { name: string; description: string } {
  const match = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = fallbackName;
  let description = '';

  if (match?.[1]) {
    const lines = match[1].split(/\r?\n/);
    for (const line of lines) {
      const colonIdx = line.indexOf(':');
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      let val = line.slice(colonIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1).trim();
      }
      if (key === 'name' && val) {
        name = val;
      } else if (key === 'description' && val) {
        description = val;
      }
    }
  }

  if (!description) {
    const body = match ? skillMd.slice(match[0].length) : skillMd;
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find((l) => l.length > 0);
    description = firstLine ? firstLine.slice(0, 200) : `Skill ${name}`;
  }

  return { name, description };
}

export function detectSpdxLicense(
  licenseText: string | null,
  spdxHint?: string | null,
): { licenseSpdx: string | null; osiApproved: boolean; licenseWarning: string | null } {
  let spdx = spdxHint && spdxHint !== 'NOASSERTION' ? spdxHint.trim() : null;

  if (!spdx && licenseText) {
    const lower = licenseText.toLowerCase();
    if (lower.includes('mit license') || lower.includes('permission is hereby granted, free of charge')) {
      spdx = 'MIT';
    } else if (lower.includes('apache license') && lower.includes('version 2.0')) {
      spdx = 'Apache-2.0';
    } else if (lower.includes('gnu general public license') && lower.includes('version 3')) {
      spdx = 'GPL-3.0';
    } else if (lower.includes('gnu affero general public license') && lower.includes('version 3')) {
      spdx = 'AGPL-3.0';
    } else if (lower.includes('mozilla public license') && lower.includes('2.0')) {
      spdx = 'MPL-2.0';
    } else if (lower.includes('isc license')) {
      spdx = 'ISC';
    } else if (lower.includes('bsd 3-clause')) {
      spdx = 'BSD-3-Clause';
    } else if (lower.includes('bsd 2-clause')) {
      spdx = 'BSD-2-Clause';
    } else if (lower.includes('unlicense')) {
      spdx = 'Unlicense';
    } else if (lower.includes('cc0 1.0')) {
      spdx = 'CC0-1.0';
    }
  }

  const osiApproved = spdx !== null && OSI_APPROVED_LICENSES.has(spdx);
  const licenseWarning = osiApproved
    ? null
    : spdx
      ? `License "${spdx}" is not in the standard OSI-approved list. Review before installing.`
      : 'No OSI-approved SPDX license detected. Review terms before installing.';

  return { licenseSpdx: spdx, osiApproved, licenseWarning };
}

export function formatSkillSummarySection(
  skills: ReadonlyArray<{ slug: string; name: string; description: string }>,
): string {
  if (skills.length === 0) return '';
  const lines = skills.map(
    (s) => `- ${s.name} (slug: ${s.slug}): ${s.description}`,
  );
  return `\n\nEnabled skills (call read_skill with the slug only when needed):\n${lines.join('\n')}`;
}

export function estimateSkillPromptTokens(
  skills: ReadonlyArray<{ slug?: string; name: string; description: string; skillMd?: string }>,
): SkillPromptTokenEstimate {
  if (skills.length === 0) {
    return {
      skillCount: 0,
      summaryTokens: 0,
      fullBodyTokens: 0,
      savedTokens: 0,
      savingsPercent: 0,
    };
  }

  const summaryBlock = formatSkillSummarySection(
    skills.map((s, idx) => ({
      slug: s.slug ?? `skill-${idx + 1}`,
      name: s.name,
      description: s.description,
    })),
  );
  const fullBodyBlock = skills
    .map((s) => `## ${s.name}\n${s.skillMd ?? s.description}`)
    .join('\n\n');

  const summaryTokens = Math.max(1, Math.ceil(summaryBlock.length / 4));
  const fullBodyTokens = Math.max(1, Math.ceil(fullBodyBlock.length / 4));
  const savedTokens = Math.max(0, fullBodyTokens - summaryTokens);
  const savingsPercent =
    fullBodyTokens > 0 ? Math.round((savedTokens / fullBodyTokens) * 1000) / 10 : 0;

  return {
    skillCount: skills.length,
    summaryTokens,
    fullBodyTokens,
    savedTokens,
    savingsPercent,
  };
}

export class SkillInstaller {
  private readonly repos: StorageRepositories;
  private readonly isOfflineMode: () => boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly skillsDirectoryUrl: string;

  constructor(options: SkillInstallerOptions) {
    this.repos = options.repos;
    this.isOfflineMode = options.isOfflineMode;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.skillsDirectoryUrl = options.skillsDirectoryUrl ?? DEFAULT_SKILLS_DIRECTORY_URL;
  }

  private assertOnline(operation: string): void {
    if (this.isOfflineMode()) {
      throw new SkillInstallerError(
        'offline_mode_enabled',
        `Cannot ${operation} while Offline Mode is enabled.`,
      );
    }
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const res = await this.fetchImpl(url, {
      headers: {
        accept: 'application/vnd.github+json, application/json',
        'user-agent': 'SanctumDesktop/1.4',
      },
    });
    if (res.status === 404) {
      throw new SkillInstallerError('not_found', `Resource not found: ${url}`);
    }
    if (!res.ok) {
      throw new SkillInstallerError(
        'provider_unavailable',
        `Remote request failed (${res.status}) for ${url}`,
      );
    }
    return (await res.json()) as T;
  }

  private async fetchText(url: string): Promise<string> {
    const res = await this.fetchImpl(url, {
      headers: {
        'user-agent': 'SanctumDesktop/1.4',
      },
    });
    if (res.status === 404) {
      throw new SkillInstallerError('not_found', `File not found: ${url}`);
    }
    if (!res.ok) {
      throw new SkillInstallerError(
        'provider_unavailable',
        `Remote file fetch failed (${res.status}) for ${url}`,
      );
    }
    return await res.text();
  }

  public async searchDirectory(query: string): Promise<SkillDirectoryItem[]> {
    this.assertOnline('search skills directory');
    const q = query.trim();
    const url = `${this.skillsDirectoryUrl}?q=${encodeURIComponent(q)}`;
    const payload = await this.fetchJson<
      | { skills?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> }
      | Array<Record<string, unknown>>
    >(url);

    const rawList = Array.isArray(payload)
      ? payload
      : Array.isArray(payload.skills)
        ? payload.skills
        : Array.isArray(payload.items)
          ? payload.items
          : [];

    const results: SkillDirectoryItem[] = [];
    for (const item of rawList) {
      const sourceRepo = String(
        item.sourceRepo ?? item.source ?? item.repo ?? item.topSource ?? '',
      ).trim();
      const name = String(item.name ?? item.skillId ?? item.id ?? '').trim();
      if (!sourceRepo || !name) continue;
      const slug = String(item.slug ?? item.id ?? `${sourceRepo}/${name}`).toLowerCase();
      const description = String(item.description ?? '').trim();
      const installs =
        typeof item.installs === 'number' && Number.isFinite(item.installs)
          ? item.installs
          : undefined;
      results.push({
        slug,
        name,
        description,
        sourceRepo,
        ...(installs !== undefined ? { installs } : {}),
      });
    }
    return results;
  }

  public async previewFromSource(source: string): Promise<SkillPreview> {
    this.assertOnline('preview skill from GitHub');
    const parsed = parseGitHubSkillSource(source);

    // 1. Resolve repo metadata (default branch + license hint)
    const repoMeta = await this.fetchJson<{
      default_branch?: string;
      license?: { spdx_id?: string | null } | null;
    }>(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`);

    const defaultBranch = repoMeta.default_branch?.trim() || 'main';

    // 2. Pin to exact HEAD commit SHA (never unpinned branch!)
    const commitMeta = await this.fetchJson<{ sha?: string }>(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(defaultBranch)}`,
    );
    const sourceCommit = commitMeta.sha?.trim() ?? '';
    if (!COMMIT_SHA_RE.test(sourceCommit)) {
      throw new SkillInstallerError(
        'provider_unavailable',
        'Failed to resolve a valid 40-character GitHub commit SHA.',
      );
    }

    // 3. Fetch SKILL.md at pinned commit SHA
    const skillMdRelPath = parsed.subpath ? `${parsed.subpath}/SKILL.md` : 'SKILL.md';
    const skillMdUrl = `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${sourceCommit}/${skillMdRelPath}`;
    const skillMd = await this.fetchText(skillMdUrl);

    const fallbackName = parsed.subpath
      ? parsed.subpath.split('/').pop() || parsed.repo
      : parsed.repo;
    const { name, description } = parseSkillFrontmatter(skillMd, fallbackName);

    // 4. Inspect directory contents at pinned commit SHA for scripts and LICENSE
    const scripts: SkillScriptFile[] = [];
    let licenseText: string | null = null;
    try {
      const contentsPath = parsed.subpath ? `/${parsed.subpath}` : '';
      const entries = await this.fetchJson<
        Array<{ name: string; path: string; type: string }>
      >(
        `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents${contentsPath}?ref=${sourceCommit}`,
      );
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (entry.type !== 'file') continue;
          const lowerName = entry.name.toLowerCase();
          if (
            !licenseText &&
            (lowerName === 'license' ||
              lowerName === 'license.md' ||
              lowerName === 'license.txt')
          ) {
            try {
              licenseText = await this.fetchText(
                `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${sourceCommit}/${entry.path}`,
              );
            } catch {
              // ignore optional license fetch error
            }
            continue;
          }
          const dotIdx = lowerName.lastIndexOf('.');
          const ext = dotIdx !== -1 ? lowerName.slice(dotIdx) : '';
          if (SCRIPT_EXTENSIONS.has(ext) && scripts.length < 10) {
            try {
              const content = await this.fetchText(
                `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${sourceCommit}/${entry.path}`,
              );
              scripts.push({
                path: entry.path,
                content: content.slice(0, 65_536),
              });
            } catch {
              // ignore individual script fetch error
            }
          }
        }
      }
    } catch {
      // Directory listing is optional if repo only exposes raw SKILL.md
    }

    const { licenseSpdx, osiApproved, licenseWarning } = detectSpdxLicense(
      licenseText,
      repoMeta.license?.spdx_id ?? null,
    );

    return {
      slug: parsed.slug,
      name,
      description,
      sourceRepo: parsed.normalizedRepo,
      sourceCommit,
      licenseSpdx,
      osiApproved,
      licenseWarning,
      skillMd,
      scripts,
    };
  }

  public installFromPreview(preview: SkillPreview): InstalledSkill {
    if (!preview.slug?.trim() || !preview.name?.trim() || !preview.sourceRepo?.trim()) {
      throw new SkillInstallerError(
        'validation_error',
        'Skill preview is missing required fields (slug, name, sourceRepo).',
      );
    }
    if (!COMMIT_SHA_RE.test(preview.sourceCommit)) {
      throw new SkillInstallerError(
        'validation_error',
        'Skill must be pinned to a 40-character commit SHA.',
      );
    }
    if (!preview.skillMd?.trim()) {
      throw new SkillInstallerError('validation_error', 'Skill preview is missing SKILL.md.');
    }

    return this.repos.installedSkills.upsert({
      slug: preview.slug.trim(),
      name: preview.name.trim(),
      description: preview.description ?? '',
      sourceRepo: preview.sourceRepo.trim(),
      sourceCommit: preview.sourceCommit.trim(),
      licenseSpdx: preview.licenseSpdx ?? null,
      osiApproved: Boolean(preview.osiApproved),
      skillMd: preview.skillMd,
      scriptsJson: preview.scripts && preview.scripts.length > 0 ? JSON.stringify(preview.scripts) : null,
    });
  }

  public async checkUpdate(skillId: string): Promise<SkillUpdateCheckResult> {
    this.assertOnline('check for skill updates');
    const existing = this.repos.installedSkills.getById(skillId);
    if (!existing) {
      throw new SkillInstallerError('not_found', `Installed skill "${skillId}" not found.`);
    }

    const latest = await this.previewFromSource(existing.sourceRepo);
    const hasUpdate =
      latest.sourceCommit !== existing.sourceCommit || latest.skillMd !== existing.skillMd;
    const diffText = hasUpdate
      ? generateUnifiedDiff(existing.skillMd, latest.skillMd, 'SKILL.md')
      : '';

    return {
      skillId: existing.id,
      hasUpdate,
      currentCommit: existing.sourceCommit,
      latestCommit: latest.sourceCommit,
      diffText,
      preview: latest,
    };
  }

  public applyUpdate(skillId: string, preview: SkillPreview): InstalledSkill {
    const existing = this.repos.installedSkills.getById(skillId);
    if (!existing) {
      throw new SkillInstallerError('not_found', `Installed skill "${skillId}" not found.`);
    }
    if (!COMMIT_SHA_RE.test(preview.sourceCommit)) {
      throw new SkillInstallerError(
        'validation_error',
        'Skill update must be pinned to a 40-character commit SHA.',
      );
    }

    return this.repos.installedSkills.upsert({
      id: existing.id,
      slug: existing.slug,
      name: preview.name.trim() || existing.name,
      description: preview.description ?? existing.description,
      sourceRepo: existing.sourceRepo,
      sourceCommit: preview.sourceCommit.trim(),
      licenseSpdx: preview.licenseSpdx ?? null,
      osiApproved: Boolean(preview.osiApproved),
      skillMd: preview.skillMd,
      scriptsJson:
        preview.scripts && preview.scripts.length > 0 ? JSON.stringify(preview.scripts) : null,
    });
  }

  public uninstall(skillId: string): boolean {
    const existing = this.repos.installedSkills.getById(skillId);
    if (!existing) return false;
    return this.repos.installedSkills.delete(skillId);
  }
}
