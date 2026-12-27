/**
 * The storage economy as seen from one node: read receipts it signs as a
 * READER (one paid read per file per window), receipts it accepts as a PROVIDER, and the
 * settlement that turns the latter into a `storage-settle` block
 * (`content/read-receipts.ts`, `content/storage-settlement.ts`).
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { SmokeStore } from '../smoke-store';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { gated, type OwnWriteGate } from '../node/own-writes';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import {
  ReaderReceiptBook, ReceiptLedger, receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT, resumeEvidence, isRegressionRefusal,
  creditFromSignedReceipts, type SignedReceipt,
} from '../../engine/content/read-receipts';
import { readCredit, readCreditWindowMs } from '../../engine/content/read-credit';
import {
  settlementDue, settlementPeriodMs, serviceRecordRoot, STORE_SERVE_RATIO, MIN_SETTLE_BYTES,
} from '../../engine/content/storage-settlement';

/**
 * Pending reader receipts held per LOCAL provider account. Four settlements'
 * worth, so a busy provider rolls readers over rather than dropping them; past
 * it, a newcomer must carry more unsettled credit than the cheapest receipt
 * held (`ReadEconomy.acceptReadReceipt`).
 */
export const MAX_PENDING_RECEIPTS_PER_PROVIDER = 4 * MAX_RECEIPTS_PER_SETTLEMENT;

export interface EconomyDeps {
  localKeys: Map<string, KeyPair>;
  ledger: Pick<EngineLedger, 'storageProviders' | 'providerLedger' | 'getAccountChain' | 'createStorageSettle'>;
  store: Pick<SmokeStore, 'sendReadReceipt'>;
  /** Which registered provider PROVED it is behind a smoke address (storage/provider-proof.ts) — never who claims it. */
  providerBySmokeAddr: (addr: string) => string | undefined | Promise<string | undefined>;
  /** A device its own main has revoked (holder-proofs.ts): what it serves earns nothing new. */
  isCut?: (provider: string) => boolean;
  /** A server's rule for its own chain (node/own-writes.ts); none in the browser. */
  ownWriteGate?: () => OwnWriteGate | undefined;
  /** Override `MAX_PENDING_RECEIPTS_PER_PROVIDER` (tests). */
  pendingCapPerProvider?: number;
}

/**
 * What a receipt is worth at settlement: bytes above the chain's settled
 * baseline for its reader — the delta `creditFromSignedReceipts` pays on.
 */
function unsettledCredit(env: SignedReceipt, settled: ReadonlyMap<string, number>): number {
  const total = env.receipt.bytesTotal;
  if (typeof total !== 'number' || !Number.isFinite(total)) return 0;
  return Math.max(0, total - (settled.get(env.receipt.reader) ?? 0));
}

export class ReadEconomy {
  /** What this node has read from each provider — one book per local account (the reader signs). */
  private readonly readerBooks = new Map<string, ReaderReceiptBook>();

  /**
   * Reads of each CID in the CURRENT credit window (`readCreditWindowMs`), for
   * the one-paid-read-per-file rule. Windowed, not lifetime — a lifetime count pinned credit
   * at zero forever — and dropped wholesale on roll, which is also its remover
   * (ARCHITECTURE.md §1.1).
   */
  private readsPerCid = new Map<string, number>();
  /** Start of the window `readsPerCid` counts within. */
  private readWindowStartedAt = Date.now();

  /**
   * Receipts OTHERS have handed us, waiting to be settled. Verified on arrival,
   * so nothing unsigned is stored; bounded by distinct readers, not reads.
   * Only receipts naming a LOCAL provider reach it — nobody else can settle
   * them, and accepting any provider let an outsider choose its keys.
   */
  private readonly inboundReceipts = new ReceiptLedger();
  /**
   * Newest envelope per (local provider → reader). Keyed by provider so one
   * account's settlement spends only its own receipts, and capped per provider
   * with VALUE-ordered eviction: a fresh key costs nothing, so arrival order
   * and reader count are both free to an attacker — 256 throwaway readers used
   * to fill every settlement slot and keep honest receipts out. Removers:
   * settlement (the envelopes it carried), `sweep` (pairs the ledger dropped,
   * accounts no longer local) and the cap (SCREENING.md §1).
   */
  private readonly pending = new Map<string, Map<string, SignedReceipt>>();
  private readonly pendingCap: number;

  constructor(private readonly deps: EconomyDeps) {
    this.pendingCap = Math.max(1, deps.pendingCapPerProvider ?? MAX_PENDING_RECEIPTS_PER_PROVIDER);
  }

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
   * one-paid-read-per-file rule is applied HERE, by the reader — the only party that knows
   * how often it fetched this file (`content/read-credit.ts`).
   *
   * `servedBy` is the peer that served THIS read, passed in by the caller and
   * never read from shared state here — with a shared field, two concurrent
   * reads could credit each other's server.
   */
  async creditServingPeer(cid: string, bytes: number, latencyMs: number, servedBy: string | undefined): Promise<void> {
    const { store, localKeys, ledger } = this.deps;
    const peer = servedBy;
    if (!peer) return;                              // served from our own disk
    const provider = await this.deps.providerBySmokeAddr(peer);
    if (!provider) return;                          // not a registered provider, or it did not prove it
    // Self-serve: this node holds the provider's key (the same account on
    // another device, or a second local account), so reader and provider are
    // one party. No receipt — not even from another local key.
    if (localKeys.has(provider)) return;
    if (this.deps.isCut?.(provider)) return;
    // A read is the cheapest custody proof — it happened anyway, and the bytes
    // hashed to the CID or `retrieve` would have thrown.
    ledger.providerLedger.liveness.record(provider, true);

    this.rollReadWindow();
    const nth = (this.readsPerCid.get(cid) ?? 0) + 1;
    this.readsPerCid.set(cid, nth);
    const credited = Math.round(bytes * readCredit(nth));
    if (credited <= 0) return;                      // a repeat inside the window — nothing owed (#69)

    for (const [pub, keys] of localKeys) {
      if (pub === provider) continue;               // never vouch for ourselves
      let book = this.readerBooks.get(pub);
      if (!book) { book = new ReaderReceiptBook(pub); this.readerBooks.set(pub, book); }
      const receipt = book.record({ provider, creditedBytes: credited, latencyMs });
      if (!receipt) continue;
      console.log(`[StorageManager] read of ${cid.slice(0, 16)}… credited ${provider.slice(0, 12)}…: `
        + `${credited} B (read ${nth} of this file this window; receipt total ${receipt.bytesTotal} B)`);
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
    const { reader, provider } = env.receipt;
    // Only an account on THIS node can settle a receipt, so one naming anyone
    // else is refused before it costs a signature check or a slot.
    if (typeof provider !== 'string' || !localKeys.has(provider)) {
      console.warn(`[StorageManager] read receipt refused: provider ${String(provider).slice(0, 12)}… is not an account on this node`);
      return undefined;
    }

    const settled = ledger.providerLedger.settledFor(provider);
    const baseline = settled.get(reader) ?? 0;
    const bucket = this.pending.get(provider);
    const held = bucket?.get(reader);
    // Verified BEFORE admission, so an unsigned receipt can evict nothing.
    const verified = verifyStorageMsg(env.signature, receiptPayload(env.receipt), reader);

    // A NEW reader at a full bucket must out-value the cheapest receipt held —
    // credit, not arrival order, because fresh keys are free. A reader already
    // held just supersedes its own entry.
    let victim: string | undefined;
    let full = false;
    if (verified && !held && bucket && bucket.size >= this.pendingCap) {
      let cheapest = Infinity;
      for (const [r, e] of bucket) {
        const c = unsettledCredit(e, settled);
        if (c < cheapest) { cheapest = c; victim = r; }
      }
      if (unsettledCredit(env, settled) <= cheapest) { full = true; victim = undefined; }
    }

    const err = full
      ? `${this.pendingCap} receipts already pending for this provider, none worth less than this one`
      : this.inboundReceipts.record(env.receipt, () => verified);
    if (err) console.warn(`[StorageManager] read receipt refused: ${err}`);
    else {
      console.log(`[StorageManager] read receipt from ${reader.slice(0, 12)}… for ${provider.slice(0, 12)}…: `
        + `${env.receipt.bytesTotal} B over ${env.receipt.readsTotal} read(s)`);
      let b = bucket;
      if (!b) this.pending.set(provider, (b = new Map()));
      if (victim !== undefined) b.delete(victim);
      b.set(reader, env);
    }

    const candidates: SignedReceipt[] = [];
    if (held && held !== env) candidates.push(held);
    // Settled receipts live in our own settle blocks — O(own chain), and only
    // walked when a receipt has actually regressed. A capacity refusal is no
    // verdict on the receipt, so it is judged as if accepted.
    if (isRegressionRefusal(err) || ((!err || full) && env.receipt.bytesTotal < baseline)) {
      for (const b of ledger.getAccountChain(provider)) {
        if (b.type !== 'storage-settle') continue;
        for (const s of b.storage?.receipts ?? []) {
          if (s.receipt.reader === reader) candidates.push({ receipt: s.receipt, signature: s.signature });
        }
      }
    }
    const resume = resumeEvidence({ received: env.receipt, refusal: full ? null : err, baseline, candidates });
    return resume.length > 0 ? { resume } : undefined;
  }

  /**
   * `provider`'s receipts for its next settlement: newest per reader, only those
   * still carrying unsettled credit, MOST credit first, capped at
   * `MAX_RECEIPTS_PER_SETTLEMENT` (the rest roll over — baselines move only on
   * settlement). Value order, not arrival order: who arrives first is whoever
   * an attacker chooses.
   */
  settlementReceipts(provider: string): SignedReceipt[] {
    const bucket = this.pending.get(provider);
    if (!bucket) return [];
    const settled = this.deps.ledger.providerLedger.settledFor(provider);
    return [...bucket.values()]
      .map(env => ({ env, credit: unsettledCredit(env, settled) }))
      .filter(e => e.credit > 0)
      .sort((a, b) => b.credit - a.credit)
      .slice(0, MAX_RECEIPTS_PER_SETTLEMENT)
      .map(e => e.env);
  }

  /** Envelopes held for `provider`, credit-bearing or not (tests, display). */
  pendingCount(provider: string): number {
    return this.pending.get(provider)?.size ?? 0;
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

      const envelopes = this.settlementReceipts(pub);
      if (envelopes.length === 0) continue;
      // What THIS block would pay, derived as validators derive it: from the
      // envelopes it carries and the chain's baselines (signatures were checked
      // on arrival). The ledger-wide figure counted readers left out of the
      // block and never moved its baselines, so it could call a settlement due
      // that validation then refused — every tick.
      const pendingBytes = creditFromSignedReceipts({
        provider: pub, receipts: envelopes, verify: () => true,
        settledBytes: ledger.providerLedger.settledFor(pub),
      }).payableBytes;

      const due = settlementDue({
        accountId: pub, now, periodMs,
        lastSettledPeriod: provider.lastSettledPeriod ?? -1,
        pendingBytes,
      });
      if (!due.due) continue;

      // A root committing to the off-chain service record, so the block stays
      // one block whatever it contains. Storage is not charged here (D2).
      const roots = { serviceRoot: serviceRecordRoot(ledger.providerLedger.settledFor(pub)) };

      // Blocks are signed with the ENGINE key; the app keypair is a JWK (key-bridge.ts).
      const res = await gated(this.deps.ownWriteGate?.(), pub,
        () => ledger.createStorageSettle(pub, engineKeysFromAppPrivate(keys.priv), envelopes, due.periodIndex, roots));
      // Not yet (a server's last block is not on its relays): the receipts wait for the next tick.
      if (!res) continue;
      if (res.error) {
        // Say why (SCREENING.md §2).
        console.warn(`[StorageManager] settlement for ${pub.slice(0, 12)}… refused: ${res.error}`);
        continue;
      }
      console.log(`[StorageManager] Settled period ${due.periodIndex} for ${pub.slice(0, 12)}…: `
        + `${envelopes.length} reader receipt(s), +${res.block?.amount ?? 0n}`);
      // The envelopes this block carried moved THIS account's baselines, so they
      // are spent. Only those: other local accounts' receipts, and a newer
      // receipt that arrived while the block was being made, are still owed.
      const bucket = this.pending.get(pub);
      if (bucket) {
        for (const env of envelopes) {
          if (bucket.get(env.receipt.reader) === env) bucket.delete(env.receipt.reader);
        }
        if (bucket.size === 0) this.pending.delete(pub);
      }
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
    // Pending envelopes follow the ledger: a pair it dropped, or an account no
    // longer on this node, has nothing left to settle.
    for (const [provider, bucket] of [...this.pending]) {
      if (!this.deps.localKeys.has(provider)) { this.pending.delete(provider); continue; }
      for (const reader of [...bucket.keys()]) {
        if (!this.inboundReceipts.pair(reader, provider)) bucket.delete(reader);
      }
      if (bucket.size === 0) this.pending.delete(provider);
    }
  }
}
