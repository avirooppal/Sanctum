import { z } from 'zod';

export const AppLockModeSchema = z.enum(['passphrase', 'windows_hello', 'both']);
export type AppLockMode = z.infer<typeof AppLockModeSchema>;

export const AppLockIdleTimeoutSchema = z.union([
  z.literal(0),
  z.literal(5),
  z.literal(15),
  z.literal(30),
]);
export type AppLockIdleTimeout = z.infer<typeof AppLockIdleTimeoutSchema>;

export const AppLockStatusSchema = z.object({
  enabled: z.boolean(),
  locked: z.boolean(),
  mode: AppLockModeSchema,
  idleTimeoutMinutes: z.number().int().nonnegative(),
  failedAttempts: z.number().int().nonnegative(),
  lockoutUntil: z.string().nullable(),
  windowsHelloAvailable: z.boolean(),
});
export type AppLockStatus = z.infer<typeof AppLockStatusSchema>;

export const AppLockConfigureRequestSchema = z.object({
  enabled: z.boolean(),
  mode: AppLockModeSchema.optional(),
  passphrase: z.string().min(6).max(256).optional(),
  currentPassphrase: z.string().min(1).max(256).optional(),
  idleTimeoutMinutes: z.number().int().min(0).max(120).optional(),
});
export type AppLockConfigureRequest = z.infer<typeof AppLockConfigureRequestSchema>;

export const AppLockUnlockRequestSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('passphrase'),
    passphrase: z.string().min(1).max(256),
  }),
  z.object({
    method: z.literal('windows_hello'),
    challengeToken: z.string().min(1),
  }),
]);
export type AppLockUnlockRequest = z.infer<typeof AppLockUnlockRequestSchema>;

export const ThreadExportFormatSchema = z.enum(['markdown', 'html']);
export type ThreadExportFormat = z.infer<typeof ThreadExportFormatSchema>;

export const ThreadExportRequestSchema = z.object({
  format: ThreadExportFormatSchema,
  includeTools: z.boolean().default(false),
  includeCitations: z.boolean().default(true),
});
export type ThreadExportRequest = z.infer<typeof ThreadExportRequestSchema>;

export const ThreadExportResultSchema = z.object({
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  content: z.string(),
});
export type ThreadExportResult = z.infer<typeof ThreadExportResultSchema>;
