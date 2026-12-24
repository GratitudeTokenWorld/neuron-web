import { creditFromSignedReceipts, receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT } from './read-receipts.js';
import { CustodyLiveness } from './custody-sampling.js';
import { settlementOutcome, settlementPeriodMs, periodIndexAt, GB_BYTES } from './storage-settlement.js';
import { verify } from '../core/keys.js';
import type { Block } from '../core/block.js';

export { GB_BYTES };

/**
 * Storage-provider registry: `storage-register` / `-deregister` / `-settle`
 * blocks on the provider's OWN chain. A replica is held under a liveness LEASE
 * (lapses `MAX_OFFLINE_MS` after the provider was last observed serving), and
 * only live leases count toward redundancy (ARCHITECTURE.md §8.2). Settlement
 * is re-derived from reader-signed receipts (§9).
 */

/**
 * ⚠ DEV-ONLY `fast` profile (CLAUDE.md → *Remove before production*): every
 * duration ÷120, ratios unchanged. Consensus-visible — the epoch sets settlement
 * periods, so all nodes must agree and switching needs a wipe. It must never
 * ship (a 6-minute lease); vite.config.ts honours it only under `vite serve`.
 */
export interface StorageTimingProfile {
  name: string;
  /** The base unit every storage duration is derived from (lease, demand window, cadences). */
  tickMs: number;
  /** The unit settlement periods and rolling receipt windows are measured in. */
  epochMs: number;
}

export const STORAGE_TIMING_PROFILES: Record<string, StorageTimingProfile> = {
  normal: { name: 'normal', tickMs: 4 * 60 * 60 * 1000, epochMs: 24 * 60 * 60 * 1000 },
  fast: { name: 'fast', tickMs: 2 * 60 * 1000, epochMs: 12 * 60 * 1000 },
};

/** Storage clock base unit (4 h at production timing); every storage duration derives from it. */
export let STORAGE_TICK_MS = STORAGE_TIMING_PROFILES.normal!.tickMs;

/** Storage epoch: a day at production timing. Settlement periods are multiples of it. */
export let STORAGE_EPOCH_MS = STORAGE_TIMING_PROFILES.normal!.epochMs;

/**
 * Unobserved time before a lease lapses: three ticks (12 h) — slack for a
 * reboot or a closed lid. The number repair must beat (ARCHITECTURE.md §8.2).
 */
export let MAX_OFFLINE_MS = 3 * STORAGE_TICK_MS;

/**
 * Switch the timing profile, recomputing every derived value (ESM live bindings
 * carry it to importers). Call before any block is applied: switching mid-chain
 * re-numbers settlement periods.
 */
export function applyStorageTiming(profile: StorageTimingProfile | string): StorageTimingProfile {
  const p = typeof profile === 'string' ? STORAGE_TIMING_PROFILES[profile] : profile;
  if (!p) throw new Error(`unknown storage timing profile: ${String(profile)}`);
  STORAGE_TICK_MS = p.tickMs;
  STORAGE_EPOCH_MS = p.epochMs;
  MAX_OFFLINE_MS = 3 * p.tickMs;
  activeProfile = p;
  return p;
}

let activeProfile: StorageTimingProfile = STORAGE_TIMING_PROFILES.normal!;

/** Which profile is in force. Surfaced in the UI so a mismatch is visible, not silent. */
export function storageTiming(): StorageTimingProfile {
  return activeProfile;
}

// Applied at module load from the vite define (dev server only); absent in
// Node, so tests, relay and scripts run production timing.
declare const __STORAGE_TIMING__: string | undefined;
try {
  const configured = typeof __STORAGE_TIMING__ === 'string' ? __STORAGE_TIMING__ : 'normal';
  if (configured !== 'normal') applyStorageTiming(configured);
} catch { /* unknown profile name — stay on production timing */ }

/**
 * A provider's live profile. Chain-derived fields are authoritative;
 * `avgLatencyMs` / `spotCheckPassRate` are off-chain telemetry written in by
 * `StorageManager` — they move `score`, never a settlement.
 */
export interface StorageProviderState {
  pub: string;
  /** Stable device id — custody is per-device, not per-account. */
  deviceId: string;
  registeredAt: number;
  /** Declared capacity (GB) from the latest register block: an upper bound, not a claim of usage. */
  capacityGB: number;
  /**
   * Self-reported class and concurrent-read offer — never an answer:
   * `effectiveCapacity` ignores them in mandatory mode (calibration.ts).
   */
  deviceClass?: string;
  declaredConcurrency?: number;
  /** Bytes actually held, as last self-reported (beacon / stats). */
  lastActualStoredBytes: number;
  /** Current smoke/WebRTC address, from the latest presence beacon. */
  smokeAddr?: string;
  /** ISO 3166-1 alpha-2, self-reported; feeds geographic diversity in selection. */
  countryCode?: string;
  avgLatencyMs: number;
  spotCheckPassRate: number;
  score: number;
  /** Highest settlement period applied for this provider (-1 = never settled). */
  lastSettledPeriod?: number;
  /**
   * From discovery, not a chain we hold (provider-discovery.ts): its `score` is
   * not a measurement and must render as unknown (SCREENING.md §5).
   */
  discovered?: boolean;
}

/**
 * The per-reader baselines a settle block can move: its receipts that verify
 * (so a rejected receipt's reader can still settle later). The ONE definition
 * — `applySettle` folds it, and `core/pruning.ts` reads it to decide whether a
 * settle may be dropped (every baseline it set must be carried by a later one).
 */
export function settleBaselines(block: Block): ReadonlyArray<readonly [reader: string, bytesTotal: number]> {
  let out = baselinesOf.get(block);
  if (!out) baselinesOf.set(block, out = verifiedBaselines(block));
  return out;
}
/** One verification per receipt per block object: every checkpoint of a provider's chain reads all its settles (anchor-state.ts). */
const baselinesOf = new WeakMap<Block, ReadonlyArray<readonly [string, number]>>();
function verifiedBaselines(block: Block): Array<readonly [string, number]> {
  const out: Array<readonly [string, number]> = [];
  for (const env of block.storage?.receipts ?? []) {
    const r = env.receipt;
    if (r.provider !== block.accountId || r.reader === r.provider) continue;
    if (!verify(env.signature, receiptPayload(r), r.reader)) continue;
    out.push([r.reader, r.bytesTotal]);
  }
  return out;
}

/** A counter a validator does arithmetic on: exact (≤ 2⁵³ − 1) and never negative. */
function isCount(n: unknown): n is number {
  return Number.isSafeInteger(n) && (n as number) >= 0;
}

export class ProviderLedger {
  /** pub → live profile; not a copy, because the network layer mutates telemetry in place. */
  readonly providers = new Map<string, StorageProviderState>();

  /**
   * Providers learned by asking an archive: verified signatures, not verified
   * chain state, so they feed selection but never settlement validation.
   * Authoritative `providers` wins on conflict.
   */
  private discovered = new Map<string, StorageProviderState>();

  /**
   * Facts deregistering must NOT erase: `firstRegisteredAt` seeds the joining
   * grace, so a deregister/re-register cycle cannot refresh it and stay live
   * unobserved forever. Bounded by the chains this node holds.
   */
  private readonly durable = new Map<string, { firstRegisteredAt: number }>();

  /**
   * Cumulative bytes settled per (provider, reader), derived only from APPLIED
   * settle blocks — so validation is deterministic across nodes on one chain.
   */
  private readonly settledBytes = new Map<string, Map<string, number>>();

  /** Highest settled period per provider, so a period can never be replayed. */
  private readonly lastSettledPeriod = new Map<string, number>();

  /** Observed custody (spot checks, reads, sampled challenges) — the lease's only input. */
  readonly liveness = new CustodyLiveness();

  /**
   * Is this provider still holding? The only gate for counting a replica. An
   * unobserved new registration is live for one window (Principle 1), then not.
   */
  isLive(pub: string, now: number): boolean {
    const p = this.get(pub);
    if (!p || p.capacityGB <= 0) return false;
    this.liveness.noteRegistered(pub, p.registeredAt, now);
    return this.liveness.isLive(pub, now, MAX_OFFLINE_MS);
  }

  /** Chain-backed record if held, else discovered — the one lookup, so the views cannot disagree. */
  get(pub: string): StorageProviderState | undefined {
    return this.providers.get(pub) ?? this.discovered.get(pub);
  }

  /**
   * The registered provider, held or discovered, behind a smoke address — who
   * served a read, and whether a peer is custody or cache mesh. Discovered
   * counts: a reader rarely holds its server's chain, and a receipt to an
   * unregistered key mints nothing (`validate`). A scan of the providers
   * known here (held chains + one discovery page), never the fleet.
   */
  providerAt(smokeAddr: string): string | undefined {
    for (const view of [this.providers, this.discovered]) {
      for (const p of view.values()) {
        if (p.smokeAddr === smokeAddr && p.capacityGB > 0 && this.get(p.pub) === p) return p.pub;
      }
    }
    return undefined;
  }

  /**
   * THE lease clock: last observed serving, else registration time; 0 if no
   * lease. Never re-derive it — a second definition once disagreed with `isLive`.
   */
  leaseClock(pub: string): number {
    const p = this.get(pub);
    if (!p || p.capacityGB <= 0) return 0;
    this.liveness.noteRegistered(pub, p.registeredAt);
    return this.liveness.lastEvidenceAt(pub) ?? p.registeredAt;
  }

  /** When this provider's lease lapses (0 if it holds no lease at all). */
  leaseExpiresAt(pub: string): number {
    const since = this.leaseClock(pub);
    return since > 0 ? since + MAX_OFFLINE_MS : 0;
  }

  /** Every provider whose lease is live, best score first. */
  liveProviders(now: number): StorageProviderState[] {
    return this.allProviders().filter(p => this.isLive(p.pub, now));
  }

  /**
   * The selection pool: every registered provider, held or discovered
   * (authoritative wins), best score first.
   */
  allProviders(): StorageProviderState[] {
    const merged = new Map<string, StorageProviderState>();
    for (const [pub, p] of this.discovered) merged.set(pub, p);
    for (const [pub, p] of this.providers) merged.set(pub, p);   // authoritative wins
    return [...merged.values()]
      .filter(p => p.capacityGB > 0)
      .sort((a, b) => b.score - a.score);
  }

  /**
   * Replace what discovery knows, so a deregistered provider disappears — except
   * one whose lease is still live (observed serving, or inside its joining
   * grace). A page is a bounded salted slice (provider-discovery.ts), so
   * leaving it says nothing: forgetting the record made `isLive` false, so a
   * holder admitted just then counted as not live and repair dropped one whose
   * lease the owner had just renewed (T9, 2026-12-20, once a relay held more
   * than one page of providers). A kept record goes when its lease lapses, and
   * a page carrying it with capacity 0 replaces it; so the set is at most the
   * pages seen within one lease window.
   * `now`: when these records were first seen — the other bound of a stranger's grace (T4).
   */
  setDiscovered(records: readonly StorageProviderState[], now: number = Date.now()): void {
    const next = new Map(records.map(r => [r.pub, r]));
    for (const [pub, p] of this.discovered) {
      if (!next.has(pub) && this.liveness.isLive(pub, now, MAX_OFFLINE_MS)) next.set(pub, p);
    }
    this.discovered = next;
    for (const r of records) this.liveness.noteRegistered(r.pub, r.registeredAt, now);
  }

  /** Is this provider one we hold the chain for, or only heard about? */
  isAuthoritative(pub: string): boolean {
    return this.providers.has(pub);
  }

  /** Free bytes a provider is offering: declared capacity minus what it reports holding. */
  freeBytes(pub: string): number {
    const p = this.get(pub);
    if (!p) return 0;
    return Math.max(0, p.capacityGB * GB_BYTES - p.lastActualStoredBytes);
  }

  /** Baselines for one provider — empty until its first settlement. */
  settledFor(pub: string): ReadonlyMap<string, number> {
    return this.settledBytes.get(pub) ?? new Map();
  }

  /** What a settle block is worth, re-derived from its receipts and the applied baselines only. */
  settlementCredit(block: Block): { payableBytes: number; distinctReaders: number; reason: string } {
    const receipts = block.storage?.receipts ?? [];
    return creditFromSignedReceipts({
      provider: block.accountId,
      receipts: receipts.map(r => ({ receipt: r.receipt, signature: r.signature })),
      verify: (payload, signature, reader) => verify(signature, payload, reader),
      settledBytes: this.settledFor(block.accountId),
    });
  }

  /**
   * Validate a storage block; returns an error, or null to apply. A rejection
   * truncates the chain behind it, so it must only be reachable by a lying
   * chain, never by honest jitter.
   */
  validate(block: Block): string | null {
    switch (block.type) {
      case 'storage-register': {
        const cap = block.storage?.capacityGB;
        if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) {
          return 'storage-register: capacityGB must be a positive number';
        }
        return null;
      }
      case 'storage-deregister': {
        const p = this.providers.get(block.accountId);
        if (!p || p.capacityGB <= 0) return 'storage-deregister: not a registered storage provider';
        return null;
      }
      case 'storage-settle': {
        const st = block.storage;
        if (!st) return 'storage-settle: missing storage payload';
        // R0 (DECISIONS.md 2026-12-19, D1): without these three, 20 forged
        // settles at one timestamp minted 12.6M UNIT (sim/mint-integrity.ts).
        const p = this.providers.get(block.accountId);
        if (!p || p.capacityGB <= 0) return 'storage-settle: not a registered storage provider';
        if (!isCount(st.periodIndex)) return 'storage-settle: periodIndex must be a safe non-negative integer';
        // One settlement per real period: the period is the block's own (T1-monotone) time.
        const period = periodIndexAt(block.timestamp, settlementPeriodMs(STORAGE_EPOCH_MS));
        if (st.periodIndex !== period) {
          return `storage-settle: period ${st.periodIndex} is not the period of its timestamp (${period})`;
        }
        const last = this.lastSettledPeriod.get(block.accountId) ?? -1;
        if (st.periodIndex <= last) {
          // A replayed period would pay twice for the same bytes.
          return `storage-settle: period ${st.periodIndex} is not after ${last}`;
        }
        const receipts = st.receipts ?? [];
        if (!Array.isArray(receipts)) return 'storage-settle: receipts must be a list';
        if (receipts.length > MAX_RECEIPTS_PER_SETTLEMENT) {
          // Bounds block size; readers that do not fit settle next period.
          return `storage-settle: ${receipts.length} receipts exceeds ${MAX_RECEIPTS_PER_SETTLEMENT}`;
        }
        // Unbounded counters minted 5.6×10²⁹¹ milli-UNIT from one receipt, and
        // past 2⁵³ the baseline arithmetic stops being exact.
        for (const env of receipts) {
          const r = env?.receipt;
          if (!r || !isCount(r.counter) || !isCount(r.bytesTotal) || !isCount(r.readsTotal)) {
            return 'storage-settle: receipt counters must be safe non-negative integers';
          }
        }
        const derived = this.settlementCredit(block);
        if (derived.payableBytes <= 0) return `storage-settle: ${derived.reason}`;

        // Bytes are not currency: `settlementOutcome` converts to milli-UNIT
        // (DECISIONS.md D7 — the 10⁶ unit error). A settle only mints: storage
        // is charged on the storer's own chain (D2, storage-charge.ts).
        const payable = settlementOutcome({
          claim: {
            creditedBytes: derived.payableBytes,
            distinctReaders: derived.distinctReaders,
            periodIndex: st.periodIndex,
          },
        }).minted;
        const claimed = Number(block.amount ?? 0n);
        if (!(claimed > 0)) return 'storage-settle: amount must be positive';
        if (claimed > payable) {
          // THE check: the payee signs the block but cannot choose the number —
          // every node recomputes it from the reader-signed receipts.
          return `storage-settle: amount ${claimed} exceeds ${payable} milli-UNIT supported by receipts`;
        }
        return null;
      }

      default:
        return null;
    }
  }

  /** Fold a validated storage block into provider state. */
  apply(block: Block): void {
    switch (block.type) {
      case 'storage-register': return this.applyRegister(block);
      case 'storage-deregister': return this.applyDeregister(block);
      case 'storage-settle': return this.applySettle(block);
      default: return;
    }
  }

  private applyRegister(block: Block): void {
    const pub = block.accountId;
    const capacityGB = block.storage?.capacityGB ?? 0;
    const deviceClass = block.storage?.deviceClass;
    const declaredConcurrency = block.storage?.declaredConcurrency;
    const existing = this.providers.get(pub);
    // Seed from `durable`, so re-registering cannot refresh the joining grace.
    let d = this.durable.get(pub);
    if (!d) this.durable.set(pub, (d = { firstRegisteredAt: block.timestamp }));
    const p: StorageProviderState = {
      pub,
      deviceId: block.storage?.deviceId ?? existing?.deviceId ?? '',
      registeredAt: d.firstRegisteredAt,
      capacityGB,
      deviceClass,
      declaredConcurrency,
      lastActualStoredBytes: existing?.lastActualStoredBytes ?? 0,
      smokeAddr: existing?.smokeAddr,
      countryCode: existing?.countryCode,
      avgLatencyMs: existing?.avgLatencyMs ?? 0,
      spotCheckPassRate: existing?.spotCheckPassRate ?? 1,
      score: existing?.score ?? 1,
    };
    this.updateScore(p);
    this.providers.set(pub, p);
  }

  private applyDeregister(block: Block): void {
    this.providers.delete(block.accountId);
  }

  /**
   * Advance baselines so bytes never settle twice — only for receipts that
   * verify, so a rejected receipt's reader can still settle later.
   */
  private applySettle(block: Block): void {
    const st = block.storage;
    if (!st || typeof st.periodIndex !== 'number') return;
    let baselines = this.settledBytes.get(block.accountId);
    if (!baselines) { baselines = new Map(); this.settledBytes.set(block.accountId, baselines); }
    for (const [reader, bytesTotal] of settleBaselines(block)) {
      if (bytesTotal > (baselines.get(reader) ?? 0)) baselines.set(reader, bytesTotal);
    }
    this.lastSettledPeriod.set(block.accountId, st.periodIndex);
    const p = this.providers.get(block.accountId);
    if (p) p.lastSettledPeriod = st.periodIndex;
  }

  /**
   * Composite score: latency × spot-check, each floored at 0.1 so one bad signal
   * cannot zero a provider out entirely.
   */
  updateScore(p: StorageProviderState): void {
    const latencyFactor = p.avgLatencyMs > 0
      ? Math.max(0.1, Math.min(1, 1_000 / p.avgLatencyMs))
      : 1;
    const spotFactor = Math.max(0.1, Math.min(1, p.spotCheckPassRate));
    p.score = latencyFactor * spotFactor;
  }

  /** Drop all state (ledger reset). */
  clear(): void {
    this.providers.clear();
    this.discovered.clear();
    this.durable.clear();
    // Baselines and liveness are ledger state: left behind, the next chain's
    // settle blocks would validate against the previous chain's baselines.
    this.settledBytes.clear();
    this.lastSettledPeriod.clear();
    this.liveness.clear();
  }
}
