import type { Block, StoragePayload } from '../../engine/core/block.js';
import { settlementOutcome } from '../../engine/content/storage-settlement.js';

export interface SettleRoots { publishRoot?: string; serviceRoot?: string; storedBytes?: number }

/** The settle payload: receipts + roots ride IN the block so every peer re-derives the same figure. */
export function buildSettlePayload(
  receipts: ReadonlyArray<{ receipt: unknown; signature: string }>,
  periodIndex: number,
  roots?: SettleRoots,
): StoragePayload {
  return {
    periodIndex,
    receipts: receipts as never,
    ...(roots?.publishRoot ? { publishRoot: roots.publishRoot } : {}),
    ...(roots?.serviceRoot ? { serviceRoot: roots.serviceRoot } : {}),
    // What this account stores, hence BURNS — in the block so every validator
    // subtracts the same figure. ⚠ OPEN: self-reported (SCREENING.md §11, S2).
    storedBytes: Math.max(0, Math.floor(roots?.storedBytes ?? 0)),
  } as StoragePayload;
}

/**
 * The settle amount from the validator's own credit figure, never caller
 * arithmetic: their agreeing is the security argument. Bytes are not currency:
 * `settlementOutcome` converts at 1 UNIT per GB served minus the burn above the
 * free tier, in milli-UNIT (minting bytes paid ~10⁶× too much).
 */
export function settlePayable(
  credit: { payableBytes: number; distinctReaders: number; reason: string },
  storage: StoragePayload,
  periodIndex: number,
): { amount: bigint } | { error: string } {
  if (credit.payableBytes <= 0) return { error: `Nothing payable: ${credit.reason}` };
  const outcome = settlementOutcome({
    claim: {
      creditedBytes: credit.payableBytes,
      distinctReaders: credit.distinctReaders,
      storedBytes: storage.storedBytes ?? 0,
      periodIndex,
    },
  });
  // Burn > mint: no block is written and that period's burn is never charged —
  // there is no debt primitive (ARCHITECTURE.md §13 R10, PROPOSALS D2).
  const payable = Math.max(0, outcome.net);
  if (payable <= 0) {
    return { error: `Nothing payable: storage burn ${outcome.burned} exceeds service credit ${outcome.minted}` };
  }
  return { amount: BigInt(payable) };
}

/** The storage event StorageManager listens for, if this block raises one. */
export function storageEventFor(block: Block): [string, Record<string, unknown>] | null {
  switch (block.type) {
    case 'storage-register':
      return ['storage:registered', { pub: block.accountId, capacityGB: block.storage?.capacityGB ?? 0 }];
    case 'storage-deregister':
      return ['storage:deregistered', { pub: block.accountId }];
    case 'storage-settle':
      return ['storage:settled', {
        pub: block.accountId,
        amount: Number(block.amount ?? 0n),
        periodIndex: block.storage?.periodIndex ?? 0,
        readers: block.storage?.receipts?.length ?? 0,
      }];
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
