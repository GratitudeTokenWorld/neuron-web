/** TEST FIXTURE — signed chains written by hand (an attacker's client included): no author-side check runs. */
import { MINT } from './engine/types.js';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createBlock, createOpenBlock, type Block, type BlockContent } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { attestAt, TEST_ATTESTERS } from '../engine/core/test-identity.js';
import { balanceAfter, checkpointToHex, cosign, type CheckpointStatement } from '../engine/core/checkpoint.js';
import { cosignSubCut, subCutToHex } from '../engine/core/sub-cut.js';
import { createSubOpenBlock } from '../engine/core/sub-accounts.js';
import { nftTokenId } from '../engine/core/nft.js';
import { anchorStateHash, anchorStateOf, encodeAnchorState } from '../engine/core/anchor-state.js';
import type { EngineLedger } from './engine-ledger.js';

export interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }
export const T0 = Date.now() - 30 * 24 * 3600_000;

export function open(ts = T0): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub);
  return { keys, acc, blocks: [createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, ts), timestamp: ts, balance: MINT }, keys.priv, acc)] };
}
export function sub(main: Chain, label = 'home', ts = T0 + 1000): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  return { keys, acc, blocks: [createSubOpenBlock({ network: 'testnet', child: keys, parent: main.keys, label, timestamp: ts }, acc)] };
}
export const head = (c: Chain) => c.blocks[c.blocks.length - 1]!;
export const pub = (c: Chain) => c.keys.pub;
export const all = (...chains: Chain[]) => chains.flatMap(c => c.blocks);

export function append(c: Chain, fields: Partial<BlockContent> & { type: Block['type'] }, dt = 1000): Block {
  const h = head(c);
  const b = createBlock({
    accountId: pub(c), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: h.timestamp + dt, balance: h.balance, ...fields,
  }, c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}
/** The same chain again, to extend differently (a fork, or "before" and "after"). */
export function copy(c: Chain): Chain {
  const acc = new AccountAccumulator();
  for (const b of c.blocks) acc.append(b);
  return { keys: c.keys, acc, blocks: [...c.blocks] };
}

export const send = (c: Chain, to: Chain, amount: bigint) =>
  append(c, { type: 'send', recipient: pub(to), amount, balance: head(c).balance - amount });
export const receive = (c: Chain, src: Block) =>
  append(c, { type: 'receive', sourceHash: src.hash, amount: src.amount!, balance: head(c).balance + src.amount! });
export const forgedReceive = (c: Chain, amount: bigint, sourceHash = 'ab'.repeat(32)) =>
  append(c, { type: 'receive', sourceHash, amount, balance: head(c).balance + amount });

export const mint = (c: Chain, contentRef = 'cid') =>
  append(c, { type: 'nft-mint', tokenId: nftTokenId(pub(c), head(c).index + 1, contentRef), contentRef });
export const nftSend = (c: Chain, to: Chain, tokenId: string) => append(c, { type: 'nft-send', tokenId, recipient: pub(to) });
export const nftReceive = (c: Chain, tokenId: string, sourceHash: string) => append(c, { type: 'nft-receive', tokenId, sourceHash });
export const burn = (c: Chain, tokenId: string) => append(c, { type: 'nft-burn', tokenId });

/** A checkpoint over `c`'s head as `v` would cosign it; `lie` edits the statement BEFORE all k sign it (colluding cosigners). */
export function checkpoint(
  c: Chain, v: EngineLedger, opts: { lie?: (s: CheckpointStatement) => CheckpointStatement; signers?: readonly KeyPair[]; dt?: number } = {},
): Block {
  const honest = v.checkpointStatement(pub(c), head(c).index);
  if (!honest || honest.throughHash !== head(c).hash) throw new Error('the validator does not hold this chain');
  const statement = opts.lie ? opts.lie(honest) : honest;
  // Colluding cosigners sign a consistent record: the state hash follows the list they lied about.
  if (statement.stateHash === honest.stateHash) statement.stateHash = stateHashOf(c, statement.pendingReceives, v);
  const at = head(c).timestamp + (opts.dt ?? 1000);
  const cosigs = (opts.signers ?? TEST_ATTESTERS).map(a => cosign(statement, a, at));
  return append(c, { type: 'checkpoint', balance: balanceAfter(statement), checkpoint: checkpointToHex({ statement, cosigs }) }, opts.dt);
}

/** The hash a checkpoint over `c`'s head commits when it lists `pending`. */
export const stateHashOf = (c: Chain, pending: readonly number[], v: EngineLedger): string =>
  anchorStateHash(encodeAnchorState(anchorStateOf(c.blocks, head(c).index, pending, v.checkpointPolicy)));

/** A `sub-revoke` of `child` at `cut` carrying `signers`' record of it (D25). */
export function revoke(main: Chain, child: Chain, cut: Block, signers: readonly KeyPair[] = TEST_ATTESTERS): Block {
  const statement = { network: 'testnet', main: pub(main), sub: pub(child), cutIndex: cut.index, cutHash: cut.hash };
  const at = head(main).timestamp + 1000;
  return append(main, {
    type: 'sub-revoke', recipient: pub(child), sourceHash: cut.hash, cutIndex: cut.index, amount: cut.balance,
    balance: head(main).balance + cut.balance, outcome: subCutToHex({ statement, cosigs: signers.map(a => cosignSubCut(statement, a, at)) }),
  });
}

export function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  let s = seed || 1;
  for (let i = out.length - 1; i > 0; i--) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; const j = Math.abs(s) % (i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}
export function permutations<T>(xs: readonly T[]): T[][] {
  return xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(p => [x, ...p]));
}
