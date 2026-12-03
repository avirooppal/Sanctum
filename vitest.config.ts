import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: '@sanctum/contracts',
        replacement: path.join(rootDir, 'packages/contracts/index.ts'),
      },
      {
        find: /^@sanctum\/core\/(.+)$/,
        replacement: path.join(rootDir, 'packages/core/$1/index.ts'),
      },
      {
        find: '@sanctum/core',
        replacement: path.join(rootDir, 'packages/core/index.ts'),
      },
      {
        find: '@sanctum/daemon',
        replacement: path.join(rootDir, 'apps/daemon/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', 'tests/e2e/**'],
  },
});
