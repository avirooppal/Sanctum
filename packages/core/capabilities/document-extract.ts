import path from 'node:path';
import zlib from 'node:zlib';
import { extractPdfText } from './pdf-extract.js';

const MAX_ZIP_INPUT_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 256;
const MAX_ENTRY_INFLATE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_INFLATE_BYTES = 12 * 1024 * 1024;

export const RICH_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pdf',
  '.docx',
  '.pptx',
  '.xlsx',
  '.odt',
  '.ods',
  '.odp',
  '.epub',
  '.rtf',
  '.ipynb',
  '.html',
  '.htm',
  '.xhtml',
]);

export function isRichDocumentExtension(filePathOrName: string): boolean {
  return RICH_DOCUMENT_EXTENSIONS.has(path.extname(filePathOrName).toLowerCase());
}

export function isProbablyBinaryBuffer(buf: Buffer): boolean {
  if (buf.length >= 2) {
    // UTF-16 LE / BE BOM is text, not binary
    if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) {
      return false;
    }
  }
  const len = Math.min(buf.length, 4096);
  let nullCount = 0;
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) nullCount += 1;
  }
  return nullCount > 0;
}

function decodeTextBuffer(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // Swap bytes for UTF-16BE -> UTF-16LE
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1]!;
      swapped[i - 1] = buf[i]!;
    }
    return swapped.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  return buf.toString('utf8');
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

interface ZipEntryRecord {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

/**
 * Minimal, zip-bomb-safe Central Directory ZIP reader using Node built-in `zlib`.
 * Supports Stored (0) and Deflate (8) entries produced by Word, Excel, PowerPoint,
 * Google Docs, LibreOffice, and EPUB tools (including streaming data descriptors).
 */
function readZipEntries(buf: Buffer, filter: (name: string) => boolean): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  if (buf.length < 22 || buf.length > MAX_ZIP_INPUT_BYTES) return result;

  // Locate End of Central Directory (0x06054b50) within last 65KB
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return result;

  const totalEntries = Math.min(buf.readUInt16LE(eocdOffset + 10), MAX_ZIP_ENTRIES);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  if (cdOffset + cdSize > buf.length) return result;

  const records: ZipEntryRecord[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries && cursor + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) break;

    const name = buf.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    if (filter(name)) {
      records.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    }
  }

  let totalInflated = 0;
  for (const rec of records) {
    if (rec.uncompressedSize > MAX_ENTRY_INFLATE_BYTES) continue;
    if (totalInflated + rec.uncompressedSize > MAX_TOTAL_INFLATE_BYTES) break;
    if (rec.localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(rec.localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buf.readUInt16LE(rec.localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(rec.localHeaderOffset + 28);
    const dataStart = rec.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + rec.compressedSize;
    if (dataEnd > buf.length) continue;

    const slice = buf.subarray(dataStart, dataEnd);
    try {
      let out: Buffer;
      if (rec.method === 0) {
        out = slice;
      } else if (rec.method === 8) {
        out = zlib.inflateRawSync(slice, { maxOutputLength: MAX_ENTRY_INFLATE_BYTES });
      } else {
        continue;
      }
      totalInflated += out.length;
      if (totalInflated > MAX_TOTAL_INFLATE_BYTES) break;
      result.set(rec.name, out);
    } catch {
      // Skip corrupted/oversized entry
    }
  }

  return result;
}

function numericPathSort(a: string, b: string): number {
  const numA = parseInt(a.match(/(\d+)(?=\.[^.]+$)/)?.[1] ?? '0', 10);
  const numB = parseInt(b.match(/(\d+)(?=\.[^.]+$)/)?.[1] ?? '0', 10);
  return numA !== numB ? numA - numB : a.localeCompare(b);
}

function extractDocxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (name) =>
      name === 'word/document.xml' ||
      /^word\/header\d*\.xml$/i.test(name) ||
      /^word\/footer\d*\.xml$/i.test(name) ||
      name === 'word/footnotes.xml',
  );
  const xmlOrder = [
    ...[...entries.keys()].filter((k) => /^word\/header/i.test(k)).sort(numericPathSort),
    ...(entries.has('word/document.xml') ? ['word/document.xml'] : []),
    ...(entries.has('word/footnotes.xml') ? ['word/footnotes.xml'] : []),
    ...[...entries.keys()].filter((k) => /^word\/footer/i.test(k)).sort(numericPathSort),
  ];

  const parts: string[] = [];
  for (const key of xmlOrder) {
    const xml = entries.get(key)!.toString('utf8');
    const cleaned = xml
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<\/w:tc>/g, '\t')
      .replace(/<\/w:tr>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '');
    const decoded = decodeXmlEntities(cleaned)
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (decoded) parts.push(decoded);
  }
  return parts.join('\n\n');
}

function extractPptxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (name) =>
      /^ppt\/slides\/slide\d+\.xml$/i.test(name) ||
      /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name),
  );
  const slides = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort(numericPathSort);

  const sections: string[] = [];
  for (let i = 0; i < slides.length; i += 1) {
    const slideKey = slides[i]!;
    const slideNum = slideKey.match(/slide(\d+)\.xml$/i)?.[1] ?? String(i + 1);
    const xml = entries.get(slideKey)!.toString('utf8');
    const cleaned = xml
      .replace(/<a:br\b[^>]*\/>/g, '\n')
      .replace(/<\/a:p>/g, '\n')
      .replace(/<[^>]+>/g, '');
    const slideText = decodeXmlEntities(cleaned).replace(/\n{3,}/g, '\n\n').trim();

    const notesKey = `ppt/notesSlides/notesSlide${slideNum}.xml`;
    let notesText = '';
    if (entries.has(notesKey)) {
      const notesXml = entries.get(notesKey)!.toString('utf8');
      notesText = decodeXmlEntities(
        notesXml.replace(/<\/a:p>/g, '\n').replace(/<[^>]+>/g, ''),
      )
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    if (slideText || notesText) {
      const body = notesText ? `${slideText}\n[Notes] ${notesText}` : slideText;
      sections.push(`--- Slide ${slideNum} ---\n${body}`);
    }
  }
  return sections.join('\n\n');
}

function extractXlsxText(buf: Buffer): string {
  const entries = readZipEntries(
    buf,
    (name) =>
      name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name),
  );

  // Parse shared strings table
  const sharedStrings: string[] = [];
  const ssBuf = entries.get('xl/sharedStrings.xml');
  if (ssBuf) {
    const ssXml = ssBuf.toString('utf8');
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) ?? [];
    for (const si of siMatches) {
      const textParts = [...si.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) =>
        decodeXmlEntities(m[1] ?? ''),
      );
      sharedStrings.push(textParts.join(''));
    }
  }

  const sheets = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort(numericPathSort);

  const sections: string[] = [];
  for (let i = 0; i < sheets.length; i += 1) {
    const sheetKey = sheets[i]!;
    const sheetNum = sheetKey.match(/sheet(\d+)\.xml$/i)?.[1] ?? String(i + 1);
    const xml = entries.get(sheetKey)!.toString('utf8');
    const rowMatches = xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) ?? [];
    const rows: string[] = [];
    for (const rowXml of rowMatches) {
      const cellMatches = rowXml.match(/<c\b[^>]*>[\s\S]*?<\/c>/g) ?? [];
      const cells: string[] = [];
      for (const cellXml of cellMatches) {
        const typeMatch = cellXml.match(/\bt="([^"]+)"/);
        const cellType = typeMatch?.[1] ?? '';
        if (cellType === 'inlineStr') {
          const textParts = [...cellXml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) =>
            decodeXmlEntities(m[1] ?? ''),
          );
          cells.push(textParts.join(''));
        } else {
          const valMatch = cellXml.match(/<v>([\s\S]*?)<\/v>/);
          const rawVal = valMatch?.[1] ?? '';
          if (cellType === 's') {
            const idx = parseInt(rawVal, 10);
            cells.push(Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : '');
          } else {
            cells.push(decodeXmlEntities(rawVal));
          }
        }
      }
      const line = cells.join('\t').trimEnd();
      if (line) rows.push(line);
    }
    if (rows.length > 0) {
      sections.push(`--- Sheet ${sheetNum} ---\n${rows.join('\n')}`);
    }
  }
  return sections.join('\n\n');
}

function extractOpenDocumentText(buf: Buffer): string {
  const entries = readZipEntries(buf, (name) => name === 'content.xml');
  const content = entries.get('content.xml');
  if (!content) return '';
  const xml = content.toString('utf8');
  const cleaned = xml
    .replace(/<text:tab\b[^>]*\/>/g, '\t')
    .replace(/<text:line-break\b[^>]*\/>/g, '\n')
    .replace(/<\/table:table-cell>/g, '\t')
    .replace(/<\/table:table-row>/g, '\n')
    .replace(/<\/text:p>/g, '\n')
    .replace(/<\/text:h>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(cleaned).replace(/\n{3,}/g, '\n\n').trim();
}

function stripHtmlToText(html: string): string {
  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(?:br|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|blockquote)>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, '\t')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(withoutScripts)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractEpubText(buf: Buffer): string {
  const entries = readZipEntries(buf, (name) => /\.(?:xhtml|html|htm)$/i.test(name));
  const pages = [...entries.keys()].sort(numericPathSort);
  const parts: string[] = [];
  for (const page of pages) {
    const text = stripHtmlToText(entries.get(page)!.toString('utf8'));
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

function extractRtfText(raw: string): string {
  // Strip header groups like fonttbl, colortbl, stylesheet, info
  const cleaned = raw
    .replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|pict|object|header|footer)[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, ' ')
    .replace(/\\par\b\s?/g, '\n')
    .replace(/\\line\b\s?/g, '\n')
    .replace(/\\tab\b\s?/g, '\t')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u(-?\d+)\??/g, (_m, num: string) => {
      const code = parseInt(num, 10);
      return String.fromCharCode(code < 0 ? code + 65536 : code);
    })
    .replace(/\\[a-zA-Z]+-?\d*\s?/g, '')
    .replace(/[{}]/g, '');
  return cleaned.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function extractNotebookText(raw: string): string {
  try {
    const nb = JSON.parse(raw) as {
      cells?: Array<{
        cell_type?: string;
        source?: string[] | string;
        outputs?: Array<{ text?: string[] | string; data?: Record<string, string[] | string> }>;
      }>;
    };
    if (!Array.isArray(nb.cells)) return raw;
    const parts: string[] = [];
    for (let i = 0; i < nb.cells.length; i += 1) {
      const cell = nb.cells[i]!;
      const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source ?? '');
      if (!src.trim()) continue;
      if (cell.cell_type === 'markdown') {
        parts.push(src.trim());
      } else if (cell.cell_type === 'code') {
        parts.push(`\`\`\`python\n${src.trimEnd()}\n\`\`\``);
      } else {
        parts.push(src.trim());
      }
    }
    return parts.join('\n\n');
  } catch {
    return raw;
  }
}

export interface DocumentExtractResult {
  readonly extracted: boolean;
  readonly text: string;
}

/**
 * Universal zero-dependency document text extractor for Sanctum.
 * Handles PDF, DOCX, PPTX, XLSX, ODT/ODS/ODP, EPUB, RTF, IPYNB, HTML,
 * and any UTF-8/UTF-16 text/code/config/data file.
 */
export function extractDocumentText(filePathOrName: string, buf: Buffer): DocumentExtractResult {
  const ext = path.extname(filePathOrName).toLowerCase();

  if (ext === '.pdf') {
    const text = extractPdfText(buf).trim();
    return { extracted: text.length > 0, text };
  }
  if (ext === '.docx') {
    const text = extractDocxText(buf);
    return { extracted: text.length > 0, text };
  }
  if (ext === '.pptx') {
    const text = extractPptxText(buf);
    return { extracted: text.length > 0, text };
  }
  if (ext === '.xlsx') {
    const text = extractXlsxText(buf);
    return { extracted: text.length > 0, text };
  }
  if (ext === '.odt' || ext === '.ods' || ext === '.odp') {
    const text = extractOpenDocumentText(buf);
    return { extracted: text.length > 0, text };
  }
  if (ext === '.epub') {
    const text = extractEpubText(buf);
    return { extracted: text.length > 0, text };
  }
  if (ext === '.rtf') {
    const text = extractRtfText(decodeTextBuffer(buf));
    return { extracted: text.length > 0, text };
  }
  if (ext === '.ipynb') {
    const text = extractNotebookText(decodeTextBuffer(buf));
    return { extracted: text.length > 0, text };
  }
  if (ext === '.html' || ext === '.htm' || ext === '.xhtml') {
    const text = stripHtmlToText(decodeTextBuffer(buf));
    return { extracted: text.length > 0, text };
  }

  // Fallback: any non-binary text/code/config/data file (UTF-8 or UTF-16)
  if (!isProbablyBinaryBuffer(buf)) {
    const text = decodeTextBuffer(buf);
    return { extracted: true, text };
  }

  return { extracted: false, text: '' };
}
