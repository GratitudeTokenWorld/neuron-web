/**
 * What a chain's prefix leaves behind for a holder that starts at a checkpoint
 * (§4.6, prerequisites 2 and 7): everything the balance, `pending` and token
 * root in the statement do not say, committed there as one hash (`stateHash`).
 *
 * A pure function of the chain's prefix and the statement's pending list, never
 * of a node's own view, so every holder checks a checkpoint's hash as it checks
 * its balance. And it FOLDS: a holder that itself started at an earlier
 * checkpoint computes the next one's hash from this state plus its suffix.
 * Every selection below is a first, a latest or a test that, once true of an
 * entry, stays true, for that reason: anything else could give two holders two
 * hashes for one checkpoint.
 */
import { Reader, Writer, fail } from './block-codec.js';
import { bytesToHex, hashHex, hexToBytes, type Hex } from './hash.js';
import { settleBaselines } from '../content/provider-ledger.js';
import { checkpointFromHex } from './checkpoint.js';
import { anchorsAround, firstPermanentAfter, permanentCheckpoints, retentionMs, type PermanentCheckpoint, type RetentionClock } from './stale-source.js';
import type { Block } from './block.js';

export interface AnchorState {
  /**
   * Blocks the holder still needs in full, by index: receives listed as pending,
   * every NFT, `sub-revoke` and `recall` block, and the storage and username
   * blocks later ones have not replaced. A server cannot leave one out.
   */
  refs: Array<{ index: number; hash: Hex }>;
  /**
   * Receives already final, by index, with the send each claimed: what makes a
   * second receive of that send a repeat (S33). An entry goes once a repeat
   * would be dated out anyway (stale-source.ts), so this spans one retention.
   */
  claimed: Array<{ index: number; source: Hex }>;
  /** The permanent checkpoints before this one: what dates a payment, and what proves an earlier block. */
  permanents: PermanentCheckpoint[];
  /** Own sends pooled so far (D21), ascending: their receives never credit. */
  pooled: Hex[];
}

/** Where a holder's chain starts, when not at its genesis. */
export interface AnchorBase { index: number; state: AnchorState }

const VERSION = 1;
const DOMAIN = 'neuron-anchor-state-v1';

/**
 * The state of the prefix through `through`, given the receives the statement
 * lists as pending. `chain` ascending, genesis first; complete from `base.index`
 * on (from 0 without a base), before it at least `base.state`'s blocks.
 */
export function anchorStateOf(
  chain: readonly Block[], through: number, pending: readonly number[], clock: RetentionClock, base?: AnchorBase,
): AnchorState {
  const from = base?.index ?? 0;
  const prefix = chain.filter(b => b.index <= through);
  const listed = new Set(pending);
  const permanents = [
    ...base?.state.permanents ?? [],
    // The base is itself permanent; its unlisted predecessors must not date its successors.
    ...permanentCheckpoints(prefix.filter(b => b.index === 0 || b.index >= from), clock.periodMs),
  ];

  const refs = new Map<number, Hex>();
  const keep = (b: Block | undefined) => { if (b && b.index > 0) refs.set(b.index, b.hash); };
  let username: Block | undefined, commit: Block | undefined, settle: Block | undefined;
  let register: Block | undefined, device: Block | undefined, deregister: Block | undefined, firstRegister = true;
  const baselines = new Map<string, { total: number; by: Block }>();
  const claimed = new Map((base?.state.claimed ?? []).map(c => [c.index, c.source]));
  const held = new Set(base?.state.refs.map(r => r.index));
  const pooled = new Set(base?.state.pooled);
  for (const b of prefix) {
    if (listed.has(b.index) || b.type.startsWith('nft-') || b.type === 'sub-revoke' || b.type === 'recall') keep(b);
    if (b.type === 'receive' && b.sourceHash && !listed.has(b.index) && (b.index >= from || held.has(b.index))) claimed.set(b.index, b.sourceHash);
    else if (b.type === 'checkpoint' && b.index >= from) for (const h of checkpointFromHex(b.checkpoint).statement.pooled) pooled.add(h);
    else if (b.type === 'update' && b.updates?.username) username = b;
    else if (b.type === 'storage-commit') commit = b;
    else if (b.type === 'storage-deregister') { deregister = b; device = undefined; }
    else if (b.type === 'storage-register') {
      if (firstRegister) { keep(b); firstRegister = false; }   // dates the joining grace
      register = b;
      if (b.storage?.deviceId) device = b;                     // a later register without one inherits it
    } else if (b.type === 'storage-settle') {
      settle = b;
      for (const [reader, total] of settleBaselines(b)) if (total > (baselines.get(reader)?.total ?? 0)) baselines.set(reader, { total, by: b });
    }
  }
  for (const b of [username, commit, settle, register, device, deregister, ...[...baselines.values()].map(x => x.by)]) keep(b);

  // A claim may be forgotten once every repeat of it is dated out: one written from here on, and any
  // listed as pending below — a repeat right behind its original would else become the first (SCREENING §33).
  const repeats = new Map<Hex, number[]>();
  for (const b of prefix) if (b.type === 'receive' && b.sourceHash && listed.has(b.index)) {
    const at = repeats.get(b.sourceHash);
    if (at) at.push(b.index); else repeats.set(b.sourceHash, [b.index]);
  }
  const newest = permanents[permanents.length - 1]?.timestamp ?? 0;
  const forgettable = (index: number, source: Hex) => {
    const after = permanents[firstPermanentAfter(permanents, index)];
    if (!after) return false;
    const deadFrom = after.timestamp + retentionMs(clock);
    return newest >= deadFrom && (repeats.get(source) ?? []).every(j => j < index || (anchorsAround(permanents, j).before ?? 0) >= deadFrom);
  };
  const ascending = <T>(m: Map<number, T>) => [...m].sort((a, b) => a[0] - b[0]);
  return {
    refs: ascending(refs).map(([index, hash]) => ({ index, hash })),
    claimed: ascending(claimed).filter(([index, source]) => !forgettable(index, source)).map(([index, source]) => ({ index, source })),
    permanents, pooled: [...pooled].sort(),
  };
}

/** One encoding per state: every list strictly ascending, varints minimal (the Reader), nothing after the last. */
export function encodeAnchorState(s: AnchorState): Uint8Array {
  const w = new Writer();
  w.u8(VERSION);
  let last: number;
  const index = (i: number) => { if (!(i > last)) fail('anchor state must be strictly ascending'); last = i; w.uv(i, 'state.index'); };
  w.uv(s.refs.length, 'state.refs');
  last = 0;
  for (const r of s.refs) { index(r.index); w.hex(r.hash, 32, 'state.ref'); }
  w.uv(s.claimed.length, 'state.claimed');
  last = 0;
  for (const c of s.claimed) { index(c.index); w.hex(c.source, 32, 'state.source'); }
  w.uv(s.permanents.length, 'state.permanents');
  last = 0;
  for (const p of s.permanents) { index(p.index); w.uv(p.timestamp, 'state.timestamp'); w.hex(p.hash, 32, 'state.permanent'); }
  w.uv(s.pooled.length, 'state.pooled');
  let prev = '';
  for (const h of s.pooled) { if (!(h > prev)) fail('anchor state must be strictly ascending'); prev = h; w.hex(h, 32, 'state.pooled'); }
  return w.done();
}

export function decodeAnchorState(bytes: Uint8Array): AnchorState {
  const r = new Reader(bytes);
  const version = r.u8('state.version');
  if (version !== VERSION) fail(`unknown anchor state version ${version}`);
  const list = <T>(read: () => T): T[] => {
    const out: T[] = [];
    for (let n = r.uv('state.count'); n > 0; n--) out.push(read());   // a false count runs out of bytes
    return out;
  };
  const s: AnchorState = {
    refs: list(() => ({ index: r.uv('state.index'), hash: r.hex(32, 'state.ref') })),
    claimed: list(() => ({ index: r.uv('state.index'), source: r.hex(32, 'state.source') })),
    permanents: list(() => ({ index: r.uv('state.index'), timestamp: r.uv('state.timestamp'), hash: r.hex(32, 'state.permanent') })),
    pooled: list(() => r.hex(32, 'state.pooled')),
  };
  if (r.pos !== bytes.length) fail(`anchor state: ${bytes.length - r.pos} trailing byte(s)`);
  if (bytesToHex(encodeAnchorState(s)) !== bytesToHex(bytes)) fail('anchor state is not in its one encoding');
  return s;
}

/** What a checkpoint commits: SHA-256 of the domain and the encoded state. */
export function anchorStateHash(encoded: Uint8Array): Hex {
  const w = new Writer();
  w.str(DOMAIN, 'domain');
  w.bytes(encoded);
  return hashHex(w.done());
}

export const anchorStateFromHex = (hex: string): AnchorState => decodeAnchorState(hexToBytes(hex));
