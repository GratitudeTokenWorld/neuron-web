import { describe, it, expect, afterEach, vi } from 'vitest';
import { EngineLedger } from './engine-ledger.js';
import { generateKeyPair, sign } from '../engine/core/keys.js';
import { createAttestation } from '../engine/core/attestation.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { ReaderReceiptBook, receiptPayload, type SignedReceipt } from '../engine/content/read-receipts.js';
import { readCredit, DEFAULT_TAPER } from '../engine/content/read-credit.js';
import { settlementPeriodMs, periodIndexAt } from '../engine/content/storage-settlement.js';
import { STORAGE_EPOCH_MS } from '../engine/content/provider-ledger.js';

/**
 * The round trip, end to end: readers read, sign receipts, the provider settles
 * them into a minted payout, and a node that saw none of it accepts the block.
 *
 * This is the test that closes "zero callers". Every previous piece was
 * verified in isolation — the receipt shape, the credit derivation, the
 * validation rule — while nothing actually produced a receipt or turned one
 * into money. If this passes, the path exists.
 */

const attester = generateKeyPair();

async function openProvider(ledger: EngineLedger, keys: ReturnType<typeof generateKeyPair>, name: string) {
  const nullifier = `nid-${name}`;
  await ledger.openAccount(keys.pub, keys, {
    nullifier,
    attestations: [createAttestation('personhood', deriveCommitment(nullifier, keys.pub), attester)],
  });
  await ledger.createStorageRegister(keys.pub, 100, keys, `dev-${name}`);
}

/** A reader that has fetched `reads` blocks of `bytes` each from `provider`. */
function readerAttesting(provider: string, reads: number, bytes: number) {
  const keys = generateKeyPair();
  const book = new ReaderReceiptBook(keys.pub);
  let last = null as ReturnType<ReaderReceiptBook['record']>;
  for (let i = 1; i <= reads; i++) {
    // Each read is of a DIFFERENT file, so the per-file taper credits each in
    // full — which is what honest breadth looks like.
    const credited = Math.round(bytes * readCredit(1, DEFAULT_TAPER));
    last = book.record({ provider, creditedBytes: credited, latencyMs: 50 });
  }
  const envelope: SignedReceipt = { receipt: last!, signature: sign(receiptPayload(last!), keys.priv) };
  return { keys, envelope };
}

/**
 * Milli-UNIT for a number of bytes served, at the decided rate of 1 UNIT per
 * GB. Bytes are not currency; conflating them minted six orders of magnitude
 * too much and every test agreed with it.
 */
const milliUnitFor = (bytes: number) => Math.floor((bytes * 1_000) / (1024 ** 3));

/** A settle must name the period of its own timestamp (R0), so it is the clock's. */
const PERIOD = settlementPeriodMs(STORAGE_EPOCH_MS);
const nowPeriod = () => periodIndexAt(Date.now(), PERIOD);
afterEach(() => { vi.useRealTimers(); });

describe('readers attest, the provider settles, a stranger validates', () => {
  it('mints exactly what the receipts support', async () => {
    const ledger = new EngineLedger('testnet');
    const provider = generateKeyPair();
    await openProvider(ledger, provider, 'provider');

    const readers = [
      readerAttesting(provider.pub, 4, 1_000_000),
      readerAttesting(provider.pub, 3, 1_000_000),
      readerAttesting(provider.pub, 5, 1_000_000),
    ];
    const envelopes = readers.map(r => r.envelope);

    const settled = await ledger.createStorageSettle(provider.pub, provider, envelopes, nowPeriod());
    expect(settled.error).toBeUndefined();
    expect(settled.block).toBeDefined();

    // 4 + 3 + 5 reads of 1 MB, each credited in full.
    // 12 MB served, minted at the NETWORK RATE rather than one-milli-UNIT-per-
    // byte. Asserted through the rate, not as a magic number: this test passed
    // for weeks against an amount that was ~1,073,741x too large, because the
    // expectation carried the same unit error as the code
    // (docs/DECISIONS.md -> D7).
    expect(Number(settled.block!.amount)).toBe(milliUnitFor(12 * 1_000_000));
    expect(Number(settled.block!.amount)).toBe(11);

    // A node that has never seen any of these receipts accepts the block and
    // derives the same balance — the property the earlier version did not have.
    const stranger = new EngineLedger('testnet');
    for (const block of ledger.getAccountChain(provider.pub)) {
      expect(stranger.addBlock(block).success).toBe(true);
    }
    expect(stranger.getAccountBalance(provider.pub))
      .toBe(ledger.getAccountBalance(provider.pub));
  });

  it('refuses to issue a settlement it knows a peer would reject', async () => {
    // Issuance derives the amount with the validator's own function, so an
    // unpayable set cannot become a block at all.
    const ledger = new EngineLedger('testnet');
    const provider = generateKeyPair();
    await openProvider(ledger, provider, 'lonely');

    // Two readers — below the distinct-reader floor.
    const envelopes = [
      readerAttesting(provider.pub, 5, 1_000_000).envelope,
      readerAttesting(provider.pub, 5, 1_000_000).envelope,
    ];
    const settled = await ledger.createStorageSettle(provider.pub, provider, envelopes, nowPeriod());
    expect(settled.block).toBeUndefined();
    expect(settled.error).toMatch(/Nothing payable/);
  });

  it('pays only the delta on the next period', async () => {
    const ledger = new EngineLedger('testnet');
    const provider = generateKeyPair();
    await openProvider(ledger, provider, 'growing');

    // Three readers, each with one receipt of 3 MB.
    const books = [0, 1, 2].map(() => {
      const keys = generateKeyPair();
      return { keys, book: new ReaderReceiptBook(keys.pub) };
    });
    const sign1 = books.map(({ keys, book }) => {
      const r = book.record({ provider: provider.pub, creditedBytes: 3_000_000, latencyMs: 10 })!;
      return { receipt: r, signature: sign(receiptPayload(r), keys.priv) };
    });
    const first = await ledger.createStorageSettle(provider.pub, provider, sign1, nowPeriod());
    expect(Number(first.block!.amount)).toBe(milliUnitFor(9 * 1_000_000));

    // Each reads another 1 MB: the cumulative total is 4 MB, the DELTA is 1 MB.
    const sign2 = books.map(({ keys, book }) => {
      const r = book.record({ provider: provider.pub, creditedBytes: 1_000_000, latencyMs: 10 })!;
      return { receipt: r, signature: sign(receiptPayload(r), keys.priv) };
    });
    vi.useFakeTimers({ now: Date.now() + PERIOD, toFake: ['Date'] });
    const second = await ledger.createStorageSettle(provider.pub, provider, sign2, nowPeriod());
    expect(Number(second.block!.amount)).toBe(milliUnitFor(3 * 1_000_000));

    // And the stranger still agrees about the balance after both.
    const stranger = new EngineLedger('testnet');
    for (const block of ledger.getAccountChain(provider.pub)) {
      expect(stranger.addBlock(block).success).toBe(true);
    }
    expect(stranger.getAccountBalance(provider.pub)).toBe(ledger.getAccountBalance(provider.pub));
  });

  it('cannot settle the same period twice', async () => {
    const ledger = new EngineLedger('testnet');
    const provider = generateKeyPair();
    await openProvider(ledger, provider, 'replayer');
    const envelopes = [0, 1, 2].map(() => readerAttesting(provider.pub, 2, 1_000_000).envelope);

    expect((await ledger.createStorageSettle(provider.pub, provider, envelopes, nowPeriod())).error).toBeUndefined();
    const replay = await ledger.createStorageSettle(provider.pub, provider, envelopes, nowPeriod());
    // Same receipts, same period: the baselines already moved past them.
    expect(replay.block).toBeUndefined();
  });

  it('refuses to issue a settle that names another period than its own timestamp\'s (R0)', async () => {
    const ledger = new EngineLedger('testnet');
    const provider = generateKeyPair();
    await openProvider(ledger, provider, 'misdated');
    const envelopes = [0, 1, 2].map(() => readerAttesting(provider.pub, 2, 1_000_000).envelope);
    const head = ledger.getAccountHead(provider.pub)!;
    const r = await ledger.createStorageSettle(provider.pub, provider, envelopes, nowPeriod() + 1);
    expect(r.error).toMatch(/not the period of its timestamp/);
    // Nothing was signed: the chain and its accumulator are where they were.
    expect(ledger.getAccountHead(provider.pub)!.hash).toBe(head.hash);
    expect((await ledger.createStorageSettle(provider.pub, provider, envelopes, nowPeriod())).error).toBeUndefined();
    const stranger = new EngineLedger('testnet');
    for (const block of ledger.getAccountChain(provider.pub)) expect(stranger.addBlock(block).success).toBe(true);
  });
});
