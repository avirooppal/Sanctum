import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  type ChatImageInput,
  type SupportedImageMime,
} from '@sanctum/contracts';

export class AttachmentValidationError extends Error {
  public readonly code = 'invalid_attachment' as const;

  constructor(message: string) {
    super(message);
    this.name = 'AttachmentValidationError';
  }
}

export function detectImageMimeFromMagicBytes(buf: Buffer): SupportedImageMime | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // WebP: RIFF .... WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function extensionForMime(mime: SupportedImageMime): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
  }
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'item';
}

export interface StoredImageRecord {
  readonly id: string;
  readonly mimeType: SupportedImageMime;
  readonly filename: string;
  readonly storageRelPath: string;
  readonly byteSize: number;
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * Local disk store for chat image attachments (REQ-059).
 * Validates MIME + binary magic bytes, enforces size/count caps, writes
 * `.sanctum-owned` marker for uninstall ledger compliance, and guards against
 * path traversal on reads/deletes.
 */
export class AttachmentStore {
  public readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = path.resolve(dataDir, 'attachments');
  }

  private ensureRoot(): void {
    if (!fs.existsSync(this.rootDir)) {
      fs.mkdirSync(this.rootDir, { recursive: true });
    }
    const markerPath = path.join(this.rootDir, '.sanctum-owned');
    if (!fs.existsSync(markerPath)) {
      fs.writeFileSync(
        markerPath,
        JSON.stringify({ kind: 'directory', component: 'attachments', createdAt: new Date().toISOString() }),
        'utf8',
      );
    }
  }

  public validateImages(images: readonly ChatImageInput[]): Buffer[] {
    if (images.length > MAX_IMAGES_PER_MESSAGE) {
      throw new AttachmentValidationError(
        `At most ${MAX_IMAGES_PER_MESSAGE} images can be attached per message.`,
      );
    }
    const buffers: Buffer[] = [];
    for (const img of images) {
      const cleanB64 = img.base64.replace(/^data:[^;]+;base64,/, '').trim();
      const buf = Buffer.from(cleanB64, 'base64');
      if (buf.length === 0) {
        throw new AttachmentValidationError('Image attachment is empty.');
      }
      if (buf.length > MAX_IMAGE_ATTACHMENT_BYTES) {
        throw new AttachmentValidationError(
          `Image attachment exceeds the ${Math.round(MAX_IMAGE_ATTACHMENT_BYTES / (1024 * 1024))} MB limit.`,
        );
      }
      const detected = detectImageMimeFromMagicBytes(buf);
      if (!detected || detected !== img.mimeType) {
        throw new AttachmentValidationError(
          `Image binary header does not match declared MIME type (${img.mimeType}). Only PNG, JPEG, and WebP are supported.`,
        );
      }
      buffers.push(buf);
    }
    return buffers;
  }

  public saveImage(
    botId: string,
    threadId: string,
    img: ChatImageInput,
  ): StoredImageRecord {
    const [buf] = this.validateImages([img]);
    this.ensureRoot();
    const id = `att_${crypto.randomBytes(8).toString('hex')}`;
    const ext = extensionForMime(img.mimeType);
    const safeBot = sanitizeSegment(botId);
    const safeThread = sanitizeSegment(threadId);
    const relPath = path.join(safeBot, safeThread, `${id}.${ext}`).replace(/\\/g, '/');
    const absPath = this.resolveSafePath(relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, buf!);
    return {
      id,
      mimeType: img.mimeType,
      filename: (img.filename ?? `${id}.${ext}`).slice(0, 255),
      storageRelPath: relPath,
      byteSize: buf!.length,
      width: img.width ?? null,
      height: img.height ?? null,
    };
  }

  public readImageBuffer(storageRelPath: string): Buffer | null {
    try {
      const abs = this.resolveSafePath(storageRelPath);
      if (!fs.existsSync(abs)) return null;
      return fs.readFileSync(abs);
    } catch {
      return null;
    }
  }

  public readImageBase64(storageRelPath: string): string | null {
    const buf = this.readImageBuffer(storageRelPath);
    return buf ? buf.toString('base64') : null;
  }

  public deleteThreadAttachments(botId: string, threadId: string): void {
    const dir = this.resolveSafePath(path.join(sanitizeSegment(botId), sanitizeSegment(threadId)));
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  public deleteBotAttachments(botId: string): void {
    const dir = this.resolveSafePath(sanitizeSegment(botId));
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private resolveSafePath(relPath: string): string {
    const normalized = path.resolve(this.rootDir, relPath);
    const rootWithSep = this.rootDir.endsWith(path.sep)
      ? this.rootDir
      : `${this.rootDir}${path.sep}`;
    if (normalized !== this.rootDir && !normalized.startsWith(rootWithSep)) {
      throw new AttachmentValidationError('Attachment path escapes storage root.');
    }
    return normalized;
  }
}
