/**
 * The storage economy as seen from one node: read receipts it signs as a
 * READER (with the per-file taper), receipts it accepts as a PROVIDER, and the
 * settlement that turns the latter into a `storage-settle` block
 * (`content/read-receipts.ts`, `content/storage-settlement.ts`).
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { SmokeStore } from '../smoke-store';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import {
  ReaderReceiptBook, ReceiptLedger, receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT, resumeEvidence, isRegressionRefusal,
  type SignedReceipt,
} from '../../engine/content/read-receipts';
import { readCredit, DEFAULT_TAPER, readCreditWindowMs } from '../../engine/content/read-credit';
import {
  settlementDue, settlementPeriodMs, publishRecordRoot, serviceRecordRoot, STORE_SERVE_RATIO,
  storedBytesOf, MIN_SETTLE_BYTES,
} from '../../engine/content/storage-settlement';

export interface EconomyDeps {
  localKeys: Map<string, KeyPair>;
  ledger: Pick<EngineLedger, 'storageProviders' | 'providerLedger' | 'getAccountChain' | 'createStorageSettle'>;
  store: Pick<SmokeStore, 'lastServedBy' | 'sendReadReceipt'>;
  /** Which registered provider is behind a smoke address. */
  providerBySmokeAddr: (addr: string) => string | undefined;
  /** This node's own published files, for the publish record. */
  ownFileRecords: () => Array<{ cid: string; sizeBytes: number }>;
}

export class ReadEconomy {
  /** What this node has read from each provider — one book per local account (the reader signs). */
  private readonly readerBooks = new Map<string, ReaderReceiptBook>();

  /**
   * Reads of each CID in the CURRENT credit window (`readCreditWindowMs`), for
   * the per-file taper. Windowed, not lifetime — a lifetime count pinned credit
   * at zero forever — and dropped wholesale on roll, which is also its remover
   * (ARCHITECTURE.md §1.1).
   */
  private readsPerCid = new Map<string, number>();
  /** Start of the window `readsPerCid` counts within. */
  private readWindowStartedAt = Date.now();

  /**
   * Receipts OTHERS have handed us, waiting to be settled. Verified on arrival,
   * so nothing unsigned is stored; bounded by distinct readers, not reads.
   */
  private readonly inboundReceipts = new ReceiptLedger();
  private readonly pendingEnvelopes = new Map<string, SignedReceipt>();

  constructor(private readonly deps: EconomyDeps) {}

  /**
   * Start a fresh per-file credit window once the old one has elapsed. The map
   * is dropped, not decayed: "one paid read per file per window" allows no
   * residue, and dropping is its remover (SCREENING.md §1).
   */
  rollReadWindow(now: number = Date.now()): void {
    const windowMs = readCreditWindowMs(settlementPeriodMs(STORAGE_EPOCH_MS), STORE_SERVE_RATIO);
    if (now - this.readWindowStartedAt < windowMs) return;
    if (this.readsPerCid.size > 0) {
      console.log(`[StorageManager] read-credit window rolled; cleared ${this.readsPerCid.size} CID counter(s)`);
    }
    this.readsPerCid = new Map();
    this.readWindowStartedAt = now;
  }

  /**
   * Sign a read receipt for the registered provider that just served us. The
   * per-file taper is applied HERE, by the reader — the only party that knows
   * how often it fetched this file (`content/read-credit.ts`).
   */
  async creditServingPeer(cid: string, bytes: number, latencyMs: number): Promise<void> {
    const { store, localKeys, ledger } = this.deps;
    const peer = store.lastServedBy;
    if (!peer) return;                              // served from our own disk
    const provider = this.deps.providerBySmokeAddr(peer);
    if (!provider) return;                          // not a registered provider
    // A read is the cheapest custody proof — it happened anyway, and the bytes
    // hashed to the CID or `retrieve` would have thrown.
    ledger.providerLedger.liveness.record(provider, true);

    this.rollReadWindow();
    const nth = (this.readsPerCid.get(cid) ?? 0) + 1;
    this.readsPerCid.set(cid, nth);
    const credited = Math.round(bytes * readCredit(nth, DEFAULT_TAPER));
    if (credited <= 0) return;                      // tapered out — nothing owed

    for (const [pub, keys] of localKeys) {
      if (pub === provider) continue;               // never vouch for ourselves
      let book = this.readerBooks.get(pub);
      if (!book) { book = new ReaderReceiptBook(pub); this.readerBooks.set(pub, book); }
      const receipt = book.record({ provider, creditedBytes: credited, latencyMs });
      if (!receipt) continue;
      const send = (r: typeof receipt) => store.sendReadReceipt(peer, {
        receipt: r, signature: signStorageMsg(receiptPayload(r), keys),
      } satisfies SignedReceipt).catch(err => {
        // Say why (SCREENING.md §2).
        console.warn(`[StorageManager] read receipt to ${peer.slice(0, 12)}… not delivered:`,
          err instanceof Error ? err.message : String(err));
        return undefined;
      });
      const reply = await send(receipt);
      // The provider holds a higher receipt of OURS (we swept or reloaded):
      // resume from it, after checking it is our own signature, and re-send once.
      let resumed: typeof receipt | null = null;
      const evidence = (reply as { resume?: unknown } | undefined)?.resume;
      for (const env of Array.isArray(evidence) ? evidence.slice(0, 2) as SignedReceipt[] : []) {
        const r = env?.receipt;
        if (!r || r.reader !== pub || r.provider !== provider || typeof env.signature !== 'string') continue;
        if (!verifyStorageMsg(env.signature, receiptPayload(r), pub)) continue;
        resumed = book.resume(r) ?? resumed;
      }
      if (resumed) await send(resumed);
      break;                                        // one reader identity is enough
    }
  }

  /**
   * A reader handed us a receipt: verify now (nothing unsigned is held), keep it
   * if it supersedes. If it regresses below what we hold, return the reader's own
   * higher receipts so it can resume (`resumeEvidence`) rather than stall.
   */
  acceptReadReceipt(raw: unknown): { resume: SignedReceipt[] } | undefined {
    const { localKeys, ledger } = this.deps;
    const env = raw as SignedReceipt | undefined;
    if (!env?.receipt || typeof env.signature !== 'string') return undefined;
    const err = this.inboundReceipts.record(env.receipt, r =>
      verifyStorageMsg(env.signature, receiptPayload(r), r.reader));
    if (err) console.warn(`[StorageManager] read receipt refused: ${err}`);
    else this.pendingEnvelopes.set(`${env.receipt.reader}`, env);

    const { reader, provider } = env.receipt;
    if (!localKeys.has(provider)) return undefined;
    const baseline = ledger.providerLedger.settledFor(provider).get(reader) ?? 0;
    const candidates: SignedReceipt[] = [];
    const pending = this.pendingEnvelopes.get(reader);
    if (pending && pending !== env) candidates.push(pending);
    // Settled receipts live in our own settle blocks — O(own chain), and only
    // walked when a receipt has actually regressed.
    if (isRegressionRefusal(err) || (!err && env.receipt.bytesTotal < baseline)) {
      for (const b of ledger.getAccountChain(provider)) {
        if (b.type !== 'storage-settle') continue;
        for (const s of b.storage?.receipts ?? []) {
          if (s.receipt.reader === reader) candidates.push({ receipt: s.receipt, signature: s.signature });
        }
      }
    }
    const resume = resumeEvidence({ received: env.receipt, refusal: err, baseline, candidates });
    return resume.length > 0 ? { resume } : undefined;
  }

  /**
   * Receipts for the next settlement, newest per reader, capped at
   * `MAX_RECEIPTS_PER_SETTLEMENT` (the rest roll over — baselines move only on settlement).
   */
  settlementReceipts(): SignedReceipt[] {
    return [...this.pendingEnvelopes.values()].slice(0, MAX_RECEIPTS_PER_SETTLEMENT);
  }

  /**
   * Settle, if this account's slot has come round and enough is owed. Rides the
   * spot-check timer, which already scales with population and jitters.
   */
  async settleIfDue(): Promise<void> {
    const { localKeys, ledger } = this.deps;
    const now = Date.now();
    const periodMs = settlementPeriodMs(STORAGE_EPOCH_MS);

    for (const [pub, keys] of localKeys) {
      const provider = ledger.storageProviders.get(pub);
      if (!provider || provider.capacityGB === 0) continue;

      const envelopes = this.settlementReceipts();
      if (envelopes.length === 0) continue;
      const pendingBytes = this.inboundReceipts.earnings(pub).payableBytes;

      const due = settlementDue({
        accountId: pub, now, periodMs,
        lastSettledPeriod: provider.lastSettledPeriod ?? -1,
        pendingBytes,
      });
      if (!due.due) continue;

      // Roots committing to off-chain records (what we store, what we served),
      // so the block stays one block whatever they contain.
      const own = this.deps.ownFileRecords();
      const roots = {
        publishRoot: publishRecordRoot(own),
        serviceRoot: serviceRecordRoot(ledger.providerLedger.settledFor(pub)),
        // What the settlement burns — from the same records publishRoot commits
        // to, so a validator re-derives the signed figure.
        storedBytes: storedBytesOf(own),
      };

      const res = await ledger.createStorageSettle(pub, keys, envelopes, due.periodIndex, roots);
      if (res.error) {
        // Say why (SCREENING.md §2).
        console.warn(`[StorageManager] settlement for ${pub.slice(0, 12)}… refused: ${res.error}`);
        continue;
      }
      console.log(`[StorageManager] Settled period ${due.periodIndex} for ${pub.slice(0, 12)}…: `
        + `${envelopes.length} reader receipt(s), +${res.block?.amount ?? 0n}`);
      // Settled receipts have moved the baselines, so the pending set is spent.
      this.pendingEnvelopes.clear();
    }
  }

  /**
   * Receipts: quiet for a whole settlement period AND owing less than a
   * settlement is worth. Anything still payable is kept.
   */
  sweep(now: number): void {
    const period = settlementPeriodMs(STORAGE_EPOCH_MS);
    this.inboundReceipts.sweep(now, period, MIN_SETTLE_BYTES);
    for (const book of this.readerBooks.values()) book.sweep(now, period);
  }
}
