import { describe, it, expect } from 'vitest';
import { claimFor, potEventsFromChains, PotTable, potTable, type PotEvents, type PotTableJson } from './ubi.js';
import {
  cosignOutcome, decodeOutcome, encodeOutcome, outcomeQuorumError, OUTCOME_RECALL,
} from './send-outcome.js';
import type { Block } from './block.js';
import { checkpointFromHex, checkpointPolicyFrom, checkpointToHex, NO_STORAGE } from './checkpoint.js';
import { testIdentityPolicy, TEST_ATTESTERS } from './test-identity.js';
import { generateKeyPair } from './keys.js';

const W = 10;

describe('the UBI pot — integer milli-UNIT, nothing created or lost', () => {
  it('splits a period\'s pot per human; the remainder and unclaimed shares roll over W + 1 periods later', () => {
    const ev: PotEvents = { opens: new Map([[0, 3]]), pooled: new Map([[1, 1_000n]]), claimers: new Map([[1, 2]]) };
    const t = potTable(ev, 13, W);
    expect(t.get(1)).toEqual({ humans: 3, pot: 1_000n, share: 333n });
    // Period 1's claims close at the end of 11; at 12 its unpaid 1000 − 2×333 = 334 joins the pot.
    expect(t.get(12)!.pot).toBe(334n);
    expect(t.get(12)!.share).toBe(111n);
    // Conservation: paid + carried = pooled.
    expect(333n * 2n + t.get(12)!.pot).toBe(1_000n);
  });

  it('no human yet: the share is 0 and the whole pot rolls over', () => {
    const t = potTable({ opens: new Map([[5, 1]]), pooled: new Map([[2, 900n]]), claimers: new Map() }, 14, W);
    expect(t.get(2)!.share).toBe(0n);
    expect(t.get(13)!.pot).toBe(900n);
    expect(t.get(13)!.share).toBe(900n);
  });

  it('a claim covers missed closed periods within the window, never one before the open or older than W', () => {
    const t = potTable({ opens: new Map([[0, 1], [3, 1]]), pooled: new Map([[1, 100n], [3, 100n], [4, 100n]]), claimers: new Map() }, 20, W);
    // Opened in 3, first checkpoint in 6: periods 3..5 (not 1 — before the open).
    expect(claimFor(t, 3, 0, 6, W)).toEqual({ ubiThrough: 5, ubi: t.get(3)!.share + t.get(4)!.share + t.get(5)!.share, from: 3 });
    // Again in 6: nothing new.
    expect(claimFor(t, 3, 5, 6, W).ubi).toBe(0n);
    // Silent until 20: only 10..19 can still be claimed.
    expect(claimFor(t, 0, 0, 20, W).from).toBe(10);
  });
});

describe('PotTable — the pot without the chains', () => {
  const P = 1_000, W = 3, clock = { ubiPeriodMs: P, ubiWindow: W };
  const rng = (seed: number) => { let s = seed + 1; return (n: number) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; }; };
  const hex = (n: number, bytes = 32) => n.toString(16).padStart(bytes * 2, '0');

  /** Random chains of a few accounts over 14 periods, claiming by the cosigner's rule; some pool, some are devices, some go silent past the window. */
  function chains(seed: number): Block[][] {
    const r = rng(seed);
    let id = 1;
    return Array.from({ length: 6 }, (_, a) => {
      const accountId = hex(a + 1, 33), sub = a === 5, openAt = r(5) * P + r(P);
      const chain = [{ type: sub ? 'sub-open' : 'open', accountId, index: 0, timestamp: openAt, hash: hex(id++) } as Block];
      const unpooled: Block[] = [];
      let prev = 0, ts = openAt;
      while ((ts += r(r(4) === 0 ? 6 * P : P)) < 14 * P) {
        if (r(2)) { const s = { type: 'send', accountId, index: chain.length, timestamp: ts, hash: hex(id++), amount: BigInt(r(900) + 1) } as Block; chain.push(s); unpooled.push(s); continue; }
        const at = Math.floor(ts / P);
        if (!sub) prev = claimFor(new Map(), Math.floor(openAt / P), prev, at, W).ubiThrough;
        const pooled = unpooled.splice(0, r(3)).sort((x, y) => (x.hash < y.hash ? -1 : 1));
        chain.push({ type: 'checkpoint', accountId, index: chain.length, timestamp: ts, hash: hex(id++), checkpoint: checkpointToHex({
          statement: {
            network: 'testnet', accountId, genesis: hex(0), seq: 1, prev: hex(0), throughIndex: 0, throughHash: hex(0), throughRoot: hex(0), balance: 0n, pending: 0n,
            pendingReceives: [], tokens: 0, keptSeq: 0, keptPrev: hex(0), ubiThrough: prev, ubi: 0n, ...NO_STORAGE, pooled: pooled.map(s => s.hash), pooledAmounts: pooled.map(s => s.amount!), stateHash: hex(0),
          }, cosigs: [{ signer: hex(1, 33), issuedAt: 1, expiresAt: 2, sig: hex(1, 64) }],
        }) } as Block);
      }
      return chain;
    });
  }
  const note = (t: PotTable, b: Block) => {
    if (b.type === 'open') t.noteOpen(b.accountId, b.timestamp);
    if (b.type === 'checkpoint') t.noteCheckpoint(checkpointFromHex(b.checkpoint).statement, b.timestamp);
  };
  const rows = (ev: PotEvents) => [...potTable(ev, 30, W)];
  const shuffle = <T,>(xs: T[], r: (n: number) => number) => { const o = [...xs]; for (let i = o.length - 1; i > 0; i--) { const j = r(i + 1); [o[i], o[j]] = [o[j]!, o[i]!]; } return o; };

  it('any arrival order, with repeats, gives the table whole chains give (200 random histories)', () => {
    let claims = 0, pools = 0;
    for (let seed = 0; seed < 200; seed++) {
      const cs = chains(seed), blocks = cs.flat(), r = rng(seed + 999);
      const t = new PotTable(clock);
      for (const b of shuffle([...blocks, ...blocks.filter(() => r(3) === 0)], r)) note(t, b);
      const want = potEventsFromChains(cs, clock), got = t.events();
      expect([...got.claimers].sort((a, b) => a[0] - b[0]), `seed ${seed}`).toEqual([...want.claimers].sort((a, b) => a[0] - b[0]));
      expect(rows(got), `seed ${seed}`).toEqual(rows(want));
      claims += [...want.claimers.values()].reduce((a, b) => a + b, 0); pools += want.pooled.size;
    }
    expect(claims).toBeGreaterThan(1_000); expect(pools).toBeGreaterThan(200);   // the comparison compared something
  });

  it('folding closed periods changes no row, drops their keys, and a repeat of a folded record counts nothing', () => {
    let dropped = 0;
    for (let seed = 0; seed < 100; seed++) {
      const cs = chains(seed), blocks = cs.flat().sort((a, b) => a.timestamp - b.timestamp), r = rng(seed);
      let t = new PotTable(clock);
      for (const b of blocks) {
        note(t, b);
        if (r(4) === 0) dropped += t.fold(b.timestamp);
        if (r(9) === 0) t = PotTable.fromJSON(JSON.parse(JSON.stringify(t)) as PotTableJson, clock);
      }
      t.fold(14 * P);
      const before = t.entries;
      for (const b of shuffle(blocks, r)) note(t, b);   // every record again, the folded ones included
      expect(rows(t.events()), `seed ${seed}`).toEqual(rows(potEventsFromChains(cs, clock)));
      expect(t.entries).toBe(before);
    }
    expect(dropped).toBeGreaterThan(200);
  });

  it('never folds a period a checkpoint can still claim', () => {
    const t = new PotTable(clock);
    t.noteOpen('a', 0);
    t.noteCheckpoint({ accountId: 'a', ubiThrough: 1, pooled: ['s'], pooledAmounts: [9n] }, 2 * P);
    expect(t.fold((1 + W + 2) * P - 1)).toBe(0);
    expect(t.fold((1 + W + 2) * P)).toBe(1);     // period 1's claim; the send pooled in 2 stays
    expect(t.fold((2 + W + 2) * P)).toBe(1);
    expect(t.events().pooled.get(2)).toBe(9n);
  });

  it('one send in two blocks either side of a period boundary is pooled once, in the earlier period, whichever came first', () => {
    const s = { accountId: 'a', ubiThrough: 0, pooled: ['s'], pooledAmounts: [9n] };
    for (const [x, y] of [[3 * P - 1, 3 * P + 1], [3 * P + 1, 3 * P - 1]]) {
      const t = new PotTable(clock);
      t.noteCheckpoint(s, x!); t.noteCheckpoint(s, y!);
      expect([...t.events().pooled]).toEqual([[2, 9n]]);
    }
  });

  it('refuses a malformed table instead of reading a smaller pot', () => {
    const t = new PotTable(clock); t.noteOpen('a', 0);
    const j = t.toJSON();
    for (const bad of [{ ...j, floor: null }, { ...j, sends: [['s', 1, '-5']] }, { ...j, accounts: [['a', 'x', []]] }, {}]) {
      expect(() => PotTable.fromJSON(bad as unknown as PotTableJson, clock)).toThrow();
    }
  });
});

describe('the recall outcome record', () => {
  const policy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
  const statement = { network: 'testnet', sendHash: 'ab'.repeat(32), kind: OUTCOME_RECALL } as const;
  const T = 1_766_000_000_000;
  it('round-trips one encoding; MEASURED size with k = 2', () => {
    const o = { statement, cosigs: TEST_ATTESTERS.map(a => cosignOutcome(statement, a, T)) };
    const bytes = encodeOutcome(o);
    expect(decodeOutcome(bytes)).toEqual({ statement, cosigs: [...o.cosigs].sort((a, b) => (a.signer < b.signer ? -1 : 1)) });
    expect(bytes.length).toBe(261);   // 1 + 8 (network) + 32 + 1 + 1 + 2 × (33 + 6 + 6 + 64)
    expect(() => decodeOutcome(Uint8Array.of(...bytes, 0))).toThrow(/trailing/);
    expect(outcomeQuorumError(o, T + 1, policy)).toBeUndefined();
    expect(outcomeQuorumError({ statement, cosigs: [o.cosigs[0]!, o.cosigs[0]!] }, T + 1, policy)).toMatch(/1\/2/);
    expect(outcomeQuorumError({ statement: { ...statement, sendHash: 'cd'.repeat(32) }, cosigs: o.cosigs }, T + 1, policy)).toMatch(/0\/2/);
    const stranger = generateKeyPair();
    expect(outcomeQuorumError({ statement, cosigs: [o.cosigs[0]!, cosignOutcome(statement, stranger, T)] }, T + 1, policy)).toMatch(/1\/2/);
  });
});
