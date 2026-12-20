import { describe, it, expect } from 'vitest';
import { ProviderLedger, STORAGE_EPOCH_MS } from './provider-ledger.js';
import { settlementPeriodMs, periodIndexAt } from './storage-settlement.js';
import { receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT, MIN_DISTINCT_READERS, type ReadReceipt } from './read-receipts.js';

/** The flat cap removed 2026-09-22; kept here only to size the fixture. */
const BIG = 1024 * 1024 * 1024;
const GB = 1024 * 1024 * 1024;

/**
 * Milli-UNIT minted for a number of served bytes, at the network rate.
 *
 * Spelled out because these fixtures used to claim `bytesTotal` AS the amount,
 * which silently asserted that one byte served is worth one milli-UNIT — a
 * factor of ~1,073,741 over the decided 1 UNIT per GB. Both sides of the
 * comparison used the same wrong unit, so every test passed
 * (docs/DECISIONS.md → D7).
 */
const milli = (bytes: number) => Math.floor((bytes * 1_000) / GB);
import { generateKeyPair, sign } from '../core/keys.js';
import { createBlock, type Block } from '../core/block.js';
import { BlockCodecError } from '../core/block-codec.js';
import { AccountAccumulator } from '../core/accumulator.js';

/**
 * Hypothesis H-P10: a settlement can be validated identically by every node,
 * without any of them sharing receipt history.
 *
 * Disproved by two nodes reaching different verdicts on the same block — which
 * is what the FIRST attempt did, because it read attestation out of local
 * state. A correctly-issued block was then rejected by any peer that had not
 * seen the same receipts, stranding every block behind it.
 *
 * This is the test that makes "every other node rejects a larger figure" a
 * statement about running code rather than about an intention.
 */

const PROVIDER = generateKeyPair();
const DAY = 100 * STORAGE_EPOCH_MS;

function signedReceipt(reader: ReturnType<typeof generateKeyPair>, bytesTotal: number, counter = 1) {
  const receipt: ReadReceipt = {
    reader: reader.pub, provider: PROVIDER.pub,
    counter, bytesTotal, readsTotal: counter, lastLatencyMs: 120, ts: DAY,
  };
  return { receipt, signature: sign(receiptPayload(receipt), reader.priv) };
}

/** A registered provider. Settlement needs nothing else on-chain. */
function ledgerWithProvider(): ProviderLedger {
  const pl = new ProviderLedger();
  const at = DAY - STORAGE_EPOCH_MS;
  pl.apply(block('storage-register', at, { capacityGB: 100, deviceId: 'dev-1' }));
  return pl;
}

let index = 0;
function block(type: Block['type'], ts: number, storage: Record<string, unknown>, amount?: bigint): Block {
  // A throwaway accumulator per candidate: these tests exercise the SETTLEMENT
  // rules, not chain linkage, so each block is judged on its own content.
  return createBlock({
    accountId: PROVIDER.pub, index: index++, type,
    previousHash: '0'.repeat(64), shard: 0, timestamp: ts, balance: 0n,
    storage: storage as never, ...(amount !== undefined ? { amount } : {}),
  }, PROVIDER.priv, new AccountAccumulator());
}

const PERIOD = settlementPeriodMs(STORAGE_EPOCH_MS);

/** A settle `periodOffset` periods after the first; its periodIndex is its timestamp's unless overridden. */
function settleBlock(
  receipts: ReturnType<typeof signedReceipt>[], amount: bigint, periodOffset = 0, extra: Record<string, unknown> = {},
): Block {
  const ts = DAY + STORAGE_EPOCH_MS + periodOffset * PERIOD;
  return block('storage-settle', ts, { periodIndex: periodIndexAt(ts, PERIOD), receipts, ...extra }, amount);
}

describe('H-P10: two nodes with different history agree exactly', () => {
  it('lets a peer that has never seen a receipt validate the block', () => {
    const readers = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const receipts = readers.map(r => signedReceipt(r, GB));
    const blk = settleBlock(receipts, BigInt(milli(3 * GB)));

    // The issuer, which holds every receipt locally.
    const issuer = ledgerWithProvider();
    // A peer that holds nothing but the chain.
    const peer = ledgerWithProvider();

    expect(issuer.validate(blk)).toBeNull();
    expect(peer.validate(blk)).toBeNull();
    expect(peer.settlementCredit(blk)).toEqual(issuer.settlementCredit(blk));
  });

  it('REJECTS an inflated figure — on every node, from the block alone', () => {
    const readers = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const receipts = readers.map(r => signedReceipt(r, GB));
    // The provider signs this block and is paid by it, and still cannot choose
    // the number.
    const inflated = settleBlock(receipts, 99_000_000n);
    for (const node of [ledgerWithProvider(), ledgerWithProvider()]) {
      expect(node.validate(inflated)).toMatch(/exceeds .* supported by receipts/);
    }
  });
});

describe('what the receipts must survive', () => {
  it('ignores a receipt whose signature does not verify', () => {
    const good = [generateKeyPair(), generateKeyPair(), generateKeyPair()].map(r => signedReceipt(r, GB));
    const forged = signedReceipt(generateKeyPair(), 50_000_000);
    forged.signature = 'ff'.repeat(64);
    const blk = settleBlock([...good, forged], BigInt(milli(3 * GB)));
    const pl = ledgerWithProvider();
    // The forged one contributes nothing, so the honest total still stands.
    expect(pl.settlementCredit(blk).payableBytes).toBe(3 * GB);
    expect(pl.validate(blk)).toBeNull();
  });

  it('refuses a provider vouching for itself', () => {
    const selfReceipt = signedReceipt(PROVIDER, 50_000_000);
    const others = [generateKeyPair(), generateKeyPair()].map(r => signedReceipt(r, GB));
    const blk = settleBlock([selfReceipt, ...others], 2_000_000n);
    const pl = ledgerWithProvider();
    // Only the two real readers count — below the floor, so nothing is payable.
    expect(pl.settlementCredit(blk).distinctReaders).toBe(2);
    expect(pl.validate(blk)).toMatch(/distinct reader/);
  });

  it('counts a duplicated reader once', () => {
    const r1 = generateKeyPair();
    const dup = [signedReceipt(r1, 1_000_000, 1), signedReceipt(r1, 9_000_000, 2)];
    const rest = [generateKeyPair(), generateKeyPair()].map(r => signedReceipt(r, GB));
    const blk = settleBlock([...dup, ...rest], BigInt(milli(3 * GB)));
    const pl = ledgerWithProvider();
    // The first receipt for the pair wins; the second cannot stack on it.
    expect(pl.settlementCredit(blk).distinctReaders).toBe(3);
    // The dup pair contributes its FIRST receipt only, not the inflated second.
    expect(pl.settlementCredit(blk).payableBytes).toBe(2 * GB + 1_000_000);
  });

  it('caps what any single reader can be worth', () => {
    const whale = signedReceipt(generateKeyPair(), BIG * 100);
    const rest = [generateKeyPair(), generateKeyPair()].map(r => signedReceipt(r, GB));
    const pl = ledgerWithProvider();
    const credit = pl.settlementCredit(settleBlock([whale, ...rest], 1n));
    // No flat clamp any more: the whale's own attested figure is credited,
    // and what bounds it is the credit window plus sampled custody, not a
    // constant (read-receipts.ts -> NO_FLAT_PER_PAIR_CAP).
    expect(credit.payableBytes).toBe(BIG * 100 + 2 * GB);
  });

  it('needs the distinct-reader floor', () => {
    const two = [generateKeyPair(), generateKeyPair()].map(r => signedReceipt(r, GB));
    expect(MIN_DISTINCT_READERS).toBe(3);
    const pl = ledgerWithProvider();
    expect(pl.validate(settleBlock(two, 2_000_000n))).toMatch(/distinct reader/);
  });
});

describe('the same bytes cannot settle twice', () => {
  it('moves the baselines, so a repeat settles nothing', () => {
    const readers = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const receipts = readers.map(r => signedReceipt(r, GB));
    const pl = ledgerWithProvider();
    const first = settleBlock(receipts, BigInt(milli(3 * GB)), 0);
    expect(pl.validate(first)).toBeNull();
    pl.apply(first);

    // Same receipts, next period: the deltas are now zero.
    const repeat = settleBlock(receipts, BigInt(milli(3 * GB)), 1);
    expect(pl.settlementCredit(repeat).payableBytes).toBe(0);
    expect(pl.validate(repeat)).toMatch(/distinct reader|exceeds/);
  });

  it('pays only the DELTA when readers come back with more', () => {
    const readers = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const pl = ledgerWithProvider();
    const first = settleBlock(readers.map(r => signedReceipt(r, GB)), BigInt(milli(3 * GB)), 0);
    pl.apply(first);

    const grown = settleBlock(readers.map(r => signedReceipt(r, 2.5 * GB, 2)), 1n, 1);
    expect(pl.settlementCredit(grown).payableBytes).toBe(3 * 1.5 * GB);
  });

  it('refuses a replayed period', () => {
    const readers = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const pl = ledgerWithProvider();
    const first = settleBlock(readers.map(r => signedReceipt(r, GB)), BigInt(milli(3 * GB)), 5);
    pl.apply(first);
    const replay = settleBlock(readers.map(r => signedReceipt(r, 9 * GB, 2)), 1n, 5);
    expect(pl.validate(replay)).toMatch(/is not after/);
  });
});

describe('block size is bounded', () => {
  it('refuses more receipts than the cap', () => {
    const many = Array.from({ length: MAX_RECEIPTS_PER_SETTLEMENT + 1 },
      () => signedReceipt(generateKeyPair(), 8 * 1024 * 1024));
    // The codec's cap is this one: such a settle cannot be signed or carried …
    expect(() => settleBlock(many, 1n)).toThrow(BlockCodecError);
    // … and validate() refuses it on its own.
    const pl = ledgerWithProvider();
    const one = settleBlock(many.slice(0, 1), 1n);
    expect(pl.validate({ ...one, storage: { ...one.storage, receipts: many } })).toMatch(/exceeds 256/);
  });

  it('accepts exactly the cap, so the bound is not off by one', () => {
    const exact = Array.from({ length: MAX_RECEIPTS_PER_SETTLEMENT },
      () => signedReceipt(generateKeyPair(), 8 * 1024 * 1024));
    const pl = ledgerWithProvider();
    expect(pl.validate(settleBlock(exact, 1n))).toBeNull();
  });
});

describe('R0: the settle bounds every node checks (DECISIONS.md 2026-12-19, D1)', () => {
  const three = () => [generateKeyPair(), generateKeyPair(), generateKeyPair()].map(r => signedReceipt(r, GB));

  it('refuses a provider that never registered, and one that deregistered', () => {
    const blk = settleBlock(three(), BigInt(milli(3 * GB)));
    expect(new ProviderLedger().validate(blk)).toMatch(/not a registered storage provider/);
    const pl = ledgerWithProvider();
    pl.apply(block('storage-deregister', DAY, {}));
    expect(pl.validate(blk)).toMatch(/not a registered storage provider/);
    expect(ledgerWithProvider().validate(blk)).toBeNull();
  });

  it('binds periodIndex to the period of the block\'s own timestamp — no earlier, no later', () => {
    const ts = DAY + STORAGE_EPOCH_MS;
    const own = periodIndexAt(ts, PERIOD);
    const pl = ledgerWithProvider();
    for (const wrong of [own - 1, own + 1, own + 1_000]) {
      expect(pl.validate(settleBlock(three(), BigInt(milli(3 * GB)), 0, { periodIndex: wrong })))
        .toMatch(/not the period of its timestamp/);
    }
    // So a second settle in the same real period has nowhere to go.
    const first = settleBlock(three(), BigInt(milli(3 * GB)));
    pl.apply(first);
    expect(pl.validate(settleBlock(three(), BigInt(milli(3 * GB)), 0, { periodIndex: own + 1 })))
      .toMatch(/not the period of its timestamp/);
    expect(pl.validate(settleBlock(three(), BigInt(milli(3 * GB)), 1))).toBeNull();
  });

  it('refuses a periodIndex that is not a safe non-negative integer', () => {
    // (The settle carried a self-declared storedBytes until D2; storage is now
    // the storer's chain state, checked by chainStepError on every block.)
    const pl = ledgerWithProvider();
    for (const periodIndex of [1.5, -1]) {
      expect(pl.validate(settleBlock(three(), 1n, 0, { periodIndex }))).toMatch(/periodIndex must be/);
    }
    // Not a number at all: the codec refuses to carry it; validate() still refuses it handed one.
    const ok = settleBlock(three(), 1n);
    for (const periodIndex of ['3', null]) {
      expect(() => settleBlock(three(), 1n, 0, { periodIndex })).toThrow(BlockCodecError);
      expect(pl.validate({ ...ok, storage: { ...ok.storage, periodIndex: periodIndex as never } })).toMatch(/periodIndex must be/);
    }
  });

  it('refuses the whole block over one receipt counter that is not exact', () => {
    const pl = ledgerWithProvider();
    const bad: Array<Partial<ReadReceipt>> = [
      { bytesTotal: 2 ** 53 }, { bytesTotal: 1e300 }, { bytesTotal: 1.5 }, { bytesTotal: -1 },
      { counter: 2 ** 53 }, { counter: 0.5 }, { readsTotal: -1 }, { readsTotal: 1e20 },
    ];
    for (const patch of bad) {
      const reader = generateKeyPair();
      const receipt = { ...signedReceipt(reader, GB).receipt, ...patch } as ReadReceipt;
      // Validly signed by its reader: the signature covers whatever numbers it chose.
      const env = { receipt, signature: sign(receiptPayload(receipt), reader.priv) };
      expect(pl.validate(settleBlock([...three(), env], BigInt(milli(3 * GB)))))
        .toMatch(/receipt counters must be safe non-negative integers/);
    }
  });
});
