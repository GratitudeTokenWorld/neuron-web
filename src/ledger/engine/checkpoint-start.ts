/**
 * Starting an account from its checkpoint instead of its genesis (§4.6,
 * prerequisites 2 and 7): what a holder must fetch, and what it checks before
 * it holds anything. The suffix then joins through `addBlock` like any chain.
 *
 * What it rests on: k cosigners replayed the prefix and signed its balance,
 * its unshown receives and its state hash — the trust a light (G2) claim
 * already places in them (§13 S34), here for the whole prefix. k colluding
 * cosigners can state a false one; a full replay alone would catch it.
 */
import { verifyBlock, type Block } from '../../engine/core/block.js';
import { verifyInclusion, segmentPath, segmentStarts } from '../../engine/core/accumulator.js';
import type { QuorumPolicy } from '../../engine/core/attestation.js';
import {
  checkpointBlockError, checkpointFromHex, cosignedStatement, type CheckpointPolicy, type CheckpointStatement,
} from '../../engine/core/checkpoint.js';
import { chainStepError } from '../../engine/core/chain-step.js';
import {
  anchorStateFromHex, anchorStateHash, anchorStateOf, encodeAnchorState, type AnchorBase, type AnchorState,
} from '../../engine/core/anchor-state.js';
import { bytesToHex, hexToBytes, type Hex } from '../../engine/core/hash.js';
import { heldTokens, tokensRoot } from '../../engine/core/nft.js';
import { isPermanentCheckpoint, permanentCheckpoints } from '../../engine/core/stale-source.js';
import { checkGenesis } from './block-rules.js';

/** Everything below the suffix: O(what the prefix left behind), never O(its length). */
export interface CheckpointStart {
  genesis: Block;
  /** A PERMANENT checkpoint: only there does the accumulator restart, so only there can a holder check later roots. */
  checkpoint: Block;
  /** The block it covers last: its balance, storage charge and root are checked against it. */
  parent: Block;
  /** The encoded {@link AnchorState}, hex: exactly the bytes `stateHash` commits. */
  state: string;
  /** The blocks `state.refs` names, in that order. */
  refs: Block[];
}

/** Built by any holder of the chain from `checkpoint` back (`base` when it was itself started late); null when it cannot. */
export function buildCheckpointStart(chain: readonly Block[], index: number, policy: CheckpointPolicy, base?: AnchorBase): CheckpointStart | null {
  const at = chain.findIndex(b => b.index === index);
  const checkpoint = chain[at], parent = chain[at - 1];
  if (checkpoint?.type !== 'checkpoint' || parent?.index !== index - 1 || (base && index < base.index)) return null;
  const own = permanentCheckpoints(chain.filter(b => b.index === 0 || b.index >= (base?.index ?? 0)), policy.periodMs);
  if (!own.some(p => p.index === index)) return null;
  const state = base?.index === index ? base.state
    : anchorStateOf(chain, index - 1, checkpointFromHex(checkpoint.checkpoint).statement.pendingReceives, policy, base);
  const byIndex = new Map(chain.map(b => [b.index, b]));
  const refs = state.refs.map(r => byIndex.get(r.index)!);
  return { genesis: chain[0]!, checkpoint, parent, state: bytesToHex(encodeAnchorState(state)), refs };
}

/** A string says why a start is refused. Reads nothing but its arguments: two nodes agree on it whatever else they hold. */
export function verifyCheckpointStart(
  s: CheckpointStart, identity: QuorumPolicy, policy: CheckpointPolicy,
): { state: AnchorState; statement: CheckpointStatement } | string {
  try {
    const { genesis, checkpoint, parent, refs } = s;
    const pub = checkpoint.accountId;
    if (genesis.accountId !== pub || genesis.index !== 0 || !verifyBlock(genesis)) return 'genesis is not this account\'s';
    const bad = checkGenesis(genesis, identity);
    if (bad) return bad;

    const st = cosignedStatement(checkpoint, pub, policy);
    if (typeof st === 'string') return st;
    if (st.genesis !== genesis.hash) return 'checkpoint names another genesis';
    if (parent.accountId !== pub || !verifyBlock(parent)) return 'parent failed signature/hash check';
    const step = chainStepError(checkpoint, parent) ?? checkpointBlockError(checkpoint, parent, undefined, policy);
    if (step) return step;

    if (anchorStateHash(hexToBytes(s.state)) !== st.stateHash) return 'state is not the one the checkpoint commits';
    const state = anchorStateFromHex(s.state);
    const last = state.permanents[state.permanents.length - 1];
    if (st.keptSeq !== state.permanents.length || st.keptPrev !== (last?.hash ?? genesis.hash)) return 'state misses a permanent checkpoint';
    if (!isPermanentCheckpoint(checkpoint.timestamp, genesis.timestamp, last, policy.periodMs)) return 'a chain starts at a permanent checkpoint only';
    // Leaf 0 of its own segment.
    if (!verifyInclusion(checkpoint.accumulatorRoot, checkpoint.hash, 0, 1, [])) return 'checkpoint does not start its own segment';

    if (refs.length !== state.refs.length) return 'start carries other blocks than its state names';
    for (const [i, r] of state.refs.entries()) {
      const b = refs[i]!;
      if (b.hash !== r.hash || b.index !== r.index || b.accountId !== pub || !verifyBlock(b)) return `block #${r.index} is not the one the state names`;
    }
    const held = new Map(refs.map(b => [b.index, b]));
    let pending = 0n;
    for (const i of st.pendingReceives) {
      const b = held.get(i);
      if (!b) return 'state omits a pending receive';
      if (b.type !== 'nft-receive') pending += b.amount ?? 0n;
    }
    const tokens = heldTokens(refs, st.throughIndex, st.pendingReceives);
    if (pending !== st.pending || tokens.length !== st.tokens || tokensRoot(tokens) !== st.tokensRoot) return 'state does not give what the checkpoint states';
    return { state, statement: st };
  } catch (e) { return `malformed: ${(e as Error).message}`; }
}

/**
 * One block from before a holder's start: what a recall, a pooled list or a
 * device's cut may still name. Committed by the root its segment's closing
 * checkpoint states; that checkpoint is one the holder's own state lists, so
 * no signature is asked again.
 */
export interface EarlierBlock { block: Block; closedBy: Block; proof: Hex[] }

export function buildEarlierBlock(chain: readonly Block[], index: number, periodMs: number): EarlierBlock | null {
  if (!chain[index] || chain.some((b, i) => b.index !== i)) return null;
  const p = segmentPath(chain, segmentStarts(chain, periodMs), index);
  return p.closedAt === undefined ? null : { block: chain[index]!, closedBy: chain[p.closedAt]!, proof: p.proof };
}

/** `cuts`: the holder's permanent checkpoints, its start last. */
export function earlierBlockError(e: EarlierBlock, pub: string, cuts: readonly { index: number; hash: Hex }[]): string | undefined {
  try {
    if (e.block.accountId !== pub || !verifyBlock(e.block)) return 'block failed signature/hash check';
    const k = cuts.findIndex(c => c.hash === e.closedBy.hash);
    if (k < 0 || !verifyBlock(e.closedBy)) return 'closed by a checkpoint this chain does not have';
    const s = checkpointFromHex(e.closedBy.checkpoint).statement;
    const start = cuts[k - 1]?.index ?? 0;
    if (!verifyInclusion(s.throughRoot, e.block.hash, e.block.index - start, s.throughIndex - start + 1, e.proof)) return 'block is not committed by that checkpoint';
    return undefined;
  } catch (err) { return `malformed: ${(err as Error).message}`; }
}
