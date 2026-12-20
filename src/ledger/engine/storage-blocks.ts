import type { Block, StoragePayload } from '../../engine/core/block.js';
import { settlementOutcome } from '../../engine/content/storage-settlement.js';
import { receiptEnvelopeForBlock, MAX_CODEC_RECEIPTS } from '../../engine/core/block-codec.js';

export interface SettleRoots { serviceRoot?: string }

/**
 * The settle payload: receipts + roots ride IN the block so every peer
 * re-derives the same figure. Each receipt is cut to the fields the block
 * encodes; one the codec cannot carry is left out (it would otherwise make
 * every settle of this provider unencodable — block-codec.ts).
 */
export function buildSettlePayload(
  receipts: ReadonlyArray<{ receipt: unknown; signature: string }>,
  periodIndex: number,
  roots?: SettleRoots,
): StoragePayload {
  const carried = receipts.map(receiptEnvelopeForBlock).filter(e => e !== null).slice(0, MAX_CODEC_RECEIPTS);
  return {
    periodIndex,
    receipts: carried,
    ...(roots?.serviceRoot ? { serviceRoot: roots.serviceRoot } : {}),
  } as StoragePayload;
}

/**
 * The settle amount from the validator's own credit figure, never caller
 * arithmetic: their agreeing is the security argument. Bytes are not currency:
 * `settlementOutcome` converts at 1 UNIT per GB served, in milli-UNIT (minting
 * bytes paid ~10⁶× too much). Mint only — storage is charged on the storer's
 * chain (D2), so a settle never nets negative.
 */
export function settlePayable(
  credit: { payableBytes: number; distinctReaders: number; reason: string },
  periodIndex: number,
): { amount: bigint } | { error: string } {
  if (credit.payableBytes <= 0) return { error: `Nothing payable: ${credit.reason}` };
  const { minted } = settlementOutcome({
    claim: { creditedBytes: credit.payableBytes, distinctReaders: credit.distinctReaders, periodIndex },
  });
  // Under 1 milli-UNIT of credit: nothing to write yet; receipts are cumulative, so it carries forward.
  if (minted <= 0) return { error: `Nothing payable: ${credit.payableBytes} credited byte(s) mint under 1 milli-UNIT` };
  return { amount: BigInt(minted) };
}

/** The storage event StorageManager listens for, if this block raises one. */
export function storageEventFor(block: Block): [string, Record<string, unknown>] | null {
  switch (block.type) {
    case 'storage-register':
      return ['storage:registered', { pub: block.accountId, capacityGB: block.storage?.capacityGB ?? 0 }];
    case 'storage-deregister':
      return ['storage:deregistered', { pub: block.accountId }];
    case 'storage-commit':
      return ['storage:committed', { pub: block.accountId, storedBytes: block.storedBytes ?? 0 }];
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
