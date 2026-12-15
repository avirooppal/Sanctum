import process from 'node:process';
import { UNINSTALL_EXIT_FATAL } from '@sanctum/contracts';
import { runCli } from './cli.js';

/**
 * SEA entry point: bundled into sanctum-uninstaller.exe by
 * scripts/build-uninstaller-sea.mjs. Exits with the engine's code and never
 * hangs the installer waiting on a stray handle.
 */
runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
    setTimeout(() => process.exit(code), 15_000).unref();
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Sanctum uninstaller failed: ${message}`);
    process.exitCode = UNINSTALL_EXIT_FATAL;
    setTimeout(() => process.exit(UNINSTALL_EXIT_FATAL), 15_000).unref();
  });