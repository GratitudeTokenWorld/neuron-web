import { creditFromSignedReceipts, receiptPayload, MAX_RECEIPTS_PER_SETTLEMENT } from './read-receipts.js';
import { CustodyLiveness } from './custody-sampling.js';
import { settlementOutcome } from './storage-settlement.js';
import { verify } from '../core/keys.js';
import type { Block } from '../core/block.js';

/**
 * The storage-provider registry — on-chain custody accounting.
 *
 * Three block types drive it, all on the provider's OWN account chain:
 *   - `storage-register`   declare capacity (the upper bound offered to the network)
 *   - `storage-deregister` release the lease and leave
 *   - `storage-settle`     claim payment for bytes served, proven by the
 *                          reader-signed receipts carried inside the block
 *   (The heartbeat and reward block types were removed 2026-09-22: liveness is
 *   observed service, payment is reader-signed receipts settled in bulk.)
 *
 * The custody model this implements (decided 2026-08-10, see CLAUDE.md):
 * **durability is a flow property.** Content survives because the network
 * re-distributes the minimum replica count faster than holders are lost, not
 * because many copies exist. So a replica is never *owned*: it is held under a
 * liveness LEASE that lapses `MAX_OFFLINE_MS` after the provider was last
 * observed serving (`CustodyLiveness` — spot checks and reads), and only
 * providers whose lease is live may be counted toward a redundancy target. A
 * provider that stops answering stops being load-bearing automatically —
 * nothing has to notice it left, and nothing has to be written to the chain.
 *
 * Pure and dependency-light (engine rule): no browser, no libp2p, no legacy app
 * types. `EngineLedger` composes it; `relay/` can too.
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** Bytes in one gigabyte. */
export const GB_BYTES = 1_073_741_824;

/**
 * ⚠ DEV-ONLY TIMING PROFILES — see CLAUDE.md → *Remove before production*.
 *
 * At production timing a storage cycle is a DAY: the lease lapses after twelve
 * hours unobserved and a settlement period is thirty days. Nothing in the
 * lease/repair/settlement path can be exercised end-to-end in a sitting, so it
 * was being verified by reading the code — which is how "deregistering resets
 * the lease clock" survived until someone thought to try it.
 *
 * `fast` divides every duration by 120: a 2-minute tick, a 12-minute epoch, a
 * 6-minute lease. Every RATIO is identical, so the rules being tested are the
 * rules that ship — only the clock moves.
 *
 * **Three things that will bite if forgotten.**
 *
 * 1. **Every node must agree.** The epoch feeds `settlementPeriodMs`, and the
 *    settlement period is part of what a `storage-settle` block claims, so a
 *    peer on a different profile disagrees about which periods exist. Relays do
 *    not validate storage blocks (they check hash + signature only), so this is
 *    a client-side agreement — in dev both devices load from one Vite server,
 *    so restart it for BOTH after changing `STORAGE_TIMING`, and confirm the
 *    badge on the Storage tab matches.
 * 2. **Switching profiles requires a wipe.** Period numbering is
 *    `floor(timestamp / period)`, so the periods of an existing chain are
 *    meaningless under the other profile. Dev data is disposable
 *    (CLAUDE.md → *Development mode*); reset before switching.
 * 3. **`fast` must never ship.** A 6-minute lease on a real network would
 *    re-home every replica of every provider that closed a laptop lid.
 *    vite.config.ts only honours `STORAGE_TIMING` under `vite serve`.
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

/**
 * The storage clock's base unit: 4 h at production timing.
 *
 * It was the heartbeat interval, and every other storage duration was derived
 * from it. The heartbeat is gone (2026-09-22) but the derivations were right,
 * so the unit stays under a name that no longer implies a block is written.
 */
export let STORAGE_TICK_MS = STORAGE_TIMING_PROFILES.normal!.tickMs;

/** Storage epoch: a day at production timing. Settlement periods are multiples of it. */
export let STORAGE_EPOCH_MS = STORAGE_TIMING_PROFILES.normal!.epochMs;

/**
 * How long a provider may go unobserved before its lease lapses and it stops
 * counting toward redundancy. Three ticks (12h) — slack for a reboot, a laptop
 * lid or a flaky hour, while a genuinely departed node stops counting within
 * half a day. This is the number the repair loop races: repair must re-place a
 * replica faster than leases lapse, or durability decays.
 */
export let MAX_OFFLINE_MS = 3 * STORAGE_TICK_MS;

/**
 * Switch the timing profile. Every derived value is recomputed here — a value
 * captured at module load would keep the old profile's number and disagree with
 * the rest, which is the "two things measuring different things" failure this
 * codebase keeps paying for.
 *
 * Importers see the change: these are `export let`, so ESM live bindings carry
 * it. They are still read-only to every other module — only this one can assign.
 *
 * Call before any block is applied. Switching mid-chain re-numbers settlement
 * periods under existing blocks.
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

// Selected at module load from the build-time define, so nothing can read a
// constant before the profile is applied. `__STORAGE_TIMING__` is baked by
// vite.config.ts from the STORAGE_TIMING env var (dev server only); in Node
// (tests, relay, scripts) the global is absent and production timing is the
// default.
declare const __STORAGE_TIMING__: string | undefined;
try {
  const configured = typeof __STORAGE_TIMING__ === 'string' ? __STORAGE_TIMING__ : 'normal';
  if (configured !== 'normal') applyStorageTiming(configured);
} catch { /* unknown profile name — stay on production timing */ }

// ── State ────────────────────────────────────────────────────────────────────

/**
 * A provider's live profile. Chain-derived fields are authoritative; the
 * `avgLatencyMs` / `spotCheckPassRate` pair is off-chain telemetry that the
 * network layer writes in (informational — it moves `score`, never a settlement,
 * which only reader-signed receipts may price).
 *
 * Field names match the legacy `StorageProvider` shape on purpose: `StorageManager`
 * reads and mutates these objects directly, and parity means it keeps working
 * against the engine without a rewrite.
 */
export interface StorageProviderState {
  pub: string;
  /** Stable device id — custody is per-device, not per-account. */
  deviceId: string;
  registeredAt: number;
  /** Declared capacity (GB) from the latest register block: an upper bound, not a claim of usage. */
  capacityGB: number;
  /**
   * Declared device class and concurrent-read offer from the register block.
   *
   * Both are self-reported, so they are a STARTING POINT for calibration and
   * never an answer: `effectiveCapacity` prefers what probers measured, and in
   * mandatory mode ignores these entirely until a measurement exists
   * (content/calibration.ts).
   */
  deviceClass?: string;
  declaredConcurrency?: number;
  /** Bytes actually held, as of the latest signed stats message that reported them. */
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
   * True when this record came from discovery rather than from a chain we hold
   * (see provider-discovery.ts). Its `score` is NOT a
   * measurement — we have no history for it — so they must be shown as
   * unknown, not as fact.
   */
  discovered?: boolean;
}

export class ProviderLedger {
  /**
   * pub → live profile. Exposed directly (not a copy) because the network layer
   * mutates off-chain telemetry on these objects in place.
   */
  readonly providers = new Map<string, StorageProviderState>();

  /**
   * Providers learned by ASKING an archive rather than by holding their chain
   * (see provider-discovery.ts). Kept separate from `providers` on purpose:
   * these records are verified signatures, not verified chain state, so they may
   * feed *selection* but must never be mistaken for the authoritative view that
   * settlement validation reads. Where both know a provider, authoritative wins.
   */
  private discovered = new Map<string, StorageProviderState>();

  /**
   * Per-account facts that **deregistering must not erase**.
   *
   * `firstRegisteredAt` seeds the joining grace in `CustodyLiveness`. It lived on
   * the live profile, which `storage-deregister` deletes, so a
   * deregister/re-register cycle would refresh the grace and an account could
   * look live forever without ever being observed serving. (The same reset once
   * let a heartbeat-era provider bank a day's uptime in a minute — found by
   * Lucian, 2026-08-15.)
   *
   * The rule: leaving the storage ledger releases the LEASE. It does not launder
   * the account's history. Bounded by the chains this node holds.
   */
  private readonly durable = new Map<string, { firstRegisteredAt: number }>();

  /**
   * Cumulative bytes already settled, per (provider, reader).
   *
   * Derived only from settle blocks that have been APPLIED, so every node that
   * holds the same chain holds the same baselines — which is what lets
   * validation be deterministic without anyone sharing receipt history.
   */
  private readonly settledBytes = new Map<string, Map<string, number>>();

  /** Highest settled period per provider, so a period can never be replayed. */
  private readonly lastSettledPeriod = new Map<string, number>();

  // ── Lease ──────────────────────────────────────────────────────────────────

  /**
   * Observed custody, feeding the lease.
   *
   * Populated from spot checks, reads and sampled challenges — evidence the
   * network generates anyway. This is what replaced the heartbeat as the
   * liveness signal: the heartbeat asked the holder, this watches what it did.
   */
  readonly liveness = new CustodyLiveness();

  /**
   * Is this provider still holding?
   *
   * **Answered by observation since 2026-09-22.** The heartbeat lease worked,
   * and cost a block per interval per provider forever — growth driven by the
   * clock rather than by anything a user did. Sampled reads answer the same
   * question from evidence that already exists.
   *
   * A registered provider nobody has probed yet is live for one window, so
   * joining is possible (Principle 1), and no longer after that, so being
   * unobserved is not a permanent free pass.
   *
   * This is the only question that may gate counting a replica toward a
   * redundancy target — "declared capacity" and "once held it" both survive a
   * node that has been gone for a week, and neither keeps content alive.
   */
  isLive(pub: string, now: number): boolean {
    const p = this.get(pub);
    if (!p || p.capacityGB <= 0) return false;
    this.liveness.noteRegistered(pub, p.registeredAt);
    return this.liveness.isLive(pub, now, MAX_OFFLINE_MS);
  }

  /**
   * A provider's record — the chain-backed one if we hold it, else whatever
   * discovery taught us. Every liveness/capacity question goes through here so
   * the two views cannot answer differently.
   */
  get(pub: string): StorageProviderState | undefined {
    return this.providers.get(pub) ?? this.discovered.get(pub);
  }

  /**
   * When this provider was last observed serving, or when it registered if it
   * never has been — the clock `isLive` runs the lease from. 0 if it holds no
   * lease at all. Read this rather than re-deriving it: a second definition is
   * how `leaseExpiresAt` went on reading the deleted heartbeat and disagreed
   * with `isLive`.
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
   * Every known registered provider, best score first — chains we hold plus
   * anything discovery taught us, with the authoritative record winning on
   * conflict. This is the selection pool; it is deliberately the widest view,
   * because a provider you have never heard of is one you can never hand
   * content to.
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
   * Replace what discovery knows. A whole-set replace rather than a merge, so a
   * provider that has deregistered actually disappears instead of lingering on a
   * stale record forever — the same "expand-only is wrong here" reasoning the
   * lease itself rests on.
   */
  setDiscovered(records: readonly StorageProviderState[]): void {
    this.discovered = new Map(records.map(r => [r.pub, r]));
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

  // ── Validation (shared by block creation and block application) ─────────────

  /** Baselines for one provider — empty until its first settlement. */
  settledFor(pub: string): ReadonlyMap<string, number> {
    return this.settledBytes.get(pub) ?? new Map();
  }

  /**
   * What a settle block is worth, re-derived from the receipts it carries.
   *
   * Pure in everything that matters: the only state it reads is the settled
   * baselines, which come from applied blocks. Two nodes holding the same chain
   * cannot disagree.
   */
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
   * Validate a storage block against provider state. Returns an error string, or
   * null if the block may be applied.
   *
   * Rejecting a block mid-chain truncates it — every later block then fails as
   * non-sequential, the failure mode that made NFTs vanish on reload (see
   * `nftCustody` in engine-ledger). So a rejection here must only ever be
   * reachable by a chain that is lying, never by honest jitter.
   */
  validate(block: Block, now: number): string | null {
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
        if (typeof st.periodIndex !== 'number') return 'storage-settle: missing periodIndex';
        const last = this.lastSettledPeriod.get(block.accountId) ?? -1;
        if (st.periodIndex <= last) {
          // Replaying a period would pay twice for the same bytes: the
          // baselines have already moved past them.
          return `storage-settle: period ${st.periodIndex} is not after ${last}`;
        }
        const receipts = st.receipts ?? [];
        if (receipts.length > MAX_RECEIPTS_PER_SETTLEMENT) {
          // Bounded so one block cannot be arbitrarily large. Readers that do
          // not fit simply settle next period — their baselines have not moved.
          return `storage-settle: ${receipts.length} receipts exceeds ${MAX_RECEIPTS_PER_SETTLEMENT}`;
        }
        const derived = this.settlementCredit(block);
        if (derived.payableBytes <= 0) return `storage-settle: ${derived.reason}`;

        // Bytes are not currency. Until 2026-09-22 this compared a milli-UNIT
        // `amount` against a BYTE count, which minted ~1,073,741 UNIT per GB
        // served against a decided rate of 1 — a six-order-of-magnitude error
        // that no test caught because both sides used the same wrong unit.
        // The conversion is `settlementOutcome`, and mint and burn are derived
        // together so they cannot drift apart.
        const outcome = settlementOutcome({
          claim: {
            creditedBytes: derived.payableBytes,
            distinctReaders: derived.distinctReaders,
            // ⚠ Taken as given — see `StoragePayload.storedBytes` in core/block.ts. The
            // burn is only as honest as the provider until validation can
            // obtain the publish record this figure is supposed to match.
            storedBytes: Math.max(0, Number(st.storedBytes ?? 0)),
            periodIndex: st.periodIndex,
          },
        });
        const payable = Math.max(0, outcome.net);
        const claimed = Number(block.amount ?? 0n);
        if (!(claimed > 0)) return 'storage-settle: amount must be positive';
        if (claimed > payable) {
          // THE check. The provider signs this block and is paid by it, and
          // still cannot choose the number: every node recomputes it from the
          // reader-signed receipts carried inside, converts at the fixed rate,
          // and subtracts what its own stored bytes burn.
          return `storage-settle: amount ${claimed} exceeds ${payable} milli-UNIT supported by receipts`;
        }
        return null;
      }

      default:
        return null;
    }
  }

  // ── Application ──────────────────────────────────────────────────────────────

  /** Fold a validated storage block into provider state. */
  apply(block: Block, now: number): void {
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
    // Seed from the durable record, so a deregister/re-register cycle inherits
    // the account's real registration age instead of a fresh joining grace.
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
   * Move the baselines so the same bytes can never be settled twice.
   *
   * Only receipts that actually verified are advanced, and only up to the
   * cumulative total they attested — so a receipt rejected during validation
   * leaves its reader's baseline untouched and it can settle later.
   */
  private applySettle(block: Block): void {
    const st = block.storage;
    if (!st || typeof st.periodIndex !== 'number') return;
    let baselines = this.settledBytes.get(block.accountId);
    if (!baselines) { baselines = new Map(); this.settledBytes.set(block.accountId, baselines); }
    for (const env of st.receipts ?? []) {
      const r = env.receipt;
      if (r.provider !== block.accountId || r.reader === r.provider) continue;
      if (!verify(env.signature, receiptPayload(r), r.reader)) continue;
      const prev = baselines.get(r.reader) ?? 0;
      if (r.bytesTotal > prev) baselines.set(r.reader, r.bytesTotal);
    }
    this.lastSettledPeriod.set(block.accountId, st.periodIndex);
    const p = this.providers.get(block.accountId);
    if (p) p.lastSettledPeriod = st.periodIndex;
  }

  /**
   * Composite score: latency × spot-check, each floored at 0.1 so one bad signal
   * cannot zero a provider out entirely.
   */
  updateScore(p: StorageProviderState, now: number = Date.now()): void {
    // Uptime is no longer a factor: it was counted from heartbeat blocks, and
    // those are gone. What remains is observation — how fast a provider
    // answered, and whether it passed its spot checks — which is what a score
    // should have been built on anyway. A provider that is not live does not
    // reach scoring at all, because `isLive` gates custody first.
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
    // Settlement baselines and observed liveness are ledger state too. Left
    // behind, a reset would validate the next chain's settle blocks against
    // the previous chain's baselines and remember providers that no longer exist.
    this.settledBytes.clear();
    this.lastSettledPeriod.clear();
    this.liveness.clear();
  }
}
