/**
 * Calibration, both sides (DECISIONS.md #24, D11 option a). As a PROBER this
 * node walks the concurrency ladder against holders of its own content, signs
 * what it measured and posts it to the relays. As a SELECTOR it asks the
 * relays for the signed results about the holders it weighs, re-verifies
 * every signature and every prober's open block, and credits the capacity
 * that MIN_DISTINCT_PROBERS attested accounts measured
 * (`content/probe-result.ts`) — its own result counting like anyone else's.
 * Owns the per-provider evidence.
 *
 * The throughput half (D11, 2026-12-20) is a leg of the same walk: ranged
 * reads of one of THIS node's own blocks that the provider holds, timed from
 * the first byte back, signed on the same result. No hosted calibration
 * file; no stranger's content; no paid read (it never touches the read
 * observer — smoke-store.ts → fetchRangeTimed).
 */

import { STORAGE_TICK_MS, type StorageProviderState as StorageProvider } from '../../engine/content/provider-ledger';
import { bandwidthBoundCapacity, DEFAULT_CONCURRENCY, type DeviceClass } from '../../engine/content/device-capacity';
import {
  CalibrationRun, effectiveCapacity, LADDER, MIN_SAMPLES_PER_LEVEL, THROUGHPUT_SAMPLE_BYTES, throughputOf, type ProbeSample,
} from '../../engine/content/calibration';
import {
  aggregateProbeResults, calibrationWindowMs, checkSignedProbeResult, MAX_PROBERS_PER_PROVIDER, probeResultPayload,
  probeSlotFor, probeSlotRank, type ProbeResult, type ProbeThroughput, type SharedCalibration, type SignedProbeResult,
} from '../../engine/content/probe-result';
import { attestedOpenText } from '../../engine/core/open-identity';
import type { QuorumPolicy } from '../../engine/core/attestation';
import { verifyStorageMsg } from '../storage-signing';
import type { SmokeStore } from '../smoke-store';
import { sharedParts, type TrackedCid } from './types';

/** Calibration results I/O against the relays (account-resolver.ts → postCalibration / fetchCalibration). */
export interface CalibrationTransport {
  /** `{ result, signature, open }` to every relay. */
  post(body: unknown): Promise<unknown>;
  /** What the relays hold about `providers`, unverified, with every relay's candidate open per prober. */
  fetch(providers: readonly string[]): Promise<{ results: unknown[]; opens: ReadonlyMap<string, readonly unknown[]> }>;
}

/** The local account a result is signed as: one per device, so one measurement is one result. */
export interface ProberIdentity {
  pub: string;
  /** Its open block (binary, base64) — what makes its results count. */
  open: string;
  sign(payload: string): string;
}

/**
 * The highest rung this node climbs against anyone: past it the fetches
 * measure our own uplink, not the provider (calibration.ts → proberBound), so
 * a knee at it is signed as a lower bound.
 */
export const PROBER_CEILING = 16;

/**
 * Throughput legs this node takes per calibration window, across providers.
 * Each re-downloads SAMPLES × THROUGHPUT_SAMPLE_BYTES of our own data (3 MiB),
 * plus at most THROUGHPUT_CANDIDATES too-small blocks: ≤ 48 MiB a window
 * (24 h) per prober, whatever it owns. ASSUMED — a phone-sized budget.
 */
export const THROUGHPUT_LEGS_PER_WINDOW = 8;
/** Own blocks tried per leg before giving up on finding one ≥ THROUGHPUT_SAMPLE_BYTES at that holder. */
export const THROUGHPUT_CANDIDATES = 3;

export class CalibrationBook {
  /**
   * Per-provider calibration evidence from probes WE performed — never the
   * provider's own claim. Swept with the provider set.
   */
  private readonly calibrations = new Map<string, CalibrationRun>();
  /**
   * When this node last WALKED the ladder against a provider — not when it
   * last took a sample: spot checks add level-1 samples every sweep, and
   * keyed on those the walk was never due for any holder (found building D11).
   */
  private readonly calibratedAt = new Map<string, number>();

  /**
   * Verified results inside the window, provider → prober → its newest, at
   * most MAX_PROBERS_PER_PROVIDER per provider — the lowest-ranked under this
   * book's own salt, so whichever relay answers, and however fresh, the
   * union keeps the same probers (S39 (b)). Only providers this node asked
   * about or measured; swept with them, and pruned by the window (`sweep`).
   */
  private readonly shared = new Map<string, Map<string, ProbeResult>>();
  /** Probers whose open passed the D0 rule; only those named by a held result (`sweep`). */
  private readonly attested = new Set<string>();
  private lastAsk = 0;
  /** When this node's throughput legs ran — at most THROUGHPUT_LEGS_PER_WINDOW inside the window. */
  private legs: number[] = [];
  /**
   * Sizes of our own blocks, learned from a provider's Content-Range, so a
   * block too small to time is not fetched again. Only own CIDs; pruned to
   * what is still tracked (`runDue`).
   */
  private readonly blockBytes = new Map<string, number>();

  constructor(private readonly deps: {
    providerOf: (pub: string) => StorageProvider | undefined;
    store: Pick<SmokeStore, 'fetchBlockFromProvider' | 'fetchRangeTimed'>;
    /** Our identity as a prober, so samples carry who measured them. */
    proberId: () => string;
    network: () => string;
    /** The consensus identity rule (EngineLedger.identityPolicy) — a prober's open is checked under it. */
    identityPolicy: () => QuorumPolicy | undefined;
    /** The attested local account results are signed as; none ⇒ we measure but publish nothing. */
    prober: () => ProberIdentity | undefined;
    transport: () => CalibrationTransport | undefined;
    /** Secret salt for `probeSlotRank`; random per book unless a test pins it. */
    slotSalt?: Uint8Array;
  }) {
    this.slotSalt = deps.slotSalt ?? crypto.getRandomValues(new Uint8Array(32));
  }

  private readonly slotSalt: Uint8Array;

  /**
   * How long a calibration stands, and the window a prober counts once in —
   * tick-derived so it compresses with `STORAGE_TIMING` (probe-result.ts).
   */
  ttlMs(): number { return calibrationWindowMs(); }

  /**
   * Concurrent reads a provider can serve. Mandatory calibration is enforced
   * HERE, not in `validate()`: uncalibrated ⇒ the smallest rung, so it can still
   * join and hold replicas (Principle 1); in consensus it would reject register
   * blocks mid-chain (ARCHITECTURE.md §8.3). "Calibrated" = MIN_DISTINCT_PROBERS
   * attested accounts' signed results in the window (D11).
   */
  capacity(pub: string, now = Date.now()): number {
    const provider = this.deps.providerOf(pub);
    const declaredClass = provider?.deviceClass as DeviceClass | undefined;
    const declared = provider?.declaredConcurrency
      ?? (declaredClass ? DEFAULT_CONCURRENCY[declaredClass] : undefined);
    const measured = this.sharedOf(pub, now);
    return effectiveCapacity({
      measured,
      measuredAt: measured.measuredAt,
      declared,
      now,
      ttlMs: this.ttlMs(),
      requireMeasured: true,
    }).capacity;
  }

  /**
   * `capacity`, for reads of one file: lowered to what the provider's
   * measured bandwidth sustains at that file's measured read size and time
   * (device-capacity.ts → bandwidthBoundCapacity). Never raised.
   */
  capacityFor(pub: string, read: { serviceMs?: number; bytesPerRead?: number }, now = Date.now()): number {
    return bandwidthBoundCapacity({
      concurrent: this.capacity(pub, now),
      throughputBytesPerSec: this.sharedOf(pub, now).throughputBytesPerSec,
      ...read,
    });
  }

  /** What the held results say about `pub` — prober count included, for display and tests. */
  sharedOf(pub: string, now = Date.now()): SharedCalibration {
    return aggregateProbeResults(this.shared.get(pub)?.values() ?? [], {
      network: this.deps.network(), provider: pub, now, windowMs: this.ttlMs(),
      attested: prober => this.attested.has(prober),
    });
  }

  /**
   * Take in what the relays (or this node) hold about `providers`: each
   * result's signature and window checked here, each prober's open under the
   * consensus identity rule; results about any other provider are dropped
   * unread (interest bounds the map). Returns how many results were kept.
   */
  ingest(
    body: { results: readonly unknown[]; opens: ReadonlyMap<string, readonly unknown[]> },
    providers: ReadonlySet<string>,
    now = Date.now(),
  ): number {
    const network = this.deps.network();
    const policy = this.deps.identityPolicy();
    let kept = 0;
    for (const raw of body.results) {
      const c = checkSignedProbeResult(raw, {
        network, now, windowMs: this.ttlMs(),
        verify: (sig, payload, pub) => verifyStorageMsg(sig, payload, pub),
      });
      if ('refused' in c) continue;
      const r = c.ok.result;
      if (!providers.has(r.provider)) continue;
      if (!this.attested.has(r.prober)) {
        // Every relay's candidate: one serving a bogus open must not hide another's real one.
        const candidates = (body.opens.get(r.prober) ?? []).slice(0, 8);
        if (!candidates.some(open => attestedOpenText(open, r.prober, policy))) continue;
        this.attested.add(r.prober);
      }
      if (this.keep(r)) kept++;
    }
    return kept;
  }

  /** Hold `r` as its prober's newest; when the provider is full, a better-ranked prober displaces the worst (never a fresher one). */
  private keep(r: ProbeResult): boolean {
    const held = this.shared.get(r.provider) ?? new Map<string, ProbeResult>();
    const prev = held.get(r.prober);
    if (prev && prev.ts >= r.ts) return false;   // T3: its own clock only
    if (!prev) {
      const slot = probeSlotFor(held.keys(), r.prober, p => probeSlotRank(this.slotSalt, r.provider, p));
      if (slot === 'crowded') return false;
      if ('evict' in slot) held.delete(slot.evict);
    }
    held.set(r.prober, r);
    this.shared.set(r.provider, held);
    return true;
  }

  /**
   * Ask the relays about `providers` — at most once per quarter tick, only
   * about holders of own content (O(own)). Never throws.
   */
  async askShared(providers: ReadonlySet<string>, now = Date.now()): Promise<number> {
    const transport = this.deps.transport();
    if (!transport || providers.size === 0 || now - this.lastAsk < STORAGE_TICK_MS / 4) return 0;
    this.lastAsk = now;
    const body = await transport.fetch([...providers]).catch(() => undefined);
    return body ? this.ingest(body, providers, Date.now()) : 0;
  }

  /**
   * Sign what this node measured of `pub` and publish it: counted here like
   * anyone's (through `ingest`, so the same checks), and posted to the relays.
   * Nothing when no local account has an attested open, nothing was judged,
   * or `pub` is ourselves.
   */
  private async publish(pub: string, ceiling: number, throughput?: ProbeThroughput): Promise<SignedProbeResult | undefined> {
    const me = this.deps.prober();
    const rungAtOrBelow = (n: number) => [...LADDER].reverse().find(l => l <= n);
    const top = rungAtOrBelow(ceiling);
    const run = this.calibrations.get(pub)?.analyze(top);
    if (!me || me.pub === pub || top === undefined || !run || run.levelsJudged === 0) return undefined;
    const knee = rungAtOrBelow(Math.min(run.maxConcurrentReads, top)) ?? 0;
    const result: ProbeResult = {
      network: this.deps.network(), prober: me.pub, provider: pub, size: 'small',
      knee, ceiling: top, judged: run.levelsJudged, samples: run.samples, ts: Date.now(),
      ...(throughput ? { throughput } : {}),
    };
    const env: SignedProbeResult = { result, signature: me.sign(probeResultPayload(result)) };
    // Counted here only if it passes what anyone's must; an open that does not
    // attest us would be refused by the relays too, so it is not posted.
    if (this.ingest({ results: [env], opens: new Map([[me.pub, [me.open]]]) }, new Set([pub])) === 0) return undefined;
    await this.deps.transport()?.post({ ...env, open: me.open }).catch(() => {});
    return env;
  }

  /** Record one probe of a provider — the prober side of calibration. */
  recordProbe(pub: string, level: number, ok: boolean, latencyMs: number): void {
    let run = this.calibrations.get(pub);
    if (!run) { run = new CalibrationRun(); this.calibrations.set(pub, run); }
    run.add({ level, size: 'small', ok, latencyMs, prober: this.deps.proberId() });
  }

  /**
   * Walk the concurrency ladder against one provider (N simultaneous fetches per
   * rung, timed by us); the knee is its measured capacity (`content/calibration.ts`).
   * Deliberate: it probes only a holder of content we track, with a CID it holds
   * (so it cannot be aimed at a third party as a reflected DoS), and it stops at
   * the first degraded rung (the probe's cost is what is being measured).
   */
  async calibrate(
    pub: string, cid: string, maxLevel: number = PROBER_CEILING, ownBlocks: readonly string[] = [],
  ): Promise<void> {
    const provider = this.deps.providerOf(pub);
    if (!provider?.smokeAddr) return;
    this.calibratedAt.set(pub, Date.now());   // the attempt: a failing provider waits its turn again
    // One untimed fetch first, so the dial is not a sample: a fresh dial took
    // 1.9 s (TESTPLAN, 2026-12-20 T9 (f)), and inside rung 1 it reads as the
    // rung degraded against its own median — the dial, not the serving.
    await this.deps.store.fetchBlockFromProvider(provider.smokeAddr, cid, 8_000).catch(() => undefined);
    for (const level of LADDER) {
      if (level > maxLevel) break;
      // Batches of `level` concurrent fetches, one after another, until the rung
      // has MIN_SAMPLES_PER_LEVEL: one batch left rungs 1 and 2 under it, so a
      // walk alone could judge neither (ARCHITECTURE §13 S39).
      let failures = 0;
      let taken = 0;
      while (taken < MIN_SAMPLES_PER_LEVEL) {
        const results = await Promise.allSettled(
          Array.from({ length: level }, async () => {
            const t0 = Date.now();
            await this.deps.store.fetchBlockFromProvider(provider.smokeAddr!, cid, 8_000);
            return Date.now() - t0;
          }),
        );
        for (const r of results) {
          if (r.status === 'fulfilled') this.recordProbe(pub, level, true, r.value);
          else { this.recordProbe(pub, level, false, 9999); failures++; }
        }
        taken += level;
      }
      // Degraded (>10% failed) — stop climbing.
      if (failures / taken > 0.1) break;
    }
    const result = this.calibrations.get(pub)?.analyze(maxLevel);
    // A provider that did not serve the first rung has no bandwidth to time:
    // the leg would only wait out its timeouts (seen on T9, 2026-12-20).
    const leg = result && result.maxConcurrentReads > 0
      ? await this.timeThroughput(pub, provider.smokeAddr, ownBlocks)
      : { why: 'the ladder found it not serving' };
    const published = await this.publish(pub, maxLevel, leg.throughput);
    const shared = this.sharedOf(pub);
    if (result) {
      const why = result.levelsJudged === 0 ? 'nothing judged' : 'no local account with an attested open';
      const mbs = (b: number) => `${(b / 1_048_576).toFixed(2)} MiB/s`;
      console.log(`[StorageManager] Calibrated ${pub.slice(0, 12)}…: ${result.reason} `
        + `(${result.samples} sample(s); ${published ? 'signed and posted' : `not published — ${why}`}); `
        + `throughput ${leg.throughput ? `${mbs(leg.throughput.bytesPerSec)} over ${leg.throughput.samples} × ${leg.throughput.bytes} B` : `not timed — ${leg.why}`}; `
        + `${shared.distinctProbers} attested prober(s) in the window — `
        + `${shared.confident ? shared.reason : 'NOT confident, credited the smallest rung'}`
        + `; throughput ${shared.throughputBytesPerSec !== undefined ? mbs(shared.throughputBytesPerSec) : `unmeasured (${shared.throughputProbers} prober(s))`}`);
    }
  }

  /**
   * The throughput leg: MIN_SAMPLES_PER_LEVEL ranged reads of the first
   * THROUGHPUT_SAMPLE_BYTES of ONE of `ownBlocks` (our own content that `pub`
   * was confirmed holding), each timed from the first byte back to the last
   * — after the ladder, so the connection is warm and the dial is no sample.
   * Skipped, with the reason, when: this node's legs for the window are spent;
   * MAX_PROBERS_PER_PROVIDER probers already carry a rate for `pub` (the
   * network needs MIN_DISTINCT_PROBERS — this bounds what a provider answers
   * per window, however many owners it serves); no own block at it is big
   * enough; or any sample fails (a partial leg is not a rate).
   */
  private async timeThroughput(
    pub: string, addr: string, ownBlocks: readonly string[],
  ): Promise<{ throughput?: ProbeThroughput; why: string }> {
    const now = Date.now();
    this.legs = this.legs.filter(t => now - t <= this.ttlMs());
    if (ownBlocks.length === 0) return { why: 'no own block at this holder' };
    if (this.legs.length >= THROUGHPUT_LEGS_PER_WINDOW) return { why: `${THROUGHPUT_LEGS_PER_WINDOW} legs this window already` };
    if (this.sharedOf(pub, now).throughputProbers >= MAX_PROBERS_PER_PROVIDER) {
      return { why: `${MAX_PROBERS_PER_PROVIDER} probers already carry a rate` };
    }
    const fits = ownBlocks.filter(c => (this.blockBytes.get(c) ?? Infinity) >= THROUGHPUT_SAMPLE_BYTES);
    if (fits.length === 0) return { why: `no own block here of ${THROUGHPUT_SAMPLE_BYTES} B` };
    this.legs.push(now);
    const me = this.deps.proberId();
    for (const cid of fits.slice(0, THROUGHPUT_CANDIDATES)) {
      const samples: ProbeSample[] = [];
      try {
        while (samples.length < MIN_SAMPLES_PER_LEVEL) {
          const s = await this.deps.store.fetchRangeTimed(addr, cid, THROUGHPUT_SAMPLE_BYTES);
          if (s.total !== undefined) this.blockBytes.set(cid, s.total);
          if (s.bytes < THROUGHPUT_SAMPLE_BYTES) {
            this.blockBytes.set(cid, Math.min(this.blockBytes.get(cid) ?? s.bytes, s.bytes));
            break;   // too small to time — the next own block
          }
          samples.push({ level: 1, size: 'large', ok: true, latencyMs: s.bodyMs, bytes: s.bytes, prober: me });
        }
      } catch (err) {
        return { why: `a sample failed (${err instanceof Error ? err.message : String(err)})` };
      }
      const rate = throughputOf(samples);
      if (rate === undefined) continue;
      return {
        throughput: {
          bytesPerSec: Math.max(1, Math.round(rate)),
          bytes: Math.min(...samples.map(x => x.bytes!)),
          samples: samples.length,
        },
        why: '',
      };
    }
    return { why: `no own block here of ${THROUGHPUT_SAMPLE_BYTES} B` };
  }

  /**
   * Calibrate ONE provider whose measurement is missing or stale. One per call:
   * each probe is deliberately expensive, so the whole fleet per round would be
   * a load test on other people's machines.
   */
  async runDue(trackedCids: ReadonlyMap<string, TrackedCid>): Promise<void> {
    const now = Date.now();
    const ttl = this.ttlMs();

    // Only holders of content we track — never strangers (could be aimed at a victim).
    const holders = new Set<string>();
    for (const tracked of trackedCids.values()) {
      for (const pub of tracked.confirmedProviders) holders.add(pub);
    }
    if (holders.size === 0) return;
    await this.askShared(holders, now);

    const due = [...holders].filter(pub => {
      const at = this.calibratedAt.get(pub) ?? 0;
      if (now - at <= ttl) return false;
      return !!this.deps.providerOf(pub)?.smokeAddr;
    });
    if (due.length === 0) return;

    // Stalest first, so one unreachable provider cannot starve the rest.
    due.sort((a, b) => (this.calibratedAt.get(a) ?? 0) - (this.calibratedAt.get(b) ?? 0));
    const target = due[0]!;

    const cid = [...trackedCids.entries()]
      .find(([, t]) => t.confirmedProviders.has(target))?.[0];
    if (!cid) return;
    // Our own blocks this holder was confirmed for — the throughput leg's only
    // candidates, members (content, chunks) before roots (manifests).
    const held = [...trackedCids.entries()].filter(([, t]) => t.confirmedProviders.has(target));
    const ownBlocks = [...new Set([...held.flatMap(([, t]) => sharedParts(t)), ...held.map(([root]) => root)])];
    const own = new Set([...trackedCids.entries()].flatMap(([root, t]) => [root, ...sharedParts(t)]));
    for (const c of [...this.blockBytes.keys()]) if (!own.has(c)) this.blockBytes.delete(c);

    console.log(`[StorageManager] Calibrating ${target.slice(0, 12)}… against ${cid.slice(0, 16)}…`);
    await this.calibrate(target, cid, PROBER_CEILING, ownBlocks).catch(err => {
      // Say why (SCREENING.md §2).
      console.warn(`[StorageManager] Calibration of ${target.slice(0, 12)}… failed:`,
        err instanceof Error ? err.message : String(err));
    });
  }

  /**
   * Drop evidence for providers no longer known (returns the keys whose local
   * runs went), shared results past the window, and attested probers no held
   * result names.
   */
  sweep(known: { has(pub: string): boolean }, now = Date.now()): string[] {
    const dropped: string[] = [];
    for (const pub of [...this.calibrations.keys()]) {
      if (known.has(pub)) continue;
      this.calibrations.delete(pub);
      this.calibratedAt.delete(pub);
      dropped.push(pub);
    }
    const windowMs = this.ttlMs();
    const named = new Set<string>();
    for (const [pub, held] of [...this.shared]) {
      if (!known.has(pub)) { this.shared.delete(pub); continue; }
      for (const [prober, r] of [...held]) {
        if (now - r.ts > windowMs) held.delete(prober);
        else named.add(prober);
      }
      if (held.size === 0) this.shared.delete(pub);
    }
    for (const prober of [...this.attested]) if (!named.has(prober)) this.attested.delete(prober);
    return dropped;
  }
}
