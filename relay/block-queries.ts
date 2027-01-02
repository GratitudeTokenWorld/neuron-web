/**
 * The archive queries over engine-block rows — what `/providers`, `/head-proof`,
 * `/token`, `/pending-sends` and the delta server compute — answered from the
 * store's indexes (engine-row-store.ts), so each costs O(its answer), never
 * O(archive). Pure over the store they are handed, so the selection rules are
 * testable without a server.
 */

import { bytesToBase64 } from '../src/engine/core/block-codec.js';
import { MerkleTree, segmentPath, segmentStarts, type TreeOver } from '../src/engine/core/accumulator.js';
import { anchorCustody, MAX_PACKET_HISTORY } from '../src/engine/core/counterparty-proof.js';
import { decodeBlock } from '../src/engine/core/block.js';
import type { CustodyProof } from '../src/engine/core/nft.js';
import type { CheckpointPolicy } from '../src/engine/core/checkpoint.js';
import { permanentCheckpoints } from '../src/engine/core/stale-source.js';
import { buildCheckpointStart, buildEarlierBlock } from '../src/ledger/engine/checkpoint-start.js';
import type { EngineRow, EngineRowStore } from './engine-row-store.js';

/** A stored block as JSON answers carry it: its binary encoding, base64. */
const b64 = (r: EngineRow) => bytesToBase64(r.block);

/**
 * Provider discovery (ARCHITECTURE.md §8.4): the PROVIDERS' own signed blocks,
 * base64 binary, capped at `limit`, from the asker's `salt` on the ring (T4) —
 * selectDiscoveryBlocks' answer, kept by the store as rows arrive.
 */
export function selectProviderBlocks(store: EngineRowStore, network: string, limit: number, now: number, salt = '') {
  return store.providerRows(network, limit, now, salt).map(b64);
}

/**
 * The genesis blocks that show which human is behind each named account: its
 * own, and its main's for a sub-account — all depth one needs, and the archive
 * admits no deeper one (engine-blocks.ts → admissibleSubOpen). The asker
 * verifies both (engine/content/holder-proof.ts). O(1) per name.
 *
 * A device its main revoked gets that revoke instead of the main's open, after
 * every genesis: a client that reads revokes counts it for nothing, an older
 * one shows nobody behind it, and an answer stays within two blocks per name.
 */
export function selectGenesisBlocks(store: EngineRowStore, network: string, accounts: readonly string[]): string[] {
  const out = new Map<string, string>();
  const revokes = new Map<string, string>();
  for (const account of accounts) {
    const own = store.atIndex(network, account, 0)[0];
    if (!own) continue;
    const parent = own.type === 'sub-open' ? decodeBlock(own.block).parent : undefined;
    const cut = parent ? store.revokesOf(network, account)[0] : undefined;
    const main = parent && !cut ? store.atIndex(network, parent, 0)[0] : undefined;
    for (const row of main ? [own, main] : [own]) if (!out.has(row.hash)) out.set(row.hash, b64(row));
    if (cut) revokes.set(cut.hash, b64(cut));
  }
  return [...out.values(), ...revokes.values()];
}

/** A path needs every leaf of its segment, so a gappy/forked chain refuses. */
export function isContiguous(rows: EngineRow[]) {
  return rows.length > 0 && rows.every((r, i) => r.index === i);
}

/** counterparty-proof.ts's `ChainProof` and `ClosedSegment`, blocks as base64. */
interface ChainProofBody { open: string; head: string; base?: string; openProof: string[] }
interface ClosedBody { checkpoint: string; start: number }

/** Blocks of long segments whose trees are kept, in all: about 20 MB (DERIVED, 200 bytes a hash in memory, two a block). */
export const TREE_BLOCKS_KEPT = 50_000;
/** Below this a tree is made in a few ms. */
const LONG_SEGMENT = 512;

/**
 * The trees of long segments asked about lately, longest unused first. A tree is used again only over exactly the blocks it was made of, compared
 * one by one: the archive keeps what is signed, so a chain may show another block at a height it already answered for.
 */
export class SegmentTrees {
  readonly #kept = new Map<string, { hashes: string[]; tree: MerkleTree }>();
  #blocks = 0;

  constructor(private readonly max = TREE_BLOCKS_KEPT) {}

  readonly over: TreeOver = (chain, from, to) => {
    const first = chain[from]!.hash, kept = this.#kept.get(first);
    let hashes: string[] = [], tree = new MerkleTree();
    if (kept) {
      this.#kept.delete(first);
      this.#blocks -= kept.hashes.length;
      if (kept.hashes.length <= to - from && kept.hashes.every((h, i) => h === chain[from + i]!.hash)) ({ hashes, tree } = kept);
    }
    for (let i = from + hashes.length; i < to; i++) { tree.add(chain[i]!.hash); hashes.push(chain[i]!.hash); }
    if (hashes.length < LONG_SEGMENT || hashes.length > this.max) return tree;
    this.#kept.set(first, { hashes, tree });
    this.#blocks += hashes.length;
    for (const [key, t] of this.#kept) {
      if (this.#blocks <= this.max) break;
      this.#kept.delete(key);
      this.#blocks -= t.hashes.length;
    }
    return tree;
  };

  get size(): { segments: number; blocks: number } { return { segments: this.#kept.size, blocks: this.#blocks }; }
}
const trees = new SegmentTrees();

/** The chain part of a proof over a contiguous archived chain, and row `index`'s path in its segment. */
function chainProof(chain: EngineRow[], index: number): { body: ChainProofBody; proof: string[]; closed?: ClosedBody } {
  // Only the open and the checkpoints are dated by the segment rule: nothing else is decoded.
  const leaves = chain.map((r, i) => ({ hash: r.hash, type: r.type ?? '', timestamp: i === 0 || r.type === 'checkpoint' ? decodeBlock(r.block).timestamp : 0 }));
  const starts = segmentStarts(leaves);
  const base = starts[starts.length - 1]!;
  const p = segmentPath(leaves, starts, index, trees.over);
  return {
    body: {
      open: b64(chain[0]), head: b64(chain[chain.length - 1]),
      ...(base > 0 ? { base: b64(chain[base]) } : {}),
      openProof: segmentPath(leaves, starts, base, trees.over).proof,
    },
    proof: p.proof,
    ...(p.closedAt !== undefined ? { closed: { checkpoint: b64(chain[p.closedAt]), start: p.start } } : {}),
  };
}

export type HeadProofResult =
  | { ok: true; body: ChainProofBody & { send: string; history: string[]; anchorParent?: string; custody?: CustodyProof; sendProof: string[]; sendClosed?: ClosedBody } }
  | { ok: false; haveIndex: number; tooLong?: boolean };

/**
 * G2 proof packet for one transfer: { open, head, send, history } + RFC-6962
 * audit paths: leaf 0 of the head's segment (the open, or `base`), and the send
 * in its segment — the head's, or one a cosigned checkpoint closed (`sendClosed`).
 * `history` runs from the sender's latest checkpoint before the send (or its
 * open) through the send's parent, `anchorParent` is that checkpoint's parent:
 * the client step-checks all of it and asks the send be covered by what the
 * checkpoint's cosigners vouched for (D15, D19) — for an nft-send, `custody`
 * proves that checkpoint names the token (D24). Longer than
 * MAX_PACKET_HISTORY = the sender must checkpoint first (`tooLong`).
 * On a miss, `haveIndex` is how far our copy of the chain reaches (−1 if it is
 * gappy or absent) — the caller backfills from there.
 */
export function buildHeadProof(store: EngineRowStore, network: string, pub: string, send: string): HeadProofResult {
  const chain = store.chain(network, pub);
  const contiguous = isContiguous(chain);
  const sendRow = chain.find(r => r.hash === send);
  if (!contiguous || !sendRow || sendRow.index < 1) {
    const haveIndex = contiguous && chain.length > 0 ? chain[chain.length - 1].index : -1;
    return { ok: false, haveIndex };
  }
  let anchor = sendRow.index - 1;
  while (anchor > 0 && chain[anchor].type !== 'checkpoint') anchor--;
  if (sendRow.index - anchor > MAX_PACKET_HISTORY) return { ok: false, haveIndex: chain[chain.length - 1].index, tooLong: true };
  const { body, proof, closed } = chainProof(chain, sendRow.index);
  const custody = anchor > 0 && sendRow.type === 'nft-send' && sendRow.tokenId
    ? anchorCustody(chain, decodeBlock(chain[anchor].block), sendRow.tokenId) : undefined;
  return {
    ok: true,
    body: {
      ...body,
      send: b64(sendRow),
      history: chain.slice(anchor, sendRow.index).map(b64),
      ...(anchor > 0 ? { anchorParent: b64(chain[anchor - 1]) } : {}),
      ...(custody ? { custody } : {}),
      sendProof: proof,
      ...(closed ? { sendClosed: closed } : {}),
    },
  };
}

/** For a sender who holds none of its recipient's chain: the recipients' own signed receives of these sends. O(1) per send named. */
export function findClaims(store: EngineRowStore, network: string, sends: readonly string[]): string[] {
  return sends.slice(0, MAX_SENDS_NAMED).flatMap(hash => {
    const to = store.byHash(network, hash)?.recipient, claim = typeof to === 'string' ? store.claimOf(network, hash, to) : undefined;
    return claim ? [b64(claim)] : [];
  });
}

/**
 * G2 for NFTs: prove the token's nft-mint against the MINTER's chain, as
 * /head-proof does (the transfer packet proves only the send). Null = token
 * unknown or minter chain incomplete.
 */
export function buildTokenProof(store: EngineRowStore, network: string, tokenId: string) {
  const mintRow = store.mint(network, tokenId);
  const chain = mintRow ? store.chain(network, mintRow.accountId) : [];
  if (!mintRow || !isContiguous(chain)) return null;
  const { body, proof, closed } = chainProof(chain, mintRow.index);
  return { ...body, mint: b64(mintRow), mintProof: proof, ...(closed ? { mintClosed: closed } : {}) };
}

/**
 * What a node needs to hold `pub`'s chain from its latest permanent checkpoint
 * on (§4.6; ledger/engine/checkpoint-start.ts): that checkpoint, the block under
 * it, the state it commits and the blocks that state names. The suffix is a
 * delta sync from there. Null: no such checkpoint, or our copy has a gap.
 */
export function buildStartAnswer(store: EngineRowStore, network: string, pub: string, policy: CheckpointPolicy) {
  const rows = store.chain(network, pub);
  if (!isContiguous(rows)) return null;
  const chain = rows.map(r => decodeBlock(r.block));
  const at = permanentCheckpoints(chain, policy.periodMs).at(-1);
  const s = at && buildCheckpointStart(chain, at.index, policy);
  const text = (b: { index: number }) => b64(rows[b.index]);
  return s ? { genesis: text(s.genesis), checkpoint: text(s.checkpoint), parent: text(s.parent), state: s.state, refs: s.refs.map(text) } : null;
}

/** One block from before such a start, under the root its segment's closing checkpoint states. */
export function buildEarlierAnswer(store: EngineRowStore, network: string, hash: string, periodMs: number) {
  const row = store.byHash(network, hash);
  const rows = row ? store.chain(network, row.accountId) : [];
  const e = isContiguous(rows) && rows[row!.index].hash === hash ? buildEarlierBlock(rows.map(r => decodeBlock(r.block)), row!.index, periodMs) : null;
  return e ? { block: b64(row!), closedBy: b64(rows[e.closedBy.index]), proof: e.proof } : null;
}

export interface PendingSend { sender: string; blockHash: string; shard: number; type: string }

/**
 * Unclaimed sends in one answer. Every open app asks each minute, so what it cannot claim is sent again each minute: 230 bytes each, 46 KB a
 * relay at most (DERIVED). About what an app claims in that minute, one proof after the other (ASSUMED 0.3 s).
 */
export const MAX_PENDING_SENDS = 200;
/** Sends an asker may name (account-resolver.ts → SENDS_NAMED_MAX). */
export const MAX_SENDS_NAMED = 50;

/**
 * Offline-transfer discovery: which send / nft-send blocks address `pub` and wait to be claimed, and
 * the asker's archived head (claiming on a local head behind it forks the
 * claimant's own chain into self-signed equivocation evidence). `named`: claimed ones a recovered
 * device still needs the sender of, to have their credit shown (D16).
 */
export function findPendingSends(store: EngineRowStore, network: string, pub: string,
  o: { named?: readonly string[]; closed?: (hash: string) => boolean; rootOf?: (pub: string) => string; max?: number } = {}) {
  const rows = new Map(store.unclaimed(network, pub, o.max ?? MAX_PENDING_SENDS, o.closed, o.rootOf).map(r => [r.hash, r]));
  for (const hash of (o.named ?? []).slice(0, MAX_SENDS_NAMED)) {
    const r = store.byHash(network, hash);
    if (r && (r.type === 'send' || r.type === 'nft-send') && r.recipient === pub && !o.closed?.(hash)) rows.set(hash, r);
  }
  const sends: PendingSend[] = [...rows.values()].map(r => ({ sender: r.accountId, blockHash: r.hash, shard: r.shard, type: r.type as string }));
  return { headIndex: store.head(network, pub), sends };
}

/** How far our copy of the chain is whole from its first block, or −1: where to ask from. After the highest, a block missing below it is never asked for. */
export function wholeThrough(store: EngineRowStore, network: string, accountId: string): number {
  return store.whole(network, accountId);
}

/** An archived chain's tail past `haveIndex`, in order — what a delta request is served. */
export function deltaRows(store: EngineRowStore, accountId: string, network: string, haveIndex: number) {
  return store.chain(network, accountId).filter(r => r.index > haveIndex);
}
