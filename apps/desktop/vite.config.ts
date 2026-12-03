import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const desktopDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(desktopDir, '../..');

export default defineConfig({
  root: path.join(desktopDir, 'renderer'),
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@sanctum/contracts': path.join(rootDir, 'packages/contracts/index.ts'),
    },
  },
  build: {
    outDir: path.join(desktopDir, 'dist/renderer'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
