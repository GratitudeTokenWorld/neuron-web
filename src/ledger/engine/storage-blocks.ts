import type { Block } from '../../engine/core/block.js';

/** The storage event StorageManager listens for, if this block raises one. */
export function storageEventFor(block: Block): [string, Record<string, unknown>] | null {
  switch (block.type) {
    case 'storage-register':
      return ['storage:registered', { pub: block.accountId, capacityGB: block.storage?.capacityGB ?? 0 }];
    case 'storage-deregister':
      return ['storage:deregistered', { pub: block.accountId }];
    case 'storage-commit':
      return ['storage:committed', { pub: block.accountId, storedBytes: block.storedBytes ?? 0 }];
    default:
      return null;
  }
}

/** Can the network take custody of this size now? Counts only LIVE leases with free space. */
export function publishFeasibility<P extends { pub: string }>(
  live: readonly P[], freeBytes: (pub: string) => number, fileSizeBytes: number, minCopies: number,
): { feasible: boolean; providersWithCapacity: number; activeProviders: number; warning?: string } {
  const withSpace = live.filter(p => freeBytes(p.pub) >= fileSizeBytes);
  const feasible = withSpace.length >= minCopies;
  return {
    feasible,
    providersWithCapacity: withSpace.length,
    activeProviders: live.length,
    warning: feasible ? undefined
      : `Only ${withSpace.length} live provider(s) have enough free space (need ≥ ${minCopies} for redundancy). Upload may not be fully replicated.`,
  };
}
