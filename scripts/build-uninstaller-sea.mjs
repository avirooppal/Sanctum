import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * Builds the headless Sanctum uninstaller + standalone cleanup tool as
 * self-contained Windows exes using Node SEA (spec/08 §14 decision):
 *
 *   1. esbuild bundles apps/uninstaller/src/main.ts (+ @sanctum sources)
 *      into one CommonJS file. One bundle serves both exes; `--cleanup`
 *      switches the CLI into standalone cleanup mode (T-33).
 *   2. `node --experimental-sea-config` produces the SEA blob.
 *   3. postject injects the blob into a copy of the current node.exe.
 *   4. The injected exe is emitted twice (`sanctum-uninstaller.exe` for the
 *      NSIS hooks, `sanctum-cleanup.exe` for the portable tool), each with a
 *      SHA-256 sidecar, plus a portable zip of the cleanup tool + README.
 *
 * Outputs (apps/uninstaller/dist):
 *   - sanctum-uninstaller.exe (+ .sha256) — packaged by electron-builder
 *     `extraResources` and invoked by the NSIS hooks.
 *   - sanctum-cleanup.exe (+ .sha256) — portable cleanup tool (REQ-043).
 *   - sanctum-cleanup-<version>-win-x64.zip (+ .sha256) — portable bundle.
 */

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

// Resolve postject's CLI through its package.json `bin` field: the entry
// moved between versions (bin/postject.js in 0.x, dist/cli.js in 1.x).
function resolvePostjectBin() {
  const pkgJsonPath = require.resolve('postject/package.json');
  const pkgDir = path.dirname(pkgJsonPath);
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const binEntry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.postject;
  if (!binEntry) throw new Error('postject package.json has no bin entry.');
  return path.resolve(pkgDir, binEntry);
}
const postjectBin = resolvePostjectBin();

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const entry = path.join(root, 'apps', 'uninstaller', 'src', 'main.ts');
const outDir = path.join(root, 'apps', 'uninstaller', 'dist');
const exePath = path.join(outDir, 'sanctum-uninstaller.exe');
const cleanupExePath = path.join(outDir, 'sanctum-cleanup.exe');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const version = require(path.join(root, 'package.json')).version;

function sha256OfFile(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/** Writes a sha256sum-compatible sidecar: `<hex>  <filename>`. */
function writeSha256Sidecar(filePath) {
  const sidecar = `${filePath}.sha256`;
  fs.writeFileSync(sidecar, `${sha256OfFile(filePath)}  ${path.basename(filePath)}\n`, 'ascii');
  return sidecar;
}

const CLEANUP_README = `Sanctum cleanup tool (portable)
===============================

sanctum-cleanup.exe removes leftovers of Sanctum Desktop after the app was
uninstalled or hand-deleted. It is fully standalone:

  - No installer, daemon, Node.js, or the original install needed.
  - Works even when the app, data ledger, install manifest, and installer
    are all gone.
  - No telemetry, no network access, no cloud anything. Everything runs
    locally on your PC.

Usage (from any folder; nothing is installed):

  sanctum-cleanup.exe --cleanup --scan
      Shows the "What I found" report. Deletes nothing.

  sanctum-cleanup.exe --cleanup --copy-data "D:\\My backups"
      Saves a copy of your Sanctum data folder first.

  sanctum-cleanup.exe --cleanup --apply --yes
      Deletes only the items selected in the report. Ambiguous items start
      unchecked; add --select B1,B5 to pick exact ids, or --all to include
      items marked "review".

  sanctum-cleanup.exe --cleanup --apply --yes --save-copy "D:\\My backups"
      Copies your data before deleting anything.

Items owned by other apps, by you, or by Windows are never deleted. Verify
the download against the sidecar file:

  certutil -hashfile sanctum-cleanup.exe SHA256

Expected SHA-256:
`;

function buildPortableZip() {
  const zipPath = path.join(outDir, `sanctum-cleanup-${version}-win-x64.zip`);
  fs.rmSync(zipPath, { force: true });
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-cleanup-zip-'));
  try {
    const stagedExe = path.join(staging, 'sanctum-cleanup.exe');
    fs.copyFileSync(cleanupExePath, stagedExe);
    fs.writeFileSync(
      path.join(staging, 'README-cleanup.txt'),
      `${CLEANUP_README}${sha256OfFile(cleanupExePath)}\n`,
      'ascii',
    );
    fs.copyFileSync(writeSha256Sidecar(cleanupExePath), path.join(staging, 'sanctum-cleanup.exe.sha256'));
    // Compress-Archive is built into Windows PowerShell 5+; the SEA exe build
    // is Windows-only anyway. -Path (not -LiteralPath) so `*` expands.
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference = 'Stop'; Compress-Archive -Path '${staging}\\*' -DestinationPath '${zipPath}' -Force`,
      ],
      { stdio: 'inherit', windowsHide: true },
    );
    if (!fs.existsSync(zipPath)) throw new Error('Compress-Archive did not produce the zip.');
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return zipPath;
}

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

  // 4. The same injected exe is the portable cleanup tool (T-33): one bundle,
  //    two names; `--cleanup` dispatches the standalone cleanup CLI.
  fs.copyFileSync(exePath, cleanupExePath);

  // Smoke tests: --help must exit 0 for both entry points.
  const smoke = [
    [exePath, ['--help'], 'uninstaller'],
    [cleanupExePath, ['--cleanup', '--help'], 'cleanup tool'],
  ];
  let smokeFailed = false;
  for (const [target, args, label] of smoke) {
    try {
      execFileSync(target, args, { stdio: 'pipe', windowsHide: true, timeout: 30_000 });
      console.log(`Built ${target} (${label} smoke test passed).`);
    } catch (err) {
      console.error(`Warning: ${label} smoke test failed: ${err.message}`);
      smokeFailed = true;
    }
  }
  if (smokeFailed) process.exitCode = 1;

  // 5. SHA-256 sidecars + portable zip (REQ-043: publish the hash with the
  //    artifact so users can verify the download).
  writeSha256Sidecar(exePath);
  writeSha256Sidecar(cleanupExePath);
  const zipPath = buildPortableZip();
  writeSha256Sidecar(zipPath);
  console.log(`Portable cleanup bundle: ${zipPath}`);
  console.log(`  SHA-256 (exe):   ${sha256OfFile(cleanupExePath)}`);
  console.log(`  SHA-256 (zip):   ${sha256OfFile(zipPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});