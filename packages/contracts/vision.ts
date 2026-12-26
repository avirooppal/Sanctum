import { z } from 'zod';
import { IsoTimestampSchema } from './domain.js';

export const SupportedImageMimeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp']);
export type SupportedImageMime = z.infer<typeof SupportedImageMimeSchema>;

export const MAX_IMAGE_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_IMAGES_PER_MESSAGE = 4;

export const ChatImageInputSchema = z.object({
  mimeType: SupportedImageMimeSchema,
  base64: z.string().min(1),
  filename: z.string().min(1).max(255).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type ChatImageInput = z.infer<typeof ChatImageInputSchema>;

export const ImageAttachmentSchema = z.object({
  id: z.string().min(1),
  messageId: z.string().min(1),
  threadId: z.string().min(1),
  botId: z.string().min(1),
  kind: z.literal('image'),
  mimeType: SupportedImageMimeSchema,
  filename: z.string().min(1),
  storageRelPath: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  ocrText: z.string().nullable().optional(),
  createdAt: IsoTimestampSchema,
});
export type ImageAttachment = z.infer<typeof ImageAttachmentSchema>;
