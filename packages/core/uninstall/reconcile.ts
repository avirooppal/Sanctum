import { SANCTUM_LABEL_MANAGED, type UninstallInventory } from '@sanctum/contracts';
import { itemIdentity } from './inventory.js';
import { ownershipIdentity, type InstallLedger } from './ledger.js';

export interface ReconcileOwnershipOptions {
  readonly ledger: InstallLedger;
  readonly inventory: UninstallInventory;
}

export interface ReconcileOwnershipResult {
  readonly adopted: number;
  readonly preexisting: number;
  readonly skipped: number;
}

const PREEXISTING_KINDS = new Set(['model', 'image', 'wsl_distro']);

/**
 * First-run adoption after an upgrade. Read-only against the machine: it only
 * appends `adopt` events for items whose ownership is already proven by the
 * manifest, an ownership label, or the scanner's exact-name resolution.
 * Never writes `delete` and never deletes anything.
 */
export function reconcileOwnership(
  options: ReconcileOwnershipOptions,
): ReconcileOwnershipResult {
  const { ledger, inventory } = options;
  const known = new Set(
    ledger.readOwnedEvents().map((event) =>
      ownershipIdentity({
        id: event.id,
        kind: event.kind,
        path: event.path ?? null,
        registry: event.registry ?? null,
        container: event.container ?? null,
      }),
    ),
  );

  let adopted = 0;
  let preexisting = 0;
  let skipped = 0;

  for (const item of inventory.items) {
    if (!item.present) continue;
    const identity = itemIdentity(item);
    if (known.has(identity)) continue;

    if (item.owner === 'sanctum' && item.removable) {
      const proven =
        item.sources.includes('manifest') ||
        item.container?.labels?.[SANCTUM_LABEL_MANAGED] === 'true' ||
        /ownership (?:label|marker)/i.test(item.evidence ?? '');
      if (!proven) {
        skipped += 1;
        continue;
      }
      ledger.recordAdopt({
        kind: item.kind,
        owner: 'sanctum',
        path: item.path,
        registry: item.registry,
        container: item.container,
        bytes: item.bytes,
        details: { artifactId: item.artifactId, source: 'reconcile' },
      });
      known.add(identity);
      adopted += 1;
      continue;
    }

    if (item.owner === 'preexisting' && PREEXISTING_KINDS.has(item.kind)) {
      ledger.recordAdopt({
        kind: item.kind,
        owner: 'preexisting',
        path: item.path,
        container: item.container,
        details: { artifactId: item.artifactId, source: 'reconcile' },
      });
      known.add(identity);
      preexisting += 1;
    }
  }

  return { adopted, preexisting, skipped };
}
