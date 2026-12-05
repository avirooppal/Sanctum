import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SuperpowerId } from '@sanctum/contracts';
import type { HarnessTool } from '../harness/index.js';
import { wrapUntrustedContent } from '../security/index.js';
import { isCanonicalPathInside, type HostFolderSandbox } from './folder-sandbox.js';
import { extractPdfText } from './pdf-extract.js';

export interface RagDocumentInput {
  readonly docId: string;
  readonly title: string;
  readonly content: string;
  readonly sourcePath?: string;
}

export interface RagChunk {
  readonly chunkId: string;
  readonly docId: string;
  readonly title: string;
  readonly chunkIndex: number;
  readonly text: string;
  readonly tokens: string[];
}

export interface RagIndexedDocument {
  readonly docId: string;
  readonly title: string;
  readonly sha256: string;
  readonly sourcePath?: string;
  readonly updatedAt: string;
  readonly chunkCount: number;
}

export interface RagSearchHit {
  readonly docId: string;
  readonly title: string;
  readonly chunkIndex: number;
  readonly text: string;
  readonly score: number;
  readonly bm25Score: number;
  readonly ngramScore: number;
}

export interface RagIngestResult {
  readonly docId: string;
  readonly sha256: string;
  readonly reindexed: boolean;
  readonly chunkCount: number;
}

interface PersistedRagIndex {
  version: 1;
  botId: string;
  documents: Record<string, RagIndexedDocument>;
  chunks: RagChunk[];
}

export interface RagVaultOptions {
  readonly dataDir: string;
  readonly chunkSize?: number;
  readonly chunkOverlap?: number;
}

const INDEX_FILENAME = '.rag-index.json';
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.ts', '.js', '.py', '.html', '.xml', '.yaml', '.yml']);

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2);
}

function buildTrigramVector(text: string): Map<string, number> {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const vec = new Map<string, number>();
  if (normalized.length < 3) {
    if (normalized.length > 0) vec.set(normalized, 1);
    return vec;
  }
  for (let i = 0; i <= normalized.length - 3; i += 1) {
    const gram = normalized.slice(i, i + 3);
    vec.set(gram, (vec.get(gram) ?? 0) + 1);
  }
  return vec;
}

function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of a.entries()) {
    normA += v * v;
    const bv = b.get(k);
    if (bv !== undefined) dot += v * bv;
  }
  for (const v of b.values()) {
    normB += v * v;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function chunkText(text: string, chunkSize: number, chunkOverlap: number): string[] {
  const cleaned = text.replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return [];
  if (cleaned.length <= chunkSize) return [cleaned];

  const chunks: string[] = [];
  const step = Math.max(1, chunkSize - chunkOverlap);
  let start = 0;
  while (start < cleaned.length) {
    const end = Math.min(cleaned.length, start + chunkSize);
    const slice = cleaned.slice(start, end).trim();
    if (slice) chunks.push(slice);
    if (end >= cleaned.length) break;
    start += step;
  }
  return chunks;
}

function sanitizeBotIdSegment(botId: string): string {
  const cleaned = botId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleaned) throw new Error('Invalid botId for RAG vault.');
  return cleaned;
}

/**
 * Local Hybrid RAG / Document Vault under `<dataDir>/vault/<botId>/` (REQ-020):
 * - SHA-256 incremental re-indexing (unchanged documents are skipped).
 * - Hybrid BM25 keyword + character 3-gram cosine scoring.
 * - Strict per-bot isolation.
 * - Search tool wraps results in `<untrusted_file_content>`.
 */
export class RagVault {
  private readonly dataDir: string;
  private readonly chunkSize: number;
  private readonly chunkOverlap: number;

  constructor(options: RagVaultOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.chunkSize = Math.max(128, options.chunkSize ?? 800);
    this.chunkOverlap = Math.max(0, Math.min(this.chunkSize - 1, options.chunkOverlap ?? 120));
  }

  public getBotVaultDir(botId: string): string {
    return path.join(this.dataDir, 'vault', sanitizeBotIdSegment(botId));
  }

  private getIndexPath(botId: string): string {
    return path.join(this.getBotVaultDir(botId), INDEX_FILENAME);
  }

  private loadIndex(botId: string): PersistedRagIndex {
    const indexPath = this.getIndexPath(botId);
    if (!fs.existsSync(indexPath)) {
      return { version: 1, botId, documents: {}, chunks: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as PersistedRagIndex;
      if (parsed && parsed.version === 1 && parsed.documents && Array.isArray(parsed.chunks)) {
        return parsed;
      }
    } catch {
      // Rebuild corrupt index
    }
    return { version: 1, botId, documents: {}, chunks: [] };
  }

  private saveIndex(botId: string, index: PersistedRagIndex): void {
    const dir = this.getBotVaultDir(botId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.getIndexPath(botId), JSON.stringify(index, null, 2), 'utf8');
  }

  public ingestDocument(botId: string, doc: RagDocumentInput): RagIngestResult {
    const index = this.loadIndex(botId);
    const hash = sha256(doc.content);
    const existing = index.documents[doc.docId];

    if (existing && existing.sha256 === hash) {
      return {
        docId: doc.docId,
        sha256: hash,
        reindexed: false,
        chunkCount: existing.chunkCount,
      };
    }

    // Remove stale chunks for docId
    index.chunks = index.chunks.filter((c) => c.docId !== doc.docId);

    const pieces = chunkText(doc.content, this.chunkSize, this.chunkOverlap);
    const newChunks: RagChunk[] = pieces.map((piece, idx) => ({
      chunkId: `${doc.docId}#${idx}`,
      docId: doc.docId,
      title: doc.title,
      chunkIndex: idx,
      text: piece,
      tokens: tokenizeWords(piece),
    }));

    index.chunks.push(...newChunks);
    index.documents[doc.docId] = {
      docId: doc.docId,
      title: doc.title,
      sha256: hash,
      sourcePath: doc.sourcePath,
      updatedAt: new Date().toISOString(),
      chunkCount: newChunks.length,
    };

    this.saveIndex(botId, index);
    return {
      docId: doc.docId,
      sha256: hash,
      reindexed: true,
      chunkCount: newChunks.length,
    };
  }

  /**
   * Scans `<dataDir>/vault/<botId>/` for text/markdown documents and incrementally indexes them.
   */
  public syncVaultDirectory(botId: string): RagIngestResult[] {
    const vaultDir = this.getBotVaultDir(botId);
    if (!fs.existsSync(vaultDir)) return [];

    const results: RagIngestResult[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === INDEX_FILENAME || entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          const rel = path.relative(vaultDir, full).replace(/\\/g, '/');
          const content = fs.readFileSync(full, 'utf8');
          results.push(
            this.ingestDocument(botId, {
              docId: rel,
              title: entry.name,
              content,
              sourcePath: rel,
            }),
          );
        }
      }
    };

    walk(vaultDir);
    return results;
  }

  /**
   * Scans user-granted host folders for `.pdf` and text/markdown documents,
   * extracting PDF text offline and strictly skipping symlinks/junctions escaping grants.
   */
  public syncBotFolders(botId: string, grantedFolders: readonly string[]): RagIngestResult[] {
    const results: RagIngestResult[] = [];
    const seenFolderDocIds = new Set<string>();
    const MAX_FOLDER_PDF_BYTES = 10 * 1024 * 1024;

    for (const rawFolder of grantedFolders) {
      let canonicalRoot: string;
      try {
        canonicalRoot = fs.realpathSync(rawFolder);
        if (!fs.statSync(canonicalRoot).isDirectory()) continue;
      } catch {
        continue;
      }

      const walk = (dir: string) => {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          if (entry.name === 'node_modules' || entry.name === '.git') continue;
          const full = path.join(dir, entry.name);
          let realEntry: string;
          try {
            const lst = fs.lstatSync(full);
            if (lst.isSymbolicLink()) continue;
            realEntry = fs.realpathSync(full);
          } catch {
            continue;
          }
          if (!isCanonicalPathInside(canonicalRoot, realEntry)) {
            continue;
          }
          if (entry.isDirectory()) {
            walk(realEntry);
            continue;
          }
          if (!entry.isFile()) continue;

          const ext = path.extname(entry.name).toLowerCase();
          if (ext === '.pdf') {
            try {
              const stat = fs.statSync(realEntry);
              if (stat.size > MAX_FOLDER_PDF_BYTES) continue;
              const buf = fs.readFileSync(realEntry);
              const content = extractPdfText(buf);
              const docId = `folder:${realEntry}`;
              seenFolderDocIds.add(docId);
              results.push(
                this.ingestDocument(botId, {
                  docId,
                  title: entry.name,
                  content,
                  sourcePath: realEntry,
                }),
              );
            } catch {
              // Skip unreadable/encrypted/scanned PDFs gracefully
            }
          } else if (TEXT_EXTENSIONS.has(ext)) {
            try {
              const stat = fs.statSync(realEntry);
              if (stat.size > 2 * 1024 * 1024) continue;
              const content = fs.readFileSync(realEntry, 'utf8');
              const docId = `folder:${realEntry}`;
              seenFolderDocIds.add(docId);
              results.push(
                this.ingestDocument(botId, {
                  docId,
                  title: entry.name,
                  content,
                  sourcePath: realEntry,
                }),
              );
            } catch {
              // Skip unreadable files
            }
          }
        }
      };

      walk(canonicalRoot);
    }

    // Prune stale `folder:*` documents from revoked grants or deleted/symlinked files
    const index = this.loadIndex(botId);
    const staleDocIds = Object.keys(index.documents).filter(
      (docId) => docId.startsWith('folder:') && !seenFolderDocIds.has(docId),
    );
    if (staleDocIds.length > 0) {
      const staleSet = new Set(staleDocIds);
      for (const id of staleDocIds) {
        delete index.documents[id];
      }
      index.chunks = index.chunks.filter((c) => !staleSet.has(c.docId));
      this.saveIndex(botId, index);
    }

    return results;
  }

  public removeDocument(botId: string, docId: string): boolean {
    const index = this.loadIndex(botId);
    if (!index.documents[docId]) return false;
    delete index.documents[docId];
    index.chunks = index.chunks.filter((c) => c.docId !== docId);
    this.saveIndex(botId, index);
    return true;
  }

  public listDocuments(botId: string): RagIndexedDocument[] {
    const index = this.loadIndex(botId);
    return Object.values(index.documents);
  }

  public search(botId: string, query: string, topK = 5): RagSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const index = this.loadIndex(botId);
    if (index.chunks.length === 0) return [];

    const queryTokens = tokenizeWords(trimmed);
    const queryTrigrams = buildTrigramVector(trimmed);

    const N = index.chunks.length;
    const avgDocLen =
      index.chunks.reduce((sum, c) => sum + Math.max(1, c.tokens.length), 0) / Math.max(1, N);
    const k1 = 1.5;
    const b = 0.75;

    // Document frequency per query token
    const df = new Map<string, number>();
    for (const qt of new Set(queryTokens)) {
      let count = 0;
      for (const chunk of index.chunks) {
        if (chunk.tokens.includes(qt)) count += 1;
      }
      df.set(qt, count);
    }

    const scored: RagSearchHit[] = [];
    for (const chunk of index.chunks) {
      // BM25
      let bm25 = 0;
      const dl = Math.max(1, chunk.tokens.length);
      const tfMap = new Map<string, number>();
      for (const tok of chunk.tokens) {
        tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1);
      }
      for (const qt of queryTokens) {
        const tf = tfMap.get(qt) ?? 0;
        if (tf === 0) continue;
        const nq = df.get(qt) ?? 0;
        const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
        bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / avgDocLen)));
      }

      // Character trigram cosine similarity
      const ngramScore = cosineSimilarity(queryTrigrams, buildTrigramVector(chunk.text));
      const combined = 0.65 * bm25 + 0.35 * ngramScore;

      if (combined > 0.05) {
        scored.push({
          docId: chunk.docId,
          title: chunk.title,
          chunkIndex: chunk.chunkIndex,
          text: chunk.text,
          score: combined,
          bm25Score: bm25,
          ngramScore,
        });
      }
    }

    scored.sort((a, bHit) => bHit.score - a.score);
    return scored.slice(0, Math.max(1, topK));
  }

  public buildSearchTool(options?: {
    powerId?: SuperpowerId;
    folderSandbox?: HostFolderSandbox;
  }): HarnessTool {
    return {
      name: 'rag_search',
      description:
        "Search the current bot's local Document Vault and granted folders (including PDFs and notes) using hybrid keyword + n-gram retrieval.",
      ...(options?.powerId ? { powerId: options.powerId } : {}),
      riskClass: 'read',
      untrustedOutput: 'file',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          topK: { type: 'number' },
        },
        required: ['query'],
      },
      summarize: (args) => `Search documents for "${String(args.query ?? '')}"`,
      execute: async (args, ctx) => {
        if (options?.folderSandbox) {
          const roots = options.folderSandbox.getGrantedRoots(ctx.bot.id);
          this.syncBotFolders(ctx.bot.id, roots);
        }
        const query = String(args.query ?? '');
        const topK =
          typeof args.topK === 'number' && Number.isFinite(args.topK)
            ? Math.min(20, Math.max(1, Math.floor(args.topK)))
            : 5;
        const hits = this.search(ctx.bot.id, query, topK);
        const payload = JSON.stringify({
          query,
          hits: hits.map((h) => ({
            docId: h.docId,
            title: h.title,
            chunkIndex: h.chunkIndex,
            score: Number(h.score.toFixed(4)),
            text: h.text,
          })),
        });
        return wrapUntrustedContent('file', `vault:${ctx.bot.id}`, payload);
      },
    };
  }
}
