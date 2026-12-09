import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * Builds the headless Sanctum uninstaller as a self-contained Windows exe
 * using Node SEA (spec/08 §14 decision):
 *
 *   1. esbuild bundles apps/uninstaller/src/main.ts (+ @sanctum sources)
 *      into one CommonJS file.
 *   2. `node --experimental-sea-config` produces the SEA blob.
 *   3. postject injects the blob into a copy of the current node.exe.
 *
 * Output: apps/uninstaller/dist/sanctum-uninstaller.exe, packaged by
 * electron-builder `extraResources` and invoked by the NSIS hooks.
 */

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const postjectBin = require.resolve('postject/bin/postject.js');

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const entry = path.join(root, 'apps', 'uninstaller', 'src', 'main.ts');
const outDir = path.join(root, 'apps', 'uninstaller', 'dist');
const exePath = path.join(outDir, 'sanctum-uninstaller.exe');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

async function main() {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Single-file CJS bundle with @sanctum packages aliased to source TS.
  const bundlePath = path.join(outDir, 'uninstaller-bundle.cjs');
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: bundlePath,
    alias: {
      '@sanctum/contracts': path.join(root, 'packages', 'contracts', 'index.ts'),
      '@sanctum/core/uninstall': path.join(root, 'packages', 'core', 'uninstall', 'index.ts'),
    },
    logLevel: 'info',
  });

  // 2. SEA blob.
  const seaConfigPath = path.join(outDir, 'sea-config.json');
  const blobPath = path.join(outDir, 'sea-prep.blob');
  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: blobPath,
        disableExperimentalSEAWarning: true,
      },
      null,
      2,
    ),
  );
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    stdio: 'inherit',
  });

  if (process.platform !== 'win32') {
    console.log('SEA exe injection is Windows-only; leaving the JS bundle in place.');
    return;
  }

  // 3. Copy node.exe and inject the blob.
  fs.copyFileSync(process.execPath, exePath);
  execFileSync(
    process.execPath,
    [postjectBin, exePath, 'NODE_SEA_BLOB', blobPath, '--sentinel-fuse', SEA_FUSE],
    { stdio: 'inherit' },
  );
  fs.rmSync(blobPath, { force: true });

  // Smoke test: --help must exit 0.
  try {
    execFileSync(exePath, ['--help'], { stdio: 'pipe', windowsHide: true, timeout: 30_000 });
    console.log(`Built ${exePath} (smoke test passed).`);
  } catch (err) {
    console.error(`Warning: uninstaller smoke test failed: ${err.message}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});