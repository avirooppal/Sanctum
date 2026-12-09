import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVICE_DIRS = new Set([
  'harness',
  'routines',
  'security',
  'connectors',
  'importers',
  'capabilities',
  'uninstall',
]);

const ADAPTER_DIRS = new Set(['providers', 'computer', 'storage']);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', '.git', 'reference']);

/**
 * Extract all static, re-export, dynamic import, and require specifiers from source text.
 * Strips single-line and multi-line comments first to avoid false positives.
 */
export function extractImports(sourceText) {
  const withoutComments = sourceText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');

  const specifiers = new Set();
  const patterns = [
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\b(?:import|export)\s+(?:type\s+)?[^;]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];

  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(withoutComments)) !== null) {
      if (match[1]) {
        specifiers.add(match[1]);
      }
    }
  }
  return Array.from(specifiers);
}

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function walkFiles(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, results);
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results;
}

function resolveRelativeTarget(rootDir, fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const resolved = path.resolve(path.dirname(fromFile), specifier);
  return toPosix(path.relative(rootDir, resolved));
}

function classifyLayer(relPosixPath) {
  if (relPosixPath.startsWith('apps/desktop/renderer/')) return { layer: 'renderer' };
  if (relPosixPath.startsWith('apps/desktop/preload/')) return { layer: 'desktop-preload' };
  if (relPosixPath.startsWith('apps/desktop/main/')) return { layer: 'desktop-main' };
  if (relPosixPath.startsWith('apps/daemon/')) return { layer: 'daemon' };
  if (relPosixPath.startsWith('packages/contracts/')) return { layer: 'contracts' };
  if (relPosixPath.startsWith('packages/core/')) {
    const parts = relPosixPath.split('/');
    const sub = parts[2] ?? '';
    if (SERVICE_DIRS.has(sub)) return { layer: 'core-service', sub };
    if (ADAPTER_DIRS.has(sub)) return { layer: 'core-adapter', sub };
    return { layer: 'core-root', sub };
  }
  return { layer: 'other' };
}

function isCssImport(specifier) {
  return /\.(?:css|scss|sass|less)(?:\?.*)?$/i.test(specifier);
}

function isReactImport(specifier) {
  return (
    specifier === 'react' ||
    specifier.startsWith('react/') ||
    specifier === 'react-dom' ||
    specifier.startsWith('react-dom/')
  );
}

function isNodeOrElectronOrSqliteImport(specifier) {
  return (
    specifier === 'electron' ||
    specifier.startsWith('electron/') ||
    specifier === 'fs' ||
    specifier.startsWith('fs/') ||
    specifier === 'child_process' ||
    specifier.startsWith('node:') ||
    specifier === 'better-sqlite3' ||
    specifier === 'sqlite3'
  );
}

/**
 * Validate architectural layer boundaries for a repository root.
 * Returns an array of violation objects: { file, specifier, rule }.
 */
export function checkBoundaries(rootDir) {
  const absRoot = path.resolve(rootDir);
  const scanRoots = [
    path.join(absRoot, 'packages'),
    path.join(absRoot, 'apps'),
  ];

  const violations = [];

  for (const scanRoot of scanRoots) {
    for (const filePath of walkFiles(scanRoot)) {
      const relPath = toPosix(path.relative(absRoot, filePath));
      const { layer } = classifyLayer(relPath);
      if (layer === 'other') continue;

      const ext = path.extname(filePath).toLowerCase();

      // Rule: No JSX/TSX files inside packages/core or apps/daemon
      if (
        (layer === 'daemon' ||
          layer === 'core-service' ||
          layer === 'core-adapter' ||
          layer === 'core-root') &&
        (ext === '.tsx' || ext === '.jsx')
      ) {
        violations.push({
          file: relPath,
          specifier: relPath,
          rule: 'Backend (packages/core and apps/daemon) must not contain JSX/TSX files.',
        });
      }

      const content = fs.readFileSync(filePath, 'utf8');
      const specifiers = extractImports(content);

      for (const spec of specifiers) {
        const relTarget = resolveRelativeTarget(absRoot, filePath, spec);

        // 1. Renderer boundary
        if (layer === 'renderer') {
          if (isNodeOrElectronOrSqliteImport(spec)) {
            violations.push({
              file: relPath,
              specifier: spec,
              rule: 'Renderer must not import Electron, Node built-ins (fs/child_process/node:*), or SQLite.',
            });
          } else if (
            spec === '@sanctum/core' ||
            spec.startsWith('@sanctum/core/') ||
            spec === '@sanctum/daemon' ||
            spec.startsWith('@sanctum/daemon/') ||
            (relTarget &&
              (relTarget.startsWith('packages/core') ||
                relTarget.startsWith('apps/daemon') ||
                relTarget.startsWith('apps/desktop/main') ||
                relTarget.startsWith('apps/desktop/preload')))
          ) {
            violations.push({
              file: relPath,
              specifier: spec,
              rule: 'Renderer may only import @sanctum/contracts (never packages/core, apps/daemon, or Electron main/preload).',
            });
          }
        }

        // 2. Backend (packages/core & apps/daemon): forbid React, CSS, apps/desktop
        if (
          layer === 'daemon' ||
          layer === 'core-service' ||
          layer === 'core-adapter' ||
          layer === 'core-root'
        ) {
          if (isReactImport(spec) || isCssImport(spec)) {
            violations.push({
              file: relPath,
              specifier: spec,
              rule: 'packages/core and apps/daemon must never import React or CSS.',
            });
          }
          if (
            spec === '@sanctum/desktop' ||
            spec.startsWith('@sanctum/desktop/') ||
            (relTarget && relTarget.startsWith('apps/desktop'))
          ) {
            violations.push({
              file: relPath,
              specifier: spec,
              rule: 'Backend modules must never import from apps/desktop.',
            });
          }
        }

        // 3. packages/core services & adapters must not import apps/*
        if (layer === 'core-service' || layer === 'core-adapter' || layer === 'core-root') {
          if (
            spec === '@sanctum/daemon' ||
            spec.startsWith('@sanctum/daemon/') ||
            (relTarget && relTarget.startsWith('apps/'))
          ) {
            violations.push({
              file: relPath,
              specifier: spec,
              rule: 'packages/core must never import from apps/*.',
            });
          }
        }

        // 4. Adapters (providers, computer, storage) must not import services
        if (layer === 'core-adapter') {
          const targetsServicePkg = Array.from(SERVICE_DIRS).some(
            (svc) => spec === `@sanctum/core/${svc}` || spec.startsWith(`@sanctum/core/${svc}/`),
          );
          const targetsServiceRel =
            relTarget &&
            relTarget.startsWith('packages/core/') &&
            SERVICE_DIRS.has(relTarget.split('/')[2] ?? '');

          if (targetsServicePkg || targetsServiceRel) {
            violations.push({
              file: relPath,
              specifier: spec,
              rule: 'Adapters (providers, computer, storage) must not import services (harness, routines, security, connectors, importers, capabilities).',
            });
          }
        }

        // 5. packages/contracts must not import packages/core, apps/*, electron, sqlite, react
        if (layer === 'contracts') {
          if (
            spec === '@sanctum/core' ||
            spec.startsWith('@sanctum/core/') ||
            spec === '@sanctum/daemon' ||
            spec.startsWith('@sanctum/daemon/') ||
            spec === '@sanctum/desktop' ||
            spec.startsWith('@sanctum/desktop/') ||
            isReactImport(spec) ||
            isCssImport(spec) ||
            spec === 'electron' ||
            spec.startsWith('electron/') ||
            spec === 'better-sqlite3' ||
            spec === 'sqlite3' ||
            (relTarget &&
              (relTarget.startsWith('packages/core') || relTarget.startsWith('apps/')))
          ) {
            violations.push({
              file: relPath,
              specifier: spec,
              rule: 'packages/contracts must not import packages/core, apps/*, Electron, SQLite, React, or CSS.',
            });
          }
        }
      }
    }
  }

  return violations;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const rootArgIdx = process.argv.indexOf('--root');
  const targetRoot =
    rootArgIdx !== -1 && process.argv[rootArgIdx + 1]
      ? path.resolve(process.argv[rootArgIdx + 1])
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  const violations = checkBoundaries(targetRoot);
  if (violations.length > 0) {
    console.error(`Layer boundary check failed with ${violations.length} violation(s):`);
    for (const v of violations) {
      console.error(`  - ${v.file}: forbidden import "${v.specifier}" -> ${v.rule}`);
    }
    process.exit(1);
  }
  console.log('Layer boundary check passed (0 violations).');
}
