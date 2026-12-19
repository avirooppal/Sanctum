#!/usr/bin/env node
/**
 * Copies the build-time Node.js binary alongside `apps/daemon/dist/cli.js`
 * so the packaged Windows installer bundles the exact ABI-matched Node runtime
 * for `better_sqlite3.node` (zero system Node.js dependency on target PCs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const destDir = path.join(root, 'apps', 'daemon', 'dist');
const binName = process.platform === 'win32' ? 'node.exe' : 'node';
const dest = path.join(destDir, binName);

fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(process.execPath, dest);
if (process.platform !== 'win32') {
  fs.chmodSync(dest, 0o755);
}
console.log(`Staged daemon Node runtime (${process.version}, ABI ${process.versions.modules}) -> ${dest}`);
