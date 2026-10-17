/**
 * The legacy AccountBlock path, kept until its callers migrate (CLAUDE.md →
 * *The migration seam*). Both entry points are reached only from the
 * IDB resync of legacy blocks; EngineLedger.votes reads every block
 * 'confirmed', so the conflict vote returns at its first line.
 * Moved here unchanged from node.ts — it is not the engine path.
 */
import type { AccountBlock } from '../../core/dag-block';
import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import { VoteManager } from '../../core/vote';
import { legacyConflictApproval } from './votes';

export interface LegacyHost {
  ledger: Pick<EngineLedger,
    'votes' | 'allBlocks' | 'getAccountBalance' | 'getAccountHead' | 'castVote' | 'createReceive' | 'addBlock'>;
  net: Pick<Libp2pNetwork, 'isLockedOut' | 'publishVote' | 'publishBlock'>;
  localKeys: ReadonlyMap<string, KeyPair>;
  emit(event: string, data: unknown): void;
}

/** Legacy conflict vote: approve the earliest block, reject locked accounts, abstain without parent context. */
export async function voteIfConflict(host: LegacyHost, block: AccountBlock): Promise<void> {
  const { ledger, net } = host;
  if (ledger.votes.getStatus(block.hash) !== 'conflict') return;

  // No parent context ⇒ abstain, so an uninformed vote cannot bias the outcome.
  const hasParentContext = block.index === 0 || ledger.allBlocks.has(block.previousHash);
  if (!hasParentContext) {
    for (const [pub, keys] of host.localKeys) {
      const balance = ledger.getAccountBalance(pub);
      if (balance <= 0) continue;
      const head = ledger.getAccountHead(pub);
      const vote = await VoteManager.createVote(block.hash, false, balance, keys, head?.hash, true);
      ledger.castVote(vote);
      net.publishVote(vote);
    }
    return;
  }

  // Locked accounts are always rejected; otherwise earliest timestamp wins, ties by hash.
  const isLocked = net.isLockedOut(block.accountPub);
  const siblings = ledger.votes.getSiblings!(block.hash);
  const approve = legacyConflictApproval(block, isLocked, siblings, (h) => ledger.allBlocks.get(h));
  for (const [pub, keys] of host.localKeys) {
    const balance = ledger.getAccountBalance(pub);
    if (balance <= 0) continue;
    const head = ledger.getAccountHead(pub);
    const vote = await VoteManager.createVote(block.hash, approve, balance, keys, head?.hash);
    ledger.castVote(vote);
    net.publishVote(vote);
  }
}

/**
 * Legacy auto-receive. ⚠ Passes the APP key pair where createReceive expects
 * engine signer keys (the engine path derives them with
 * engineKeysFromAppPrivate) — preserved as found; see the split report.
 */
export async function autoReceiveLegacy(host: LegacyHost, block: AccountBlock): Promise<void> {
  const { ledger, net } = host;
  if (block.type !== 'send' || !block.recipient) return;
  const keys = host.localKeys.get(block.recipient);
  if (!keys) return;
  setTimeout(async () => {
    const result = await ledger.createReceive(block.recipient!, block.hash, keys);
    if (result.block) {
      await ledger.addBlock(result.block);
      net.publishBlock(result.block as unknown as AccountBlock);
      host.emit('auto:received', { from: block.accountPub, amount: block.amount });
    }
  }, 500);
}
