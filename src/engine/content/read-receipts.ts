/**
 * Paying providers for service that someone ELSE witnessed.
 *
 * Lucian's design (2026-09-21, built 2026-09-22): stop paying for heartbeats,
 * pay for successful reads and writes — especially reads, because a read is
 * what a user actually wanted. Keep a running balance for those two statistics
 * the way a coin balance is kept, and make each update **replace** the value
 * rather than append another block.
 *
 * ## What is wrong with the system this replaces
 *
 * Today a reward is `BASE_RATE × min(storedGB, capacityAtStart) × uptime`, and
 * **both volume terms come from the provider being paid**: `storedBytes` rides
 * in its own heartbeat, `capacityGB` is whatever it declared. `validate` checks
 * the claim against terms computed from that same self-report, so the
 * verification is circular. The on-chain evidence bounds UPTIME — cheap to
 * produce honestly — and bounds nothing about volume (SCREENING.md → 11).
 *
 * The fix is the rule the rest of this subsystem already runs on:
 * **observation replaces testimony.** A provider does not say how much it
 * served. The nodes it served say so, and they are not the ones being paid.
 *
 * ## "Replace, don't append" is a cumulative counter
 *
 * A receipt carries the **running total** of bytes that provider has served
 * that reader, plus a monotone `counter`. Receipt *N* supersedes *N−1*
 * completely, so a thousand reads between two parties collapse to **one**
 * stored record — the newest — and state is `O(distinct counterparties)`
 * instead of `O(interactions)`. An old receipt is not evidence of anything,
 * because a higher one exists. Settlement collapses it again, many receipts
 * into one on-chain transfer, which is why this can be cheaper than ordinary
 * transactions: it is an aggregation layer whose compression ratio is
 * reads ÷ settlements.
 *
 * ## The part that decides whether it is attackable
 *
 * Not the signatures — those are all honest in the attack that matters. It is
 * **who funds the payment**:
 *
 * - If the network **mints** per read, a reader and a provider collude to
 *   fabricate reads and it is free money. No receipt scheme can fix that,
 *   because every receipt in the fraud is correctly signed by a real identity
 *   over a real counter.
 * - If the **publisher pays** for distribution of their own content, collusion
 *   becomes self-dealing: you pay yourself and lose the fee. Readers still read
 *   for free, so Principle 1's access commitment is untouched.
 *
 * This module therefore meters what is OWED by a funded budget; it never mints.
 * Two further defences, because self-dealing is discouraged rather than
 * impossible:
 *
 * - **A per-reader cap.** One counterparty can only ever attest so much per
 *   epoch, so collusion earnings scale with the number of IDENTITIES an
 *   attacker controls, and an identity costs a nullifier — a human.
 * - **A distinct-reader floor.** A provider whose entire income comes from one
 *   reader has not been observed by the network, it has been vouched for by a
 *   friend. Same rule as `MIN_DISTINCT_PROBERS` in calibration, for the same
 *   reason.
 *
 * And one field is deliberately NOT in the formula: **time-to-retrieve**.
 * Lucian asked for it to be signalled, and it is useful — for routing and local
 * reputation, where gaming it buys you more traffic and therefore costs you
 * bandwidth. It is self-reported and unverifiable, so it must never meter a
 * payout. Carrying it in the receipt while excluding it from `owed` is the
 * whole distinction.
 */

/**
 * The heartbeat does NOT go away — it stops being the payment meter.
 *
 * Two jobs were conflated. The heartbeat answers "is this provider still
 * holding the bytes?", which is custody and still gates the lease. Receipts
 * answer "did it actually serve anyone?", which is service and is what gets
 * paid. Keeping the first and moving the second is the minimum change that
 * removes the circular verification.
 */
export const HEARTBEAT_IS_LEASE_NOT_PAYMENT = true;

/**
 * **There is no flat per-pair byte cap.** Removed 2026-09-22 (Lucian's call),
 * after three attempts to pick the right number established that no number is
 * right.
 *
 * ## Why it kept failing
 *
 * A flat ceiling of C silently asserts that every reader's month spreads over
 * at least `monthlyBytes / C` providers — a claim about network topology
 * hidden inside a constant. Measured (`sim/reader-concentration.ts`): under
 * Zipf provider selection, which is what real selection looks like because a
 * provider holding more content is chosen more often, a 1 GB ceiling left
 * **39–50% of honest service unpaid**, and it was regressive — the provider
 * that served over 10% of a reader's month was credited under 3% of it.
 * At 128 MB an honest single pass over a 10,000-file catalogue kept 1.3%.
 *
 * ## What bounds it now
 *
 * Two mechanisms, each bounding something a flat number could not:
 *
 * 1. **The credit window prices self-dealing out** (`read-credit.ts` →
 *    `readCreditWindowMs`). A file pays once per window, so an attacker who
 *    publishes content and fakes reads of it mints `storedBytes` per window
 *    while burning `storedBytes × STORE_SERVE_RATIO` per period. Profitable
 *    only if `windowsPerPeriod > STORE_SERVE_RATIO`, which the derived window
 *    forbids by construction — measured at −590 GB per period for a 100 GB
 *    attacker.
 * 2. **Custody sampling bounds replica farming** (`custody-sampling.ts`).
 *    Holding replicas costs no burn, so the ceiling there is
 *    `heldBytes × windows` — and `heldBytes` cannot be inflated, because every
 *    file claimed must survive challenges drawn from a seed the provider does
 *    not control (`f^k`, compounding over the lease).
 *
 * Both bounds are **derived from something the attacker must actually pay
 * for** — burn, or stored bytes that answer challenges. That is the property
 * a chosen constant never had.
 *
 * `perReaderCap` remains a parameter so a caller may supply a ceiling derived
 * from committed catalogue size once the held-set root exists
 * (`sim/reader-concentration.ts` → `derivedCeiling`). It defaults to unbounded:
 * an undefended default would quietly reintroduce the shape just removed.
 */
export const NO_FLAT_PER_PAIR_CAP = Number.POSITIVE_INFINITY;

/**
 * Distinct readers a provider needs before any of it is payable.
 *
 * Three, matching `MIN_DISTINCT_PROBERS`. Below it the provider has a
 * testimonial, not an observation.
 */
export const MIN_DISTINCT_READERS = 3;

/**
 * Receipts one settlement block may carry.
 *
 * The bound on block size, and therefore on what a settlement costs every node
 * that holds the shard. Readers that do not fit are not lost — their baselines
 * only move when they are actually settled, so they roll into the next period.
 *
 * 256 at ~200 bytes each is a ~50 KB block: large for a block, trivial for
 * something written once a month, and it still covers far more counterparties
 * than a typical provider has.
 */
export const MAX_RECEIPTS_PER_SETTLEMENT = 256;

export interface ReadReceipt {
  /** Who observed the service. Never the party being paid. */
  reader: string;
  /** Who served. */
  provider: string;
  /**
   * Monotone per (reader, provider). Strictly increasing, so an old receipt
   * replayed later is detectable without storing history.
   */
  counter: number;
  /** CUMULATIVE bytes this provider has served this reader — also monotone. */
  bytesTotal: number;
  /** Cumulative successful reads, for display and routing. Not paid on. */
  readsTotal: number;
  /**
   * Observed retrieval time, milliseconds, for the most recent read.
   *
   * Signalled because Lucian asked for it and because routing wants it.
   * **Never** an input to `owed` — it is self-reported by the reader and
   * unverifiable by anyone else.
   */
  lastLatencyMs: number;
  ts: number;
}

export type ReceiptVerifier = (r: ReadReceipt) => boolean;

export interface ProviderEarnings {
  provider: string;
  /** Bytes attested since the last settlement, after caps. */
  payableBytes: number;
  /** Bytes attested before caps — the difference is what was refused. */
  attestedBytes: number;
  distinctReaders: number;
  /** False when the distinct-reader floor is not met. */
  payable: boolean;
  reason: string;
}

interface PairState {
  counter: number;
  bytesTotal: number;
  readsTotal: number;
  /** `bytesTotal` as of the last settlement — the baseline owed is measured from. */
  settledBytes: number;
  lastSeen: number;
}

/**
 * The newest receipt per (reader, provider) pair, and nothing else.
 *
 * Bounded by distinct counterparties, not by interactions, and `sweep` removes
 * pairs that have gone quiet — every keyed structure that outlives a request
 * names what removes an entry (SCREENING.md → 1).
 */
export class ReceiptLedger {
  private readonly pairs = new Map<string, PairState>();

  private key(reader: string, provider: string): string {
    return `${reader} ${provider}`;
  }

  /**
   * Accept a receipt if it supersedes what we hold. Returns why not, or null.
   *
   * Every rejection says why: a silent return here is indistinguishable from a
   * receipt that never arrived (SCREENING.md → 2).
   */
  record(r: ReadReceipt, verify: ReceiptVerifier): string | null {
    // A provider attesting its own service is the exact defect this replaces.
    if (r.reader === r.provider) return 'self-attested: reader and provider are the same account';
    if (!(r.counter > 0)) return 'counter must be positive';
    if (!(r.bytesTotal >= 0) || !Number.isFinite(r.bytesTotal)) return 'bytesTotal must be a finite, non-negative number';
    if (!verify(r)) return 'signature does not verify for the reader';

    const k = this.key(r.reader, r.provider);
    const prev = this.pairs.get(k);
    if (prev) {
      // Replay and regression are the same check: the counter must advance.
      if (r.counter <= prev.counter) return `stale receipt: counter ${r.counter} <= ${prev.counter}`;
      // Cumulative totals may never go backwards, or a reader could settle a
      // large figure and then reduce it.
      if (r.bytesTotal < prev.bytesTotal) return 'bytesTotal went backwards';
      if (r.readsTotal < prev.readsTotal) return 'readsTotal went backwards';
    }

    this.pairs.set(k, {
      counter: r.counter,
      bytesTotal: r.bytesTotal,
      readsTotal: r.readsTotal,
      settledBytes: prev?.settledBytes ?? 0,
      lastSeen: r.ts,
    });
    return null;
  }

  /**
   * What a provider has earned since its last settlement.
   *
   * The provider's own reports appear nowhere in this calculation. That is the
   * entire point.
   */
  earnings(provider: string, opts?: {
    perReaderCap?: number;
    minDistinctReaders?: number;
  }): ProviderEarnings {
    const cap = opts?.perReaderCap ?? NO_FLAT_PER_PAIR_CAP;
    const floor = opts?.minDistinctReaders ?? MIN_DISTINCT_READERS;

    let attested = 0;
    let payableBytes = 0;
    let readers = 0;
    for (const [k, st] of this.pairs) {
      if (!k.endsWith(` ${provider}`)) continue;
      const delta = Math.max(0, st.bytesTotal - st.settledBytes);
      if (delta === 0) continue;
      readers++;
      attested += delta;
      // No flat clamp by default (see NO_FLAT_PER_PAIR_CAP). A caller may
      // still pass a ceiling derived from committed catalogue size.
      payableBytes += Math.min(delta, cap);
    }

    const payable = readers >= floor && payableBytes > 0;
    return {
      provider,
      payableBytes: payable ? payableBytes : 0,
      attestedBytes: attested,
      distinctReaders: readers,
      payable,
      reason: readers === 0
        ? 'no unsettled receipts'
        : readers < floor
          ? `only ${readers} distinct reader(s); needs ${floor} — a testimonial, not an observation`
          : `payable on ${payableBytes} byte(s) attested by ${readers} reader(s)`,
    };
  }

  /**
   * Mark everything currently attested for this provider as settled.
   *
   * Moves each pair's baseline up to its current total, so the same bytes can
   * never be claimed twice — the ledger keeps one number per pair, not a
   * history of settlements.
   */
  settle(provider: string): number {
    const e = this.earnings(provider);
    if (!e.payable) return 0;
    for (const [k, st] of this.pairs) {
      if (!k.endsWith(` ${provider}`)) continue;
      st.settledBytes = st.bytesTotal;
    }
    return e.payableBytes;
  }

  /**
   * Drop pairs that have gone quiet.
   *
   * Originally this kept anything still owed, on the reasoning that dropping an
   * unsettled pair destroys a provider's earnings. The sustained-load harness
   * showed what that costs: a provider serving 3,794 distinct readers over a
   * month held 3,794 records and never released one, because every pair was
   * owed something. The structure was `O(readers ever served)` — unbounded in
   * exactly the fan-in direction the invariant cares about — and settlement
   * cannot drain it, since a block carries at most
   * `MAX_RECEIPTS_PER_SETTLEMENT` and a period only settles once.
   *
   * So a quiet pair is kept only while it owes enough to be worth a record.
   * `minOwedBytes` is the same judgement the minimum-claim threshold makes:
   * below it, the amount is not worth writing a block for, so it is not worth
   * holding a record for either. Keeping one forever to eventually pay someone
   * a rounding error is the worse trade.
   */
  sweep(now: number, ttlMs: number, minOwedBytes = 0): number {
    let removed = 0;
    for (const [k, st] of [...this.pairs]) {
      if (now - st.lastSeen <= ttlMs) continue;
      const owed = st.bytesTotal - st.settledBytes;
      if (owed > minOwedBytes) continue;   // worth keeping — still a real debt
      this.pairs.delete(k);
      removed++;
    }
    return removed;
  }

  /** Distinct counterparty pairs held — the state this design bounds. */
  size(): number {
    return this.pairs.size;
  }

  /** The newest totals for a pair, for display. */
  pair(reader: string, provider: string): { bytesTotal: number; readsTotal: number } | undefined {
    const st = this.pairs.get(this.key(reader, provider));
    return st ? { bytesTotal: st.bytesTotal, readsTotal: st.readsTotal } : undefined;
  }
}

/**
 * What a colluding provider can earn, now that there is no flat cap.
 *
 * Stated as a function rather than a reassurance: the defence is not that
 * collusion is impossible, it is that it is **priced**. Two costs, and the
 * second is the one the flat cap used to stand in for badly:
 *
 * - **Each fake reader costs a nullifier** — an attested human, and
 *   `MIN_DISTINCT_READERS` sets how many are needed before anything is payable
 *   at all.
 * - **Each claimable byte costs stored bytes.** A read pays once per file per
 *   window, so a pair can claim at most the provider's whole catalogue per
 *   window — and the catalogue must genuinely be held, because sampled custody
 *   challenges are drawn from a seed the provider does not choose.
 *
 * **Identities still multiply, and that is stated rather than hidden.**
 * Cache-gating stops an honest reader being billed twice for a file the mesh
 * already had, but it cannot stop a colluding reader claiming a direct read it
 * never made. So `n` colluding humans are worth `n` catalogue-passes per
 * window. What has changed is the *shape*: the bound now scales with content
 * the attacker must really store and really answer for, instead of with a
 * number someone picked.
 */
export function collusionCeilingBytes(args: {
  identities: number;
  /** Bytes of distinct content the provider demonstrably holds. */
  heldBytes: number;
  /** Credit windows inside the settlement period. */
  windowsPerPeriod: number;
}): number {
  return args.identities * args.heldBytes * args.windowsPerPeriod;
}

// ── Signed envelope: what actually travels ───────────────────────────────────

/**
 * A receipt plus the reader's signature over it.
 *
 * The envelope exists because of where validation happens. A settling provider
 * puts these IN its settlement block, and every peer re-derives the payout from
 * them — so each one has to carry its own proof of authorship. Nothing about
 * the payout may depend on state a particular node happens to hold, which is
 * the mistake that stranded chains the first time this was wired.
 */
export interface SignedReceipt {
  receipt: ReadReceipt;
  /** Signature by `receipt.reader` over `receiptPayload(receipt)`. */
  signature: string;
}

/**
 * The exact bytes a reader signs.
 *
 * Built from the record's fields in a fixed order, never from anything the
 * message carries alongside — a verifier that signs over attacker-supplied
 * bytes proves nothing about the fields it then reads (SCREENING.md → 3). The
 * unverifiable `lastLatencyMs` is deliberately INCLUDED so it cannot be altered
 * in flight, while still being excluded from every payout calculation.
 */
export function receiptPayload(r: ReadReceipt): string {
  return [
    'receipt-v1',
    r.reader,
    r.provider,
    String(r.counter),
    String(r.bytesTotal),
    String(r.readsTotal),
    String(r.lastLatencyMs),
    String(r.ts),
  ].join('|');
}

/**
 * Re-derive what a set of signed receipts supports, from the receipts ALONE.
 *
 * This is the function a validating peer runs. It holds no ledger, trusts no
 * local history, and reaches the same number as every other node given the same
 * block — which is the property that makes settlement safe to validate.
 *
 * `settledBytes` is the baseline the provider's PREVIOUS settlement established,
 * taken from the chain rather than from the claimant.
 */
export function creditFromSignedReceipts(args: {
  provider: string;
  receipts: readonly SignedReceipt[];
  verify: (payload: string, signature: string, reader: string) => boolean;
  /** Previously settled cumulative bytes, per reader. */
  settledBytes: ReadonlyMap<string, number>;
  perReaderCap?: number;
  minDistinctReaders?: number;
  /** Collapses sub-account keys to their human (core/sub-accounts.ts). */
  rootOf?: (id: string) => string;
}): { payableBytes: number; distinctReaders: number; reason: string } {
  const cap = args.perReaderCap ?? NO_FLAT_PER_PAIR_CAP;
  const floor = args.minDistinctReaders ?? MIN_DISTINCT_READERS;
  const rootOf = args.rootOf ?? ((id: string) => id);

  // Per HUMAN, not per key: three devices of one person are one reader.
  const byHuman = new Map<string, number>();
  const seenPairs = new Set<string>();

  for (const env of args.receipts) {
    const r = env.receipt;
    if (r.provider !== args.provider) continue;
    if (r.reader === r.provider) continue;                 // self-attestation
    if (!args.verify(receiptPayload(r), env.signature, r.reader)) continue;
    // One receipt per reader per settlement: a duplicate pair would otherwise
    // let the same delta be counted twice inside one block.
    const pair = `${r.reader} ${r.provider}`;
    if (seenPairs.has(pair)) continue;
    seenPairs.add(pair);

    const baseline = args.settledBytes.get(r.reader) ?? 0;
    const delta = Math.max(0, r.bytesTotal - baseline);
    if (delta === 0) continue;
    const human = rootOf(r.reader);
    byHuman.set(human, (byHuman.get(human) ?? 0) + delta);
  }

  let payable = 0;
  for (const total of byHuman.values()) payable += Math.min(total, cap);
  const distinct = byHuman.size;
  if (distinct < floor) {
    return {
      payableBytes: 0, distinctReaders: distinct,
      reason: `only ${distinct} distinct reader(s); needs ${floor}`,
    };
  }
  return { payableBytes: payable, distinctReaders: distinct, reason: 'ok' };
}

// ── Reader side: producing the receipts ──────────────────────────────────────

/**
 * The reader's running tally of what each provider has served it.
 *
 * The counterpart to `ReceiptLedger`, which is the provider's view. This one
 * belongs to the party doing the attesting, and it keeps the same shape for the
 * same reason: one cumulative record per provider, replaced rather than
 * appended, so a reader that fetches ten thousand blocks from one peer still
 * stores a single number for it.
 *
 * Per-file taper is applied here as the reads happen (`content/read-credit.ts`)
 * — it must not reach the stored state, or the compression is gone.
 */
export class ReaderReceiptBook {
  private readonly tally = new Map<string, {
    counter: number; creditedBytes: number; reads: number; lastSeen: number;
  }>();

  constructor(private readonly reader: string) {}

  /**
   * Record a successful read and return the receipt to send.
   *
   * `creditedBytes` is what the taper allowed, not the raw byte count — the
   * reader is the only party that knows how often it has fetched this file, so
   * it is the only party that can apply it.
   */
  record(args: {
    provider: string;
    creditedBytes: number;
    latencyMs: number;
    now?: number;
  }): ReadReceipt | null {
    if (args.provider === this.reader) return null;      // never vouch for yourself
    if (!(args.creditedBytes > 0)) return null;          // a tapered-out repeat
    const now = args.now ?? Date.now();
    const prev = this.tally.get(args.provider)
      ?? { counter: 0, creditedBytes: 0, reads: 0, lastSeen: now };
    const next = {
      counter: prev.counter + 1,
      creditedBytes: prev.creditedBytes + args.creditedBytes,
      reads: prev.reads + 1,
      lastSeen: now,
    };
    this.tally.set(args.provider, next);
    return {
      reader: this.reader,
      provider: args.provider,
      counter: next.counter,
      bytesTotal: next.creditedBytes,
      readsTotal: next.reads,
      lastLatencyMs: args.latencyMs,
      ts: now,
    };
  }

  /** The latest receipt for a provider, for re-sending if one was lost. */
  latest(provider: string): ReadReceipt | null {
    const t = this.tally.get(provider);
    if (!t) return null;
    return {
      reader: this.reader, provider,
      counter: t.counter, bytesTotal: t.creditedBytes, readsTotal: t.reads,
      lastLatencyMs: 0, ts: t.lastSeen,
    };
  }

  size(): number { return this.tally.size; }

  /**
   * Drop providers gone quiet. Keyed by a provider an outsider chooses, so it
   * needs a remover (SCREENING.md → 1) — and dropping one costs nothing, since
   * the provider keeps the last receipt it was sent.
   */
  sweep(now: number, ttlMs: number): number {
    let removed = 0;
    for (const [pub, t] of [...this.tally]) {
      if (now - t.lastSeen > ttlMs) { this.tally.delete(pub); removed++; }
    }
    return removed;
  }
}
