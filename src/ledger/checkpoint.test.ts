import { describe, it, expect } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { buildPacketFromChain, verifyPacket } from '../engine/core/counterparty-proof.js';
import { attestAt, testIdentityPolicy, TEST_ATTESTERS } from '../engine/core/test-identity.js';
import {
  cosign, checkpointToHex, checkpointFromHex, encodeCheckpoint, type CheckpointStatement,
} from '../engine/core/checkpoint.js';
import { bytesToHex } from '../engine/core/hash.js';
import { storageChargeAt, storageChargePeriodMs } from '../engine/content/storage-charge.js';
import { FREE_TIER_BYTES } from '../engine/content/storage-settlement.js';
import { stateHashOf } from './test-chains.js';
import type { EngineLedger } from './engine-ledger.js';
import { testLedger } from './test-ledger.js';

/**
 * Chain retention step 2, attacked: the k-cosigned per-account checkpoint
 * (ARCHITECTURE §4.6). It closes D19/S34 for light claims, bounds S37, and is
 * consensus-visible — every rule here must give the same answer on every node
 * and in every replay order.
 */

interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }
const T0 = Date.now() - 10 * 24 * 3600_000;

function open(ts = T0): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub);
  const b = createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, ts), timestamp: ts, balance: MINT }, keys.priv, acc);
  return { keys, acc, blocks: [b] };
}
const head = (c: Chain) => c.blocks[c.blocks.length - 1]!;
const pub = (c: Chain) => c.keys.pub;

function append(c: Chain, fields: Partial<Block> & { type: Block['type']; balance: bigint }, dt = 1000): Block {
  const h = head(c);
  const b = createBlock({
    accountId: pub(c), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: h.timestamp + dt,
    ...(h.storedBytes ? { storedBytes: h.storedBytes } : {}), ...fields,
  } as Parameters<typeof createBlock>[0], c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}
const send = (c: Chain, to: Chain, amount: bigint) =>
  append(c, { type: 'send', recipient: pub(to), amount, balance: head(c).balance - amount });
const receive = (c: Chain, src: Block) =>
  append(c, { type: 'receive', sourceHash: src.hash, amount: src.amount!, balance: head(c).balance + src.amount! });
const forgedReceive = (c: Chain, amount: bigint) =>
  append(c, { type: 'receive', sourceHash: 'ab'.repeat(16) + pub(c).slice(2, 34), amount, balance: head(c).balance + amount });

/** A validator (what a relay cosigner runs): holds `chains` under the full holder rules. */
function validator(...chains: Chain[]): EngineLedger {
  const v = testLedger();
  expect(v.replayPersisted(chains.flatMap(c => c.blocks)).failed).toBe(0);
  return v;
}

/** The cosigned record over `c`'s head as `v` sees it, with optional tampering. */
function record(
  c: Chain, v: EngineLedger, at: number,
  opts: { signers?: readonly KeyPair[]; statement?: (s: CheckpointStatement) => CheckpointStatement; signOver?: CheckpointStatement } = {},
): { statement: CheckpointStatement; hex: string } {
  const honest = v.checkpointStatement(pub(c))!;
  expect(honest.throughHash).toBe(head(c).hash);
  const signedOver = opts.signOver ?? honest;
  const cosigs = (opts.signers ?? TEST_ATTESTERS).map(a => cosign(signedOver, a, at));
  const statement = opts.statement ? opts.statement(signedOver) : signedOver;
  return { statement, hex: checkpointToHex({ statement, cosigs }) };
}

/** Append a checkpoint block dated `dt` after the head, cosigned in a window opening then. */
function checkpoint(c: Chain, v: EngineLedger, opts: Parameters<typeof record>[3] & { dt?: number; windowAt?: number } = {}): Block {
  const dt = opts.dt ?? 1000;
  const at = opts.windowAt ?? head(c).timestamp + dt;
  const { hex } = record(c, v, at, opts);
  return append(c, { type: 'checkpoint', balance: head(c).balance, checkpoint: hex }, dt);
}

const policy = testIdentityPolicy('testnet');
const n = (x: bigint) => Number(x);

describe('D19 (S34 closed) — a light claim is covered by what a checkpoint vouched for', () => {
  it('a forged credit cannot be light-claimed, with or without a checkpoint after it', () => {
    const eve = open(), bob = open();
    forgedReceive(eve, MINT * 1000n);
    const s1 = send(eve, bob, MINT * 1000n);
    expect(verifyPacket(buildPacketFromChain(eve.blocks, s1.hash)!, pub(bob), policy).reason).toMatch(/not backed/);
    // A cosigner that replayed eve's chain holds the forged credit pending, and says so.
    checkpoint(eve, validator(eve, bob));
    expect(checkpointFromHex(head(eve).checkpoint).statement.pending).toBe(MINT * 1000n);
    const s2 = send(eve, bob, 1n);   // even a tiny send: eve's whole written balance is the forgery's
    expect(verifyPacket(buildPacketFromChain(eve.blocks, s2.hash)!, pub(bob), policy).reason).toMatch(/not backed/);
  });

  it('honest pass-through: unshown until a checkpoint cosigned by holders of the source, then claimable', () => {
    const carol = open(), eve = open(), bob = open();
    const c1 = send(carol, eve, 500n);
    receive(eve, c1);
    const e1 = send(eve, bob, MINT + 100n);   // spends the received 500
    expect(verifyPacket(buildPacketFromChain(eve.blocks, e1.hash)!, pub(bob), policy).reason).toMatch(/not backed: 100 /);
    // Rebuild eve's chain with a checkpoint between the receive and the send.
    const eve2 = open(), bob2 = open();
    const c2 = send(carol, eve2, 500n);
    receive(eve2, c2);
    checkpoint(eve2, validator(carol, eve2, bob2));
    expect(checkpointFromHex(head(eve2).checkpoint).statement.pending).toBe(0n);
    const e2 = send(eve2, bob2, MINT + 100n);
    const packet = buildPacketFromChain(eve2.blocks, e2.hash)!;
    expect(packet.history[0]!.type).toBe('checkpoint');
    expect(packet.history.length).toBe(1);   // bounded by the checkpoint, not the chain
    expect(verifyPacket(packet, pub(bob2), policy)).toEqual({ ok: true });
    // The recipient's ledger credits it.
    const l = testLedger();
    for (const b of bob2.blocks) l.addBlock(b);
    expect(l.registerVerifiedSend(packet, pub(bob2))).toEqual({ ok: true });
  });

  it('a packet cannot swap in a cosigned checkpoint whose parent it does not carry, or lie about the parent', () => {
    const carol = open(), eve = open(), bob = open();
    receive(eve, send(carol, eve, 500n));
    checkpoint(eve, validator(carol, eve, bob));
    const e = send(eve, bob, MINT + 100n);
    const p = buildPacketFromChain(eve.blocks, e.hash)!;
    const { anchorParent: _drop, ...noParent } = p;
    expect(verifyPacket(noParent, pub(bob), policy).reason).toBe('packet lacks the checkpoint\'s parent');
    expect(verifyPacket({ ...p, anchorParent: { ...p.anchorParent!, balance: MINT * 9n } }, pub(bob), policy).ok).toBe(false);
    // A history that skips the checkpoint and starts at a plain block is refused.
    expect(verifyPacket({ ...p, history: eve.blocks.slice(1, e.index), anchorParent: undefined }, pub(bob), policy).reason)
      .toBe('history does not start at a checkpoint or the open');
  });
});

describe('the checkpoint block rule — what every holder refuses', () => {
  function setup() {
    const carol = open(), eve = open();
    forgedReceive(eve, 7_000n);
    receive(eve, send(carol, eve, 500n));
    return { carol, eve, v: validator(carol, eve) };
  }
  /** A fresh holder replaying everything; reports the checkpoint block's verdict. */
  function verdict(...chains: Chain[]) {
    const l = testLedger();
    const blocks = chains.flatMap(c => c.blocks);
    for (const b of blocks.slice(0, -1)) l.addBlock(b);
    return l.addBlock(blocks[blocks.length - 1]!);
  }

  it('an honest checkpoint is accepted and states the written balance and the pending credit', () => {
    const { carol, eve, v } = setup();
    const cp = checkpoint(eve, v);
    expect(verdict(carol, eve)).toEqual({ success: true });
    const s = checkpointFromHex(cp.checkpoint).statement;
    expect(s.balance).toBe(MINT + 7_500n);
    expect(s.pending).toBe(7_000n);
    expect([s.seq, s.prev]).toEqual([1, eve.blocks[0]!.hash]);
  });

  it('a statement of the spendable balance (pending omitted) is refused, cosigned or not', () => {
    const { carol, eve, v } = setup();
    const honest = v.checkpointStatement(pub(eve))!;
    const spendable = { ...honest, balance: honest.balance - honest.pending, pending: 0n };
    checkpoint(eve, v, { signOver: spendable });   // two cosigners signed the lie
    expect(verdict(carol, eve).error).toBe('checkpoint balance is not its parent\'s written balance');
  });

  it('pending lowered after signing breaks every cosignature', () => {
    const { carol, eve, v } = setup();
    const stateHash = stateHashOf(eve, [], v);   // consistent with the lie: only the signatures are left to refuse it
    checkpoint(eve, v, { statement: s => ({ ...s, pending: 0n, pendingReceives: [], stateHash }) });
    expect(verdict(carol, eve).error).toMatch(/cosigned by 0\/2/);
  });

  it('fewer than k cosigners, or a non-designated one, is refused', () => {
    const a = setup();
    checkpoint(a.eve, a.v, { signers: [TEST_ATTESTERS[0]!] });
    expect(verdict(a.carol, a.eve).error).toMatch(/cosigned by 1\/2/);
    const b = setup();
    checkpoint(b.eve, b.v, { signers: [TEST_ATTESTERS[0]!, generateKeyPair()] });
    expect(verdict(b.carol, b.eve).error).toMatch(/cosigned by 1\/2/);
  });

  it('a non-canonical binary encoding of a valid checkpoint is refused', () => {
    const { carol, eve, v } = setup();
    const { hex } = record(eve, v, head(eve).timestamp + 1000);
    const bytes = encodeCheckpoint(checkpointFromHex(hex));
    // The same record with a trailing zero byte, and with the cosig count padded.
    const trailing = bytesToHex(Uint8Array.of(...bytes, 0));
    append(eve, { type: 'checkpoint', balance: head(eve).balance, checkpoint: trailing });
    expect(verdict(carol, eve).error).toMatch(/trailing/);
  });

  it('a checkpoint over another position, or not following the previous checkpoint, is refused', () => {
    const { carol, eve, v } = setup();
    checkpoint(eve, v);
    // Re-use the first record verbatim one block later: it describes the wrong parent.
    const reused = head(eve).checkpoint!;
    append(eve, { type: 'checkpoint', balance: head(eve).balance, checkpoint: reused });
    expect(verdict(carol, eve).error).toBe('checkpoint does not describe its parent');
    // A second checkpoint claiming seq 1 again (skipping the link) is refused.
    const { carol: c2, eve: e2, v: v2 } = setup();
    checkpoint(e2, v2);
    const v3 = validator(c2, e2);
    checkpoint(e2, v3, { signOver: { ...v3.checkpointStatement(pub(e2))!, seq: 1, prev: e2.blocks[0]!.hash } });
    expect(verdict(c2, e2).error).toBe('checkpoint does not follow the chain\'s previous checkpoint');
  });
});

describe('S37 bounded — nothing is dated before a cosigned checkpoint', () => {
  it('a checkpoint dated outside its cosigners\' windows is refused (T6)', () => {
    const eve = open();
    append(eve, { type: 'update', updates: { bio: 'x' }, balance: MINT });
    const v = validator(eve);
    // Cosigned "now" (window opening 1 h after the head) but the block claims the head's millisecond + 1.
    checkpoint(eve, v, { dt: 1, windowAt: head(eve).timestamp + 3600_000 });
    const l = testLedger();
    for (const b of eve.blocks.slice(0, -1)) l.addBlock(b);
    expect(l.addBlock(head(eve)).error).toMatch(/cosigned by 0\/2/);
  });

  it('after a checkpoint, a back-dated delete cannot skip accrual from before it (T1), and the checkpoint charged up to its own time', () => {
    const eve = open();
    const stored = FREE_TIER_BYTES + 10 * 2 ** 30;   // 10 GiB over the tier
    append(eve, { type: 'storage-commit', storage: { publishRoot: 'aa'.repeat(32), fileCount: 1 }, storedBytes: stored, balance: MINT });
    const idle = 6 * storageChargePeriodMs();
    // The checkpoint, cosigned six periods later, pays the six periods (D2 on every linked block).
    const v = validator(eve);
    const cpTs = head(eve).timestamp + idle;
    const charge = storageChargeAt(head(eve), cpTs);
    const { hex } = record(eve, v, cpTs);
    const cp = append(eve, { type: 'checkpoint', balance: head(eve).balance - charge, storageCharge: charge, checkpoint: hex }, idle);
    const l = testLedger();
    for (const b of eve.blocks) expect(l.addBlock(b)).toEqual({ success: true });
    expect(cp.storageCharge).toBe(600_000n);
    // A delete back-dated before the checkpoint is refused.
    const back = createBlock({
      accountId: pub(eve), index: cp.index + 1, previousHash: cp.hash, shard: cp.shard, timestamp: cp.timestamp - 1,
      type: 'storage-commit', storage: { publishRoot: 'bb'.repeat(32), fileCount: 0 }, storedBytes: 0, balance: cp.balance,
    }, eve.keys.priv, new AccountAccumulator());
    expect(l.addBlock(back).error).toBe('timestamp before parent');
  });
});

describe('consensus-visible: every replay order converges with checkpoints in the chains', () => {
  function shuffled<T>(xs: readonly T[], seed: number): T[] {
    const out = [...xs];
    let s = seed || 1;
    for (let i = out.length - 1; i > 0; i--) {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      const j = Math.abs(s) % (i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  it('the same heads, balances and pending credit in accountId order, its reverse, and 40 shuffles', () => {
    const carol = open(), eve = open(), bob = open(), mal = open();
    receive(eve, send(carol, eve, 700n));
    checkpoint(eve, validator(carol, eve));
    receive(bob, send(eve, bob, MINT + 300n));
    forgedReceive(mal, MINT * 5n);
    checkpoint(mal, validator(mal));
    receive(bob, send(mal, bob, MINT * 3n));
    checkpoint(bob, validator(carol, eve, bob, mal));
    send(bob, carol, 50n);
    const all = [carol, eve, bob, mal];
    const blocks = all.flatMap(c => c.blocks);
    const snap = (l: EngineLedger) => all.map(c => ({
      head: l.getAccountHead(pub(c))?.index, balance: l.getAccountBalance(pub(c)), pending: l.getPendingCredit(pub(c)),
    }));
    const ref = testLedger();
    expect(ref.replayPersisted(blocks).failed).toBe(0);
    const want = snap(ref);
    expect(want.map(w => w.pending)).toEqual([0, 0, n(MINT * 3n), n(MINT * 5n)]);
    const byAccount = [...blocks].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : a.index - b.index));
    for (const order of [byAccount, [...byAccount].reverse(), ...Array.from({ length: 40 }, (_, i) => shuffled(blocks, i + 11))]) {
      const l = testLedger();
      expect(l.replayPersisted(order).failed).toBe(0);
      expect(snap(l)).toEqual(want);
    }
  });
});

describe('the author path', () => {
  it('createCheckpoint dates inside the windows, pre-checks the rule, and a fresh holder accepts the block', async () => {
    const alice = testLedger();
    const keys = generateKeyPair();
    const c = deriveCommitment('alice#0', keys.pub);
    await alice.openAccount(keys.pub, keys, { nullifier: 'alice#0', attestations: attestAt(keys.pub, c) });
    const st = alice.checkpointStatement(keys.pub)!;
    const now = Date.now();
    const good = TEST_ATTESTERS.map(a => cosign(st, a, now));
    expect(alice.createCheckpoint(keys.pub, keys, st, [good[0]!]).error).toMatch(/1\/2/);   // refused before signing
    expect(alice.getAccountHead(keys.pub)!.index).toBe(0);
    const r = alice.createCheckpoint(keys.pub, keys, st, good, now - 60_000);   // a slow clock is clamped into the window
    expect(r.error).toBeUndefined();
    expect(r.block!.timestamp).toBe(now);
    const fresh = testLedger();
    for (const b of alice.getAccountChain(keys.pub)) expect(fresh.addBlock(b)).toEqual({ success: true });
  });
});
