import { describe, it, expect } from 'vitest';
import { WORLD_POLICY, YEAR, at, buildWorld, checkpointAt, random, recallAt, worldLedger, type World } from './test-world.js';
import { all, copy, head, open, permutations, pub, revoke, sub, T0, type Chain } from './test-chains.js';
import { buildEarlierBlock, type CheckpointStart } from './engine/checkpoint-start.js';
import type { EngineLedger } from './engine-ledger.js';
import { AccountAccumulator, MerkleTree } from '../engine/core/accumulator.js';
import { anchorStateFromHex, anchorStateOf, encodeAnchorState, type AnchorState } from '../engine/core/anchor-state.js';
import { checkpointFromHex, checkpointToHex, cosign } from '../engine/core/checkpoint.js';
import { permanentCheckpoints } from '../engine/core/stale-source.js';
import { TEST_ATTESTERS } from '../engine/core/test-identity.js';
import { generateKeyPair } from '../engine/core/keys.js';
import { bytesToHex } from '../engine/core/hash.js';
import type { Block } from '../engine/core/block.js';

/**
 * §4.6 prerequisites 2 and 7: a holder started at a checkpoint reaches what a
 * full replay reaches, whatever arrives when; and nothing but the chain's own
 * k-cosigned checkpoint starts one.
 */

const permanents = (c: Chain) => permanentCheckpoints(c.blocks, WORLD_POLICY.periodMs);

/** Everything a holder derives from the chains, as plain data. */
function view(l: EngineLedger, w: Pick<World, 'chains' | 'names' | 'sends'>) {
  const offered = (s: Block) => {
    // Claimed so long ago that the claim itself may be forgotten: dead either way, but one holder may still list it.
    const h = l.getAccountHead(s.recipient!);
    return !(h && l.receiveDatedOut(s.recipient!, h.index + 1, s) === 'stale');
  };
  return {
    accounts: Object.fromEntries(w.chains.map((c, i) => {
      const p = pub(c), prov = l.providerLedger.providers.get(p);
      return [w.names[i], {
        // The statement a cosigner would sign over the head: balance, pending receives, tokens, kept links and state hash in one.
        statement: l.checkpointStatement(p), balance: l.getAccountBalance(p, head(c).timestamp), pending: l.getPendingCredit(p),
        storage: l.storageStatus(p, head(c).timestamp + YEAR),
        nfts: l.getNftsOwnedBy(p).sort((a, b) => (a.tokenId < b.tokenId ? -1 : 1)), pendingNfts: l.getPendingNftsForAccount(p).map(x => x.receiveHash).sort(),
        incoming: l.getUnclaimedNftsForAccount(p).map(x => x.nftSendHash).sort(),
        cut: l.cutOffOf(p), main: l.rootOf(p), frozen: l.isEquivocated(p),
        provider: prov && { ...prov }, baselines: [...l.providerLedger.settledFor(p)].sort(),
      }];
    })),
    sends: w.sends.filter(offered).map(s => ({
      open: l.unclaimedSends.has(s.hash), claimed: l.isSendClaimed(s.hash), resolution: l.sendResolution(s.hash), settled: l.transferSettled(s.hash),
    })),
  };
}

type Item = { chain: number; run: (l: EngineLedger) => void };
const block = (chain: number, b: Block): Item => ({ chain, run: l => { const r = l.addBlock(b); if (!r.success) throw new Error(`${b.type}#${b.index}: ${r.error}`); } });

/** Each chain in its own order, the chains interleaved at random; `starts` names where a chain is started late, its earlier sends shown some time after. */
function run(w: World, seed: number, starts: ReadonlyMap<number, CheckpointStart> = new Map()): EngineLedger {
  const rnd = random(seed), l = worldLedger();
  const queues: Item[][] = w.chains.map((c, i) => {
    const s = starts.get(i);
    if (!s) return c.blocks.map(b => block(i, b));
    const from = s.checkpoint.index;
    const shown = c.blocks.slice(0, from).filter(b => b.type === 'send' || c.blocks[0]!.type === 'sub-open')
      .map((b): Item => ({ chain: i, run: x => { const r = x.showEarlierBlock(buildEarlierBlock(c.blocks, b.index, WORLD_POLICY.periodMs)!); if (!r.success) throw new Error(`shown #${b.index}: ${r.error}`); } }));
    const suffix = c.blocks.slice(from + 1).map(b => block(i, b));
    // A recall or a pooled list may name an earlier send: evidence first there, anywhere else at random.
    const mixed = suffix.some(({}, k) => ['recall', 'checkpoint'].includes(c.blocks[from + 1 + k]!.type)) ? [...shown, ...suffix] : merge([shown, suffix], rnd);
    return [{ chain: i, run: x => { const r = x.startFromCheckpoint(s); if (!r.success) throw new Error(`start ${w.names[i]}: ${r.error}`); } }, ...mixed];
  });
  for (const item of merge(queues, rnd)) item.run(l);
  return l;
}
function merge<T>(queues: readonly T[][], rnd: (n: number) => number): T[] {
  const q = queues.map(x => [...x]), out: T[] = [];
  for (let left = q.filter(x => x.length); left.length; left = q.filter(x => x.length)) out.push(left[rnd(left.length)]!.shift()!);
  return out;
}

describe('a chain started at a checkpoint = the same chain replayed in full', () => {
  const SEEDS = Array.from({ length: 10 }, (_, i) => i + 1);
  const seen: Record<string, number> = {};
  let started = 0, dropped = 0;

  it.each(SEEDS)('world %i: every arrival order, any set of chains started at any permanent checkpoint', seed => {
    const w = buildWorld(seed);
    for (const [k, n] of Object.entries(w.count)) seen[k] = (seen[k] ?? 0) + n;
    const truth = view(w.v, w);
    expect(view(run(w, seed + 1000), w)).toEqual(truth);
    const rnd = random(seed + 77);
    for (let trial = 0; trial < 4; trial++) {
      const starts = new Map<number, CheckpointStart>();
      w.chains.forEach((c, i) => {
        const p = permanents(c);
        if (!p.length || (trial > 0 && rnd(3) === 0)) return;
        // Trial 0: every chain from its latest. Then any of them, some built by a holder that itself started late.
        const at = trial === 0 ? p[p.length - 1]! : p[rnd(p.length)]!;
        starts.set(i, w.v.checkpointStart(pub(c), at.index)!);
        started++;
        dropped += c.blocks.slice(0, at.index).filter(b => b.type === 'receive').length - anchorStateFromHex(starts.get(i)!.state).claimed.length;
      });
      const l = run(w, seed * 31 + trial, starts);
      expect(view(l, w)).toEqual(truth);
      // It serves the next holder the same start a full one does.
      for (const [i, s] of starts) {
        const last = permanents(w.chains[i]!).at(-1)!.index;
        expect(l.checkpointStart(pub(w.chains[i]!), last)).toEqual(w.v.checkpointStart(pub(w.chains[i]!), last));
        expect(s.checkpoint.index).toBeLessThanOrEqual(last);
      }
    }
  }, 120_000);

  it('the worlds hold what they must', () => {
    console.log(`  MEASURED ${SEEDS.length} worlds: ${JSON.stringify(seen)}; ${started} started chains, ${dropped} earlier receives outside their claimed lists`);
    for (const k of ['forged', 'repeat', 'stolen', 'recall', 'pooled', 'sub-revoke', 'nft-send', 'nft-receive', 'nft-forged', 'nft-stolen', 'nft-collected', 'settle', 'deregister', 'commit', 'checkpoint']) expect(seen[k], k).toBeGreaterThan(0);
    expect(started).toBeGreaterThan(50);
    expect(dropped).toBeGreaterThan(0);
  });
});

/** alice's chain: a send, a payment claimed, a payment nobody showed, a checkpoint, a suffix. */
function small() {
  const alice = open(T0 - 4 * YEAR), bob = open(T0 - 4 * YEAR), carol = open(T0 - 4 * YEAR);
  const day = (n: number) => T0 - 4 * YEAR + n * 24 * 3600_000;
  const paid = at(bob, day(1), { type: 'send', recipient: pub(alice), amount: 500n }, -500n);
  const own = at(alice, day(1), { type: 'send', recipient: pub(carol), amount: 40n }, -40n);
  const got = at(alice, day(2), { type: 'receive', sourceHash: paid.hash, amount: 500n }, 500n);
  const unshown = at(alice, day(3), { type: 'receive', sourceHash: 'cd'.repeat(32), amount: 9n }, 9n);
  const v = worldLedger();
  for (const b of all(bob, carol, alice)) v.addBlock(b);
  const cp = checkpointAt(alice, v, day(4));
  expect(v.addBlock(cp).success).toBe(true);
  const start = v.checkpointStart(pub(alice))!;
  return { alice, bob, carol, day, paid, own, got, unshown, v, cp, start };
}
const started = (s: CheckpointStart, ...others: Chain[]): EngineLedger => {
  const l = worldLedger();
  for (const b of all(...others)) expect(l.addBlock(b).success).toBe(true);
  expect(l.startFromCheckpoint(s)).toEqual({ success: true });
  return l;
};
const refusal = (s: CheckpointStart) => {
  const l = worldLedger();
  const r = l.startFromCheckpoint(s);
  expect(r.success).toBe(false);
  expect([l.heldAccountIds(), l.allBlocks.size, l.claimedSourcesHeld()]).toEqual([[], 0, 0]);   // a refusal leaves nothing behind
  return r.error;
};
/** The same start under a checkpoint `edit` changed and k (or `signers`) signed again: what colluding or missing cosigners give. */
function resigned(s: CheckpointStart, c: Chain, edit: Parameters<typeof checkpointAt>[3] | undefined, signers = TEST_ATTESTERS): CheckpointStart {
  const st = { ...checkpointFromHex(s.checkpoint.checkpoint).statement, ...edit };
  const cut: Chain = copy({ ...c, blocks: c.blocks.slice(0, s.checkpoint.index) });
  const ts = s.checkpoint.timestamp;
  return { ...s, checkpoint: at(cut, ts, { type: 'checkpoint', checkpoint: checkpointToHex({ statement: st, cosigs: signers.map(a => cosign(st, a, ts)) }) }, st.ubi) };
}

describe('what starts a chain, and what does not', () => {
  it('a send claimed before the start is not credited again, shown or proven, first or repeated', () => {
    const w = small();
    for (const order of [0, 1]) {
      const l = order ? started(w.start) : started(w.start, w.bob);
      const again = copy(w.alice);
      const repeat = at(again, w.day(5), { type: 'receive', sourceHash: w.paid.hash, amount: 500n }, 500n);
      expect(l.addBlock(repeat).success).toBe(true);     // joins, as on a full holder
      if (order) for (const b of w.bob.blocks) l.addBlock(b);
      const packet = w.v.buildCounterpartyPacket(pub(w.bob), w.paid.hash)!;
      l.registerVerifiedSend(packet, pub(w.alice));      // eve's trick: a genuine proof of the genuine old send
      expect(l.isCreditPending(repeat.hash)).toBe(true);
      expect(l.getPendingCredit(pub(w.alice))).toBe(509);
      const full = worldLedger();
      for (const b of all(w.bob, w.carol, again)) full.addBlock(b);
      expect(l.checkpointStatement(pub(w.alice))).toEqual(full.checkpointStatement(pub(w.alice)));
      expect(l.getUnclaimedForAccount(pub(w.alice))).toEqual([]);
    }
  });

  it('a repeat right behind its original stays dead after the claim itself is forgotten', () => {
    const alice = open(T0 - 9 * YEAR), bob = open(T0 - 9 * YEAR), v = worldLedger();
    const t = (y: number) => T0 - 9 * YEAR + y * YEAR;
    const add = (b: Block) => { expect(v.addBlock(b).success).toBe(true); return b; };
    add(head(alice)); add(head(bob));
    const paid = add(at(bob, t(0.1), { type: 'send', recipient: pub(alice), amount: 500n }, -500n));
    add(at(alice, t(0.2), { type: 'receive', sourceHash: paid.hash, amount: 500n }, 500n));
    const twice = add(at(alice, t(0.3), { type: 'receive', sourceHash: paid.hash, amount: 500n }, 500n));
    for (const y of [0.5, 1.5, 4.5, 5.5]) add(checkpointAt(alice, v, t(y)));
    const start = v.checkpointStart(pub(alice))!;
    expect(anchorStateFromHex(start.state).claimed).toEqual([{ index: 1, source: paid.hash }]);
    const l = started(start, bob);
    expect(l.isCreditPending(twice.hash)).toBe(true);
    expect(l.getPendingCredit(pub(alice))).toBe(500);
    // Without the repeat the claim goes once a retention has passed: the list does not grow with the chain.
    const clean = open(T0 - 9 * YEAR), u = worldLedger();
    u.addBlock(head(bob)); u.addBlock(head(clean)); for (const b of bob.blocks) u.addBlock(b);
    u.addBlock(at(clean, t(0.2), { type: 'receive', sourceHash: paid.hash, amount: 500n }, 500n));
    for (const y of [0.5, 1.5, 4.5, 5.5]) u.addBlock(checkpointAt(clean, u, t(y)));
    expect(anchorStateFromHex(u.checkpointStart(pub(clean))!.state).claimed).toEqual([]);
  });

  it('forged: fewer than k cosigners, a tampered record, state, block or genesis', () => {
    const { alice, bob, start: s } = small();
    const stranger = generateKeyPair();
    expect(refusal(resigned(s, alice, {}, [TEST_ATTESTERS[0]!, stranger]))).toMatch(/cosigned by 1\/2/);
    expect(refusal(resigned(s, alice, {}, [stranger, generateKeyPair()]))).toMatch(/cosigned by 0\/2/);
    expect(refusal({ ...s, genesis: bob.blocks[0]! })).toMatch(/genesis/);
    expect(refusal({ ...s, parent: alice.blocks[1]! })).toMatch(/does not describe its parent/);
    expect(refusal({ ...s, parent: { ...s.parent, balance: s.parent.balance + 1n } })).toMatch(/hash/);
    expect(refusal({ ...s, refs: [] })).toMatch(/other blocks/);
    expect(refusal({ ...s, refs: s.refs.map(() => alice.blocks[1]!) })).toMatch(/not the one the state names/);
    expect(refusal({ ...s, refs: s.refs.map(b => ({ ...b, amount: 1n })) })).toMatch(/not the one the state names/);
    // The server leaves out a claim, so that the send looks unclaimed; or a cut, a pooled send, a kept block.
    const st = anchorStateFromHex(s.state);
    const forged = (over: Partial<AnchorState>) => ({ ...s, state: bytesToHex(encodeAnchorState({ ...st, ...over })) });
    expect(st.claimed).toEqual([{ index: 2, source: alice.blocks[2]!.sourceHash }]);
    for (const over of [{ claimed: [] }, { refs: [] }, { pooled: ['ef'.repeat(32)] }]) expect(refusal(forged(over))).toMatch(/not the one the checkpoint commits/);
    for (const bad of [null, {}, { ...s, state: 'zz' }, { ...s, checkpoint: undefined }, { ...s, refs: null }]) expect(refusal(bad as unknown as CheckpointStart)).toMatch(/malformed|not the one/);
  });

  it('only a permanent checkpoint starts a chain, and never over one already held', () => {
    const { alice, v, day, start } = small();
    at(alice, day(5), { type: 'send', recipient: pub(alice), amount: 1n }, -1n);
    v.addBlock(head(alice));
    v.addBlock(checkpointAt(alice, v, day(6)));   // same period
    expect(v.checkpointStart(pub(alice), head(alice).index)).toBeNull();
    const st = v.checkpointStart(pub(alice))!;
    expect(st.checkpoint.index).toBe(start.checkpoint.index);
    // Built by hand all the same, over a genuinely cosigned record: its root is not a segment's first…
    const late = { ...start, checkpoint: head(alice), parent: alice.blocks[alice.blocks.length - 2]! };
    const after = anchorStateOf(alice.blocks, late.parent.index, [3], WORLD_POLICY);
    late.state = bytesToHex(encodeAnchorState(after));
    late.refs = after.refs.map(r => alice.blocks[r.index]!);
    expect(refusal(late)).toMatch(/permanent checkpoint only/);
    // …nor may its author, whom full holders then refuse, sign one that says it is.
    const own: Chain = { ...alice, acc: new AccountAccumulator(), blocks: alice.blocks.slice(0, -1) };
    at(own, day(6), { type: 'checkpoint', checkpoint: head(alice).checkpoint! });
    expect(refusal({ ...late, checkpoint: head(own) })).toMatch(/permanent checkpoint only/);
    // A permanent one whose author never restarted the accumulator: no later root of it could be checked.
    const flat: Chain = { ...alice, acc: new AccountAccumulator(), blocks: alice.blocks.slice(0, start.checkpoint.index) };
    for (const b of flat.blocks) flat.acc.add(b.hash);
    flat.acc.rootWith = b => { const t = new MerkleTree(); for (const x of flat.blocks) t.add(x.hash); t.add(b.hash); return t.rootHex(); };
    at(flat, start.checkpoint.timestamp, { type: 'checkpoint', checkpoint: start.checkpoint.checkpoint! });
    expect(refusal({ ...start, checkpoint: head(flat) })).toMatch(/does not start its own segment/);
    expect(v.startFromCheckpoint(start)).toEqual({ success: false, error: 'chain already held' });
    expect(v.getAccountHead(pub(alice))!.index).toBe(head(alice).index);
  });

  it('a stale start is only a shorter chain: it extends to the same state, and no newer one replaces it', () => {
    const { alice, bob, carol, v, day, start } = small();
    v.addBlock(at(alice, day(400), { type: 'send', recipient: pub(bob), amount: 1n }, -1n));
    v.addBlock(checkpointAt(alice, v, day(401)));
    v.addBlock(at(alice, day(402), { type: 'send', recipient: pub(bob), amount: 2n }, -2n));
    const l = started(start, bob, carol);
    expect(l.startFromCheckpoint(v.checkpointStart(pub(alice))!).success).toBe(false);
    for (const b of alice.blocks.slice(start.checkpoint.index + 1)) expect(l.addBlock(b)).toEqual({ success: true });
    expect(l.checkpointStatement(pub(alice))).toEqual(v.checkpointStatement(pub(alice)));
  });

  it('a suffix that does not follow its checkpoint is refused; a fork above it freezes, one below it needs its evidence', () => {
    const { alice, bob, day, start, cp } = small();
    const l = started(start, bob);
    const fork: Chain = copy({ ...alice, blocks: alice.blocks.slice(0, cp.index) });
    at(fork, cp.timestamp, { type: 'send', recipient: pub(bob), amount: 3n }, -3n);
    const behind = at(fork, day(6), { type: 'send', recipient: pub(bob), amount: 3n }, -3n);
    expect(l.addBlock(behind).error).toBe('previousHash mismatch');
    const good = copy(alice), other = copy(alice);
    const b1 = at(good, day(5), { type: 'send', recipient: pub(bob), amount: 1n }, -1n);
    const b2 = at(other, day(5), { type: 'send', recipient: pub(bob), amount: 2n }, -2n);
    // A root computed as if the accumulator had not restarted.
    expect(l.addBlock({ ...b1, accumulatorRoot: b2.accumulatorRoot }).success).toBe(false);
    const { l: below } = { l: started(start, bob) };
    expect(l.addBlock(b1).success).toBe(true);
    expect(l.addBlock(b2).success).toBe(false);
    expect(l.isEquivocated(pub(alice))).toBe(true);
    // A sibling of a block this holder never saw proves nothing to it alone; the pair does.
    const early: Chain = copy({ ...alice, blocks: alice.blocks.slice(0, 1) });
    const sibling = at(early, day(1), { type: 'send', recipient: pub(bob), amount: 7n }, -7n);
    expect(below.addBlock(sibling)).toEqual({ success: false, error: 'stale/conflicting' });
    expect(below.isEquivocated(pub(alice))).toBe(false);
    expect(below.applyEvidenceFromBlocks(sibling, alice.blocks[1]!)).toBe(true);
    expect(below.isEquivocated(pub(alice))).toBe(true);
  });

  it('a send from before the start backs a claim once shown under its segment\'s root — and only that send', () => {
    const { alice, bob, carol, own, start, day } = small();
    const claim = at(carol, day(5), { type: 'receive', sourceHash: own.hash, amount: 40n }, 40n);
    const l = started(start, bob, carol);
    expect(l.isCreditPending(claim.hash)).toBe(true);
    const e = buildEarlierBlock(alice.blocks, own.index, WORLD_POLICY.periodMs)!;
    const fork: Chain = copy({ ...alice, blocks: alice.blocks.slice(0, 1) });
    const forged = at(fork, day(1), { type: 'send', recipient: pub(carol), amount: 40_000n }, -40_000n);
    expect(l.showEarlierBlock({ ...e, block: forged }).error).toMatch(/not committed/);
    expect(l.showEarlierBlock({ ...e, closedBy: { ...e.closedBy, hash: 'aa'.repeat(32) } }).error).toMatch(/does not have/);
    expect(l.showEarlierBlock({ ...e, closedBy: { ...e.closedBy, checkpoint: '00' } }).error).toMatch(/does not have/);
    expect(l.showEarlierBlock({ ...e, block: { ...own, amount: 41n } }).error).toMatch(/hash/);
    expect(l.showEarlierBlock(null as never).success).toBe(false);
    expect(l.isCreditPending(claim.hash)).toBe(true);
    expect(l.showEarlierBlock(e)).toEqual({ success: true });
    expect(l.showEarlierBlock(e)).toEqual({ success: true });
    expect(l.isCreditPending(claim.hash)).toBe(false);
    expect(l.getAccountChain(pub(alice)).map(b => b.index)).toEqual([0, own.index, ...start.refs.map(b => b.index), start.checkpoint.index]);
  });

  it('an earlier block is taken only under a checkpoint the state lists: the account\'s own word is not one', () => {
    const { alice, bob, start, own, day } = small();
    const eve: Chain = copy({ ...alice, blocks: alice.blocks.slice(0, 1) });
    const forged = at(eve, day(1), { type: 'send', recipient: pub(bob), amount: 40_000n }, -40_000n);
    const st = checkpointFromHex(start.checkpoint.checkpoint).statement;
    const lie = { ...st, throughIndex: 1, throughHash: forged.hash, throughRoot: forged.accumulatorRoot };
    const signed = at(eve, day(2), { type: 'checkpoint', checkpoint: checkpointToHex({ statement: lie, cosigs: [cosign(lie, alice.keys, day(2))] }) });
    const e = buildEarlierBlock(eve.blocks, 1, WORLD_POLICY.periodMs)!;
    expect(e.closedBy.hash).toBe(signed.hash);
    expect(started(start, bob).showEarlierBlock(e).error).toMatch(/does not have/);
    expect(buildEarlierBlock(alice.blocks, own.index, WORLD_POLICY.periodMs)).not.toBeNull();
  });

  it('every holder refuses a checkpoint whose state is not its chain\'s, even with k signatures', () => {
    const { alice, bob, day, v, start } = small();
    const st = v.checkpointStatement(pub(alice))!;
    const next = copy(alice);
    const lie = checkpointAt(next, v, day(400), { stateHash: 'ab'.repeat(32) });
    for (const l of [v, started(start, bob)]) expect(l.addBlock(lie).error).toBe('checkpoint state is not what its chain leaves behind');
    expect(st.stateHash).not.toBe('ab'.repeat(32));
  });

  it('a provider\'s record is rebuilt whole: joining date, device id a later declaration left out, baselines', () => {
    const p = open(T0 - 4 * YEAR), v = worldLedger();
    const t = (n: number) => T0 - 4 * YEAR + n * 24 * 3600_000;
    at(p, t(1), { type: 'storage-register', storage: { capacityGB: 5, deviceId: 'old' } });
    at(p, t(2), { type: 'storage-deregister', storage: { capacityGB: 5 } });
    at(p, t(3), { type: 'storage-register', storage: { capacityGB: 6, deviceId: 'nas' } });
    at(p, t(4), { type: 'storage-register', storage: { capacityGB: 7 } });
    at(p, t(5), { type: 'storage-register', storage: { capacityGB: 8 } });
    for (const b of p.blocks) expect(v.addBlock(b).success).toBe(true);
    v.addBlock(checkpointAt(p, v, t(6)));
    const start = v.checkpointStart(pub(p))!;
    expect(start.refs.map(b => b.index)).toEqual([1, 2, 3, 5]);
    const got = started(start).providerLedger.providers.get(pub(p));
    expect(got).toMatchObject({ deviceId: 'nas', capacityGB: 8, registeredAt: t(1) });
    expect(got).toEqual(v.providerLedger.providers.get(pub(p)));
  });

  it('survives a reload: the start again, then the stored suffix; an old row alone is no proof of a send', () => {
    const { alice, bob, carol, day, own, start } = small();
    const claim = at(carol, day(5), { type: 'receive', sourceHash: own.hash, amount: 40n }, 40n);
    const next = at(alice, day(6), { type: 'send', recipient: pub(bob), amount: 5n }, -5n);
    const l = started(start);
    expect(l.replayPersisted([...carol.blocks, ...bob.blocks, own, next])).toMatchObject({ restored: 0, failed: 1 });
    expect(l.getAccountHead(pub(alice))!.hash).toBe(next.hash);
    expect(l.isCreditPending(claim.hash)).toBe(true);
  });

  it('a recall of a send from before the start says what it needs, then joins; an invented one never does', () => {
    const { alice, own, start, bob, day } = small();
    const l = started(start, bob);
    const c = copy(alice);
    const r = recallAt(c, own, day(500));
    expect(l.addBlock(r)).toMatchObject({ success: false, needs: [own.hash] });
    expect(l.showEarlierBlock(buildEarlierBlock(alice.blocks, own.index, WORLD_POLICY.periodMs)!).success).toBe(true);
    expect(l.addBlock(r)).toEqual({ success: true });
    expect(l.sendResolution(own.hash)).toBe('recall');
    const full = worldLedger();
    for (const b of all(bob, c)) full.addBlock(b);
    expect(l.checkpointStatement(pub(alice))).toEqual(full.checkpointStatement(pub(alice)));
  });

  it('a started holder serves proofs of what it holds, none of what it does not, and forgets all of it on purge', () => {
    const { alice, bob, carol, day, own, start, got, paid } = small();
    const l = started(start, bob);
    const s = at(alice, day(5), { type: 'send', recipient: pub(carol), amount: 11n }, -11n);
    expect(l.addBlock(s).success).toBe(true);
    const p = l.buildCounterpartyPacket(pub(alice), s.hash)!;
    const c = worldLedger();
    c.addBlock(carol.blocks[0]!);
    expect(c.registerVerifiedSend(p, pub(carol))).toEqual({ ok: true });
    expect(l.buildCounterpartyPacket(pub(alice), own.hash)).toBeNull();
    // Shown, it backs a claim here; the rest of its segment is still not here to prove it to others.
    expect(l.showEarlierBlock(buildEarlierBlock(alice.blocks, own.index, WORLD_POLICY.periodMs)!).success).toBe(true);
    expect(l.buildCounterpartyPacket(pub(alice), own.hash)).toBeNull();
    expect(l.isSendClaimed(paid.hash)).toBe(true);
    expect(got.hash in Object.fromEntries(l.allBlocks)).toBe(false);
    l.purgeAccount(pub(alice));
    expect([l.isSendClaimed(paid.hash), l.claimedSourcesHeld()]).toEqual([false, 0]);
  });

  it('a device\'s chain started past its cut backs nothing after it, and its sweep is shown by the cut block', () => {
    for (const order of permutations([0, 1])) {
      const main = open(T0 - 3 * YEAR), d = sub(main, 'phone', T0 - 3 * YEAR + 1000), bob = open(T0 - 3 * YEAR), v = worldLedger();
      const t = (n: number) => T0 - 3 * YEAR + n * 24 * 3600_000;
      const fund = at(main, t(1), { type: 'send', recipient: pub(d), amount: 900n }, -900n);
      at(d, t(2), { type: 'receive', sourceHash: fund.hash, amount: 900n }, 900n);
      for (const b of all(main, d, bob)) v.addBlock(b);
      const cut = head(d);
      v.addBlock(checkpointAt(d, v, t(3)));
      const start = v.checkpointStart(pub(d))!;
      const stolen = at(d, t(4), { type: 'send', recipient: pub(bob), amount: 900n }, -900n);
      const claim = at(bob, t(5), { type: 'receive', sourceHash: stolen.hash, amount: 900n }, 900n);
      const sweep = revoke(main, d, cut);
      const l = worldLedger();
      const parts = [
        () => { for (const b of all(main, bob)) expect(l.addBlock(b).success).toBe(true); },
        () => { expect(l.startFromCheckpoint(start).success).toBe(true); expect(l.addBlock(stolen).success).toBe(true); },
      ];
      for (const i of order) parts[i]!();
      // The cut is the start's own parent here, so it is held; an older one would be shown.
      expect([l.isCreditPending(claim.hash), l.isCreditPending(sweep.hash)]).toEqual([true, false]);
      expect(l.cutOffOf(pub(d))).toEqual({ index: cut.index, hash: cut.hash });
    }
  });
});
