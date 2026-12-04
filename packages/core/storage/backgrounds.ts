import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StorageError } from './repositories.js';

export const MAX_BACKGROUND_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB

const BACKGROUND_FILENAME_RE = /^[a-f0-9]{64}\.(png|jpg|jpeg|webp)$/;

export interface SavedBackgroundImage {
  readonly filename: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly bytes: number;
}

export interface ReadBackgroundImageResult {
  readonly filename: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly buffer: Buffer;
}

interface DetectedImageFormat {
  readonly ext: 'png' | 'jpg' | 'webp';
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
}

function detectImageFormat(buffer: Buffer): DetectedImageFormat | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { ext: 'png', mimeType: 'image/png' };
  }

  // JPEG: FF D8 FF
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { ext: 'webp', mimeType: 'image/webp' };
  }

  return null;
}

function mimeTypeFromFilename(filename: string): 'image/png' | 'image/jpeg' | 'image/webp' {
  if (filename.endsWith('.png')) return 'image/png';
  if (filename.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

/**
 * Validate PNG / JPEG / WebP magic bytes and size (<= 10 MiB), hash with SHA-256,
 * and store under `<dataDir>/backgrounds/<sha256>.<ext>`.
 */
export function saveBackgroundImage(
  dataDir: string,
  buffer: Buffer,
  _originalFilename?: string,
): SavedBackgroundImage {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new StorageError('validation_error', 'Background image payload is empty.');
  }
  if (buffer.length > MAX_BACKGROUND_IMAGE_BYTES) {
    throw new StorageError(
      'validation_error',
      `Background image exceeds maximum size of ${MAX_BACKGROUND_IMAGE_BYTES} bytes.`,
    );
  }

  const detected = detectImageFormat(buffer);
  if (!detected) {
    throw new StorageError(
      'validation_error',
      'Unsupported image format. Only PNG, JPEG, and WebP images are allowed.',
    );
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const filename = `${sha256}.${detected.ext}`;
  const backgroundsDir = path.join(dataDir, 'backgrounds');
  fs.mkdirSync(backgroundsDir, { recursive: true });

  const destPath = path.join(backgroundsDir, filename);
  if (!fs.existsSync(destPath)) {
    fs.writeFileSync(destPath, buffer);
  }

  return {
    filename,
    mimeType: detected.mimeType,
    bytes: buffer.length,
  };
}

/**
 * Path-traversal-safe read of a stored local background image from `<dataDir>/backgrounds/`.
 */
export function readBackgroundImage(
  dataDir: string,
  filename: string,
): ReadBackgroundImageResult {
  if (!BACKGROUND_FILENAME_RE.test(filename)) {
    throw new StorageError('validation_error', 'Invalid background image filename.');
  }

  const backgroundsDir = path.resolve(dataDir, 'backgrounds');
  const resolved = path.resolve(backgroundsDir, filename);
  const relative = path.relative(backgroundsDir, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative) || relative !== filename) {
    throw new StorageError('validation_error', 'Invalid background image path.');
  }

  if (!fs.existsSync(resolved)) {
    throw new StorageError('not_found', `Background image "${filename}" not found.`);
  }

  const buffer = fs.readFileSync(resolved);
  return {
    filename,
    mimeType: mimeTypeFromFilename(filename),
    buffer,
  };
}
