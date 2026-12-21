import { describe, it, expect } from 'vitest';
import { ProviderLedger, STORAGE_EPOCH_MS, settleBaselines } from './provider-ledger.js';
import { settlementPeriodMs, periodIndexAt } from './storage-settlement.js';
import { receiptPayload, type ReadReceipt } from './read-receipts.js';
import { generateKeyPair, sign, type KeyPair } from '../core/keys.js';
import { createBlock, type Block } from '../core/block.js';
import { AccountAccumulator } from '../core/accumulator.js';
import { prunePlan, type ResolutionView } from '../core/pruning.js';

/**
 * Settles are pruned too (DECISIONS 2026-12-21) — attacked before anything
 * deletes. A settle pays `bytesTotal − baseline` on CUMULATIVE reader-signed
 * receipts; the baselines exist only as the fold of the applied settles, and a
 * receipt carries no expiry. So what does a holder that dropped a ten-year-old
 * settle decide about (a) the same old receipts handed in again, (b) the next
 * receipt of a reader who comes back?
 */

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;
const milli = (bytes: number) => BigInt(Math.floor((bytes * 1_000) / GB));
const PERIOD = settlementPeriodMs(STORAGE_EPOCH_MS);
const YEAR = 365 * STORAGE_EPOCH_MS;
const T0 = 100 * STORAGE_EPOCH_MS;
const PROVIDER = generateKeyPair();

function receipt(reader: KeyPair, bytesTotal: number, counter: number, ts: number) {
  const r: ReadReceipt = { reader: reader.pub, provider: PROVIDER.pub, counter, bytesTotal, readsTotal: counter, lastLatencyMs: 100, ts };
  return { receipt: r, signature: sign(receiptPayload(r), reader.priv) };
}
/** Judged on their content only (settlement-validation.test.ts does the same): linkage is not under test. */
function block(index: number, type: Block['type'], ts: number, storage: Record<string, unknown>, amount?: bigint): Block {
  return createBlock({
    accountId: PROVIDER.pub, index, type, previousHash: '0'.repeat(64), shard: 0, timestamp: ts, balance: 0n,
    storage: storage as never, ...(amount !== undefined ? { amount } : {}),
  }, PROVIDER.priv, new AccountAccumulator());
}
const settle = (index: number, ts: number, receipts: ReturnType<typeof receipt>[], amount: bigint) =>
  block(index, 'storage-settle', ts, { periodIndex: periodIndexAt(ts, PERIOD), receipts }, amount);
const shape = (index: number, type: Block['type'], ts: number) => ({ type, index, timestamp: ts, hash: `shape${index}` }) as unknown as Block;
function ledgerOf(blocks: readonly Block[]): ProviderLedger {
  const pl = new ProviderLedger();
  pl.apply(block(0, 'storage-register', T0 - STORAGE_EPOCH_MS, { capacityGB: 100, deviceId: 'dev' }));
  for (const b of blocks) { expect(pl.validate(b)).toBeNull(); pl.apply(b); }
  return pl;
}

const [A, B, C, D, E, F] = Array.from({ length: 6 }, () => generateKeyPair()) as [KeyPair, KeyPair, KeyPair, KeyPair, KeyPair, KeyPair];
// Year 0: A, B and C read 1 GB each. C never reads from this provider again.
const oldReceipts = [A, B, C].map(r => receipt(r, GB, 1, T0));
const s1 = settle(1, T0 + PERIOD, oldReceipts, milli(3 * GB));
// Year 1: three other readers.
const s2 = settle(3, T0 + YEAR, [D, E, F].map(r => receipt(r, GB, 1, T0 + YEAR)), milli(3 * GB));

describe('a dropped settle breaks the cumulative-receipt check — evidence (settles are pruned too, 2026-12-21)', () => {
  it('(a) the SAME ten-year-old receipts settle again on a holder that dropped the block, and are refused on one that kept it: a fork that mints', () => {
    const replayed = settle(9, T0 + 12 * YEAR, oldReceipts, milli(3 * GB));
    const unpruned = ledgerOf([s1, s2]);
    const pruned = ledgerOf([s2]);                       // s1 "deleted after 10 years like payments"
    expect(unpruned.validate(replayed)).toMatch(/storage-settle/);
    expect(unpruned.settlementCredit(replayed).payableBytes).toBe(0);
    expect(pruned.validate(replayed)).toBeNull();        // 3 GB paid a second time
    expect(pruned.settlementCredit(replayed).payableBytes).toBe(3 * GB);
  });

  it('(b) no malice needed: readers back after ten years sign honest cumulative receipts, and the old bytes are paid again', () => {
    const back = [A, B, C].map(r => receipt(r, GB + MB, 2, T0 + 12 * YEAR));   // 1 MB of new service each
    const next = settle(9, T0 + 12 * YEAR, back, milli(3 * MB));
    expect(ledgerOf([s1, s2]).settlementCredit(next).payableBytes).toBe(3 * MB);
    expect(ledgerOf([s2]).settlementCredit(next).payableBytes).toBe(3 * GB + 3 * MB);   // 1,025× the service
  });

  it('what the checkpoint would have to carry: the WHOLE per-reader map — the period is not enough', () => {
    // `lastSettledPeriod` needs no record: a dropped settle is ≥ a retention old and T1 forbids a later block in its period.
    // The baselines do: after s1 is dropped nothing else on the chain says C was paid 1 GB.
    const unpruned = ledgerOf([s1, s2]);
    expect([...unpruned.settledFor(PROVIDER.pub).keys()].sort()).toEqual([A, B, C, D, E, F].map(k => k.pub).sort());
    expect(ledgerOf([s2]).settledFor(PROVIDER.pub).get(C.pub)).toBeUndefined();
    expect(settleBaselines(s1).map(([reader]) => reader).sort()).toEqual([A, B, C].map(k => k.pub).sort());
  });
});

describe('prunePlan drops a settle only when every baseline it set is carried by a later kept one', () => {
  const view = (released = true): ResolutionView => ({ sendResolved: () => true, receiveReleased: () => released, settleBaselines });
  // A provider chain over 13 years: s1 (A, B, C), s2 (A, B at higher totals + D), then a recent settle (A, B, D).
  const t1 = settle(1, T0 + PERIOD, [A, B, C].map(r => receipt(r, GB, 1, T0)), milli(3 * GB));
  const t2 = settle(2, T0 + 0.5 * YEAR, [receipt(A, 2 * GB, 2, T0), receipt(B, 2 * GB, 2, T0), receipt(D, GB, 1, T0)], milli(3 * GB));
  const t3 = settle(5, T0 + 12.5 * YEAR, [receipt(A, 3 * GB, 3, T0), receipt(B, 3 * GB, 3, T0), receipt(D, 2 * GB, 2, T0)], milli(3 * GB));
  const chain = [
    shape(0, 'open', T0), t1, t2, shape(3, 'checkpoint', T0 + 1.1 * YEAR), shape(4, 'checkpoint', T0 + 12 * YEAR),
    t3, shape(6, 'checkpoint', T0 + 13 * YEAR), shape(7, 'update', T0 + 13.1 * YEAR),
  ];

  it('the settle holding a reader\'s LATEST total stays; the one fully carried forward goes; the latest settle always stays', () => {
    const p = prunePlan(chain, view(), YEAR, 10);
    expect(p.drop).toEqual([2]);            // A, B, D all carried by the year-12.5 settle
    expect(p.heldSettles).toEqual([1]);     // C's only baseline lives here
    // Without the baselines function no settle is ever selected.
    expect(prunePlan(chain, { sendResolved: () => true, receiveReleased: () => true }, YEAR, 10).drop).toEqual([]);
  });

  it('a holder that dropped exactly that set computes the same baselines and gives the same verdicts', () => {
    const p = prunePlan(chain, view(), YEAR, 10);
    const settles = [t1, t2, t3];
    const unpruned = ledgerOf(settles);
    const pruned = ledgerOf(settles.filter(b => !p.drop.includes(b.index)));
    expect([...pruned.settledFor(PROVIDER.pub)].sort()).toEqual([...unpruned.settledFor(PROVIDER.pub)].sort());
    const at = T0 + 14 * YEAR;
    const candidates = [
      settle(9, at, [A, B, C].map(r => receipt(r, GB, 1, T0)), milli(3 * GB)),                                   // (a) the old receipts again
      settle(9, at, [receipt(A, 3 * GB + MB, 4, at), receipt(B, 3 * GB + MB, 4, at), receipt(C, GB + MB, 2, at)], milli(3 * MB)),   // (b) readers back
      settle(9, at, [receipt(A, 2 * GB, 2, T0), receipt(B, 2 * GB, 2, T0), receipt(D, GB, 1, T0)], milli(3 * GB)),   // the DROPPED settle's receipts
    ];
    for (const c of candidates) {
      expect(pruned.validate(c)).toBe(unpruned.validate(c));
      expect(pruned.settlementCredit(c)).toEqual(unpruned.settlementCredit(c));
    }
    expect(unpruned.validate(candidates[1]!)).toBeNull();
    expect(unpruned.validate(candidates[2]!)).toMatch(/storage-settle/);
  });

  it('PROPERTY: over random reader histories the kept settles always reproduce every baseline', () => {
    let seed = 11;
    const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 2 ** 32; };
    // Signature-free: the rule reads (reader, total) pairs; the fold is max per reader.
    let dropped = 0;
    for (let run = 0; run < 200; run++) {
      const totals = new Map<string, number>();
      const sets = new Map<number, Array<[string, number]>>();
      const c: Block[] = [shape(0, 'open', T0)];
      const n = 3 + Math.floor(rand() * 12);
      for (let i = 0; i < n; i++) {
        const idx = c.length;
        const set: Array<[string, number]> = [];
        for (let k = 0; k < 3 + Math.floor(rand() * 3); k++) {
          const reader = `r${Math.floor(rand() * 8)}`;
          if (set.some(([r]) => r === reader)) continue;
          const total = (totals.get(reader) ?? 0) + (rand() < 0.2 ? 0 : 1 + Math.floor(rand() * 5));
          totals.set(reader, total);
          set.push([reader, total]);
        }
        sets.set(idx, set);
        c.push(shape(idx, 'storage-settle', T0 + i * YEAR + 1));
        c.push(shape(idx + 1, 'checkpoint', T0 + i * YEAR + 2));
      }
      c.push(shape(c.length, 'checkpoint', T0 + (n + 11) * YEAR), shape(c.length + 1, 'update', T0 + (n + 11) * YEAR + 1));
      const p = prunePlan(c, { sendResolved: () => true, receiveReleased: () => true, settleBaselines: b => sets.get(b.index)! }, YEAR, 10);
      const fold = (keep: (i: number) => boolean) => {
        const m = new Map<string, number>();
        for (const [i, set] of sets) if (keep(i)) for (const [r, t] of set) if (t > (m.get(r) ?? 0)) m.set(r, t);
        return [...m].sort();
      };
      const gone = new Set(p.drop.filter(i => c[i]!.type === 'storage-settle'));
      dropped += gone.size;
      expect(fold(i => !gone.has(i)), `run ${run}`).toEqual(fold(() => true));
    }
    expect(dropped).toBeGreaterThan(100);   // not vacuous
  });
});
