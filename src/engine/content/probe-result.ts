/**
 * Shared calibration (DECISIONS.md D11, option a): a prober publishes what it
 * measured as a SIGNED result, and a selecting node counts results once per
 * ATTESTED account — one account, one human. A node's own probes alone can
 * never be `confident` (MIN_DISTINCT_PROBERS = 3, calibration.ts); results
 * from distinct humans can.
 *
 * - A result is what one prober timed on its own clock — never the provider's
 *   self-report. The provider never counts as its own prober.
 * - Counted: the newest result per prober per provider inside the window
 *   (`calibrationWindowMs`), so posting many results counts once; a key
 *   without an attested open counts zero (a key is free, an open costs a human).
 * - The value is the MIN_DISTINCT_PROBERS-th highest knee: raising a provider
 *   above the highest honest measurement takes MIN_DISTINCT_PROBERS colluding
 *   attested accounts (3 humans). Lowering one takes fewer, but a low capacity
 *   only plans more copies (device-capacity.ts → planBySaturation).
 * - The throughput half rides on the same result (`throughput`), so it is
 *   counted by the same rules: once per attested account, its newest, the
 *   MIN_DISTINCT_PROBERS-th highest. It can only LOWER a capacity
 *   (device-capacity.ts → bandwidthBoundCapacity), never raise it past the knee.
 * - Relays carry results (relay/calibration.ts) and can withhold, never forge:
 *   withheld ⇒ fewer probers ⇒ the smallest rung, never "trusted".
 *
 * Pure: the network layer signs (storage-signing.ts) and fetches; this file
 * decides what a result says and what a set of them is worth.
 */

import { STORAGE_TICK_MS } from './provider-ledger.js';
import { hashHex, utf8ToBytes } from '../core/hash.js';
import { LADDER, MIN_DISTINCT_PROBERS, MIN_SAMPLES_PER_LEVEL, MIN_THROUGHPUT_BYTES, type CalibrationResult } from './calibration.js';

/**
 * How long a result counts, and the window "once per account" is counted in:
 * six storage ticks (24 h at production timing), tick-derived so it compresses
 * with `STORAGE_TIMING` — a laptop's capacity can change within the day.
 */
export function calibrationWindowMs(): number { return STORAGE_TICK_MS * 6; }

/** How far ahead of the receiver's clock a result may be dated (presence's bound): a future date would stretch its window. */
export const PROBE_RESULT_MAX_SKEW_MS = 60_000;

/**
 * Results one holder keeps per provider (relay and client alike) — distinct
 * probers, chosen by `probeSlotRank`, each prober's newest. MIN_DISTINCT_PROBERS
 * plus room for honest disagreement; ASSUMED, not measured.
 */
export const MAX_PROBERS_PER_PROVIDER = 8;

/**
 * A prober's rank for a provider's slots at one holder: H(salt ‖ provider ‖
 * prober), lowest kept. The salt is the holder's own secret (random per relay
 * process, per client book), so neither posting order, freshness nor a key
 * ground before its open buys a slot — an attacker holds ≈ its share of the
 * attested probers that reach this holder (ARCHITECTURE §13 S39 (b)).
 */
export function probeSlotRank(salt: Uint8Array, provider: string, prober: string): string {
  return hashHex(salt, utf8ToBytes(`${provider}\n${prober}`));
}

/**
 * Where `prober` goes among a provider's held probers (it holds none yet):
 * `room` while under MAX_PROBERS_PER_PROVIDER, else it displaces the
 * worst-ranked held prober (`evict`) if it ranks below it, else `crowded`.
 */
export function probeSlotFor(
  held: Iterable<string>, prober: string, rank: (prober: string) => string,
): { room: true } | { evict: string } | 'crowded' {
  let size = 0;
  let worst: string | undefined;
  let worstRank = '';
  for (const p of held) {
    size++;
    const r = rank(p);
    if (worst === undefined || r > worstRank) { worst = p; worstRank = r; }
  }
  if (size < MAX_PROBERS_PER_PROVIDER || worst === undefined) return { room: true };
  return rank(prober) < worstRank ? { evict: worst } : 'crowded';
}

/** Highest rung a result may name — the top of the ladder. */
const TOP_RUNG = LADDER[LADDER.length - 1]!;
/** The local run keeps ≤ 32 samples per rung (CalibrationRun.MAX_PER_LEVEL), two file sizes. */
const MAX_SAMPLES = LADDER.length * 32 * 2;
const ACCOUNT_KEY = /^0[23][0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const NETWORK = /^[a-z0-9-]{1,32}$/;

/** What one prober measured of one provider, in one run. */
export interface ProbeResult {
  /** Bound into the signature: a testnet result means nothing on mainnet. */
  network: string;
  /** The measuring account — the signer. */
  prober: string;
  /** The measured account. */
  provider: string;
  /**
   * The concurrency ladder's file. Always 'small': the throughput half is
   * `throughput` on the same result, not a second kind of result.
   */
  size: 'small';
  /** The knee: concurrent reads served before the first degraded rung (0 = degraded at the first). */
  knee: number;
  /**
   * The highest rung this prober would climb. `knee >= ceiling` measured the
   * prober, not the provider: a lower bound (calibration.ts → proberBound).
   */
  ceiling: number;
  /** Rungs with enough samples to judge. */
  judged: number;
  samples: number;
  /** The prober's own clock — orders only its own results (T3). */
  ts: number;
  /**
   * The throughput half, when this prober timed one of its own blocks at the
   * provider (calibration-book.ts → the walk's throughput leg); absent otherwise.
   */
  throughput?: ProbeThroughput;
}

/** What one prober timed of a provider's bandwidth: ranged reads of one of its own blocks there. */
export interface ProbeThroughput {
  /** Median bytes/s over the samples, each timed from the response's first byte to its last. */
  bytesPerSec: number;
  /** Bytes the smallest sample was timed on — ≥ MIN_THROUGHPUT_BYTES, or it measured setup. */
  bytes: number;
  samples: number;
}

/** Ceiling on a signed rate: 100 GB/s, past any link — a shape bound, not a measurement. */
const MAX_BYTES_PER_SEC = 100e9;
/** A throughput sample is a ranged read of one block; no block is above 8 MiB + the AEAD tag. */
const MAX_SAMPLE_BYTES = 8 * 1024 * 1024 + 1024;

export interface SignedProbeResult {
  result: ProbeResult;
  signature: string;
}

/** The exact bytes a prober signs, rebuilt from the fields a reader uses — never taken from the message (SCREENING.md §3). */
export function probeResultPayload(r: ProbeResult): string {
  const v1 = [r.network, r.prober, r.provider, r.size,
    String(r.knee), String(r.ceiling), String(r.judged), String(r.samples), String(r.ts)];
  if (!r.throughput) return ['probe-result-v1', ...v1].join('|');
  const t = r.throughput;
  return ['probe-result-v2', ...v1, String(t.bytesPerSec), String(t.bytes), String(t.samples)].join('|');
}

const isRung = (v: unknown): v is number => typeof v === 'number' && LADDER.includes(v);
const isCount = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;

/**
 * Strict shape check at the trust boundary: a new object with ONLY the signed
 * fields, so nothing unsigned is stored or served. Null when anything is off.
 */
export function parseSignedProbeResult(raw: unknown): SignedProbeResult | null {
  const env = raw as { result?: Record<string, unknown>; signature?: unknown } | null;
  const r = env?.result;
  if (!r || typeof r !== 'object' || typeof env?.signature !== 'string' || !SIGNATURE.test(env.signature)) return null;
  if (typeof r.network !== 'string' || !NETWORK.test(r.network)) return null;
  if (typeof r.prober !== 'string' || !ACCOUNT_KEY.test(r.prober)) return null;
  if (typeof r.provider !== 'string' || !ACCOUNT_KEY.test(r.provider)) return null;
  if (r.size !== 'small') return null;
  if (!isRung(r.ceiling) || !(r.knee === 0 || isRung(r.knee)) || (r.knee as number) > r.ceiling) return null;
  if (!isCount(r.judged, LADDER.length) || r.judged < 1) return null;
  if (!isCount(r.samples, MAX_SAMPLES) || r.samples < r.judged) return null;
  if (!isCount(r.ts, Number.MAX_SAFE_INTEGER)) return null;
  let throughput: ProbeThroughput | undefined;
  if (r.throughput !== undefined) {
    const t = r.throughput as Record<string, unknown> | null;
    if (!t || typeof t !== 'object') return null;
    if (!isCount(t.bytesPerSec, MAX_BYTES_PER_SEC) || t.bytesPerSec < 1) return null;
    if (!isCount(t.bytes, MAX_SAMPLE_BYTES) || t.bytes < MIN_THROUGHPUT_BYTES) return null;
    if (!isCount(t.samples, 32) || t.samples < MIN_SAMPLES_PER_LEVEL) return null;
    throughput = { bytesPerSec: t.bytesPerSec, bytes: t.bytes, samples: t.samples };
  }
  return {
    result: {
      network: r.network, prober: r.prober, provider: r.provider, size: 'small',
      knee: r.knee as number, ceiling: r.ceiling, judged: r.judged, samples: r.samples, ts: r.ts,
      ...(throughput ? { throughput } : {}),
    },
    signature: env.signature,
  };
}

export type ProbeResultRefusal = 'malformed' | 'wrong-network' | 'self-probe' | 'future' | 'expired' | 'bad-signature';

/**
 * Everything a holder of a result can check without the prober's open block:
 * shape, network, not self-measured, inside the window, signed by the prober.
 * Returns the parsed result, or why not (SCREENING.md §2).
 */
export function checkSignedProbeResult(
  raw: unknown,
  args: {
    network: string;
    now: number;
    windowMs: number;
    verify: (signature: string, payload: string, pub: string) => boolean;
  },
): { ok: SignedProbeResult } | { refused: ProbeResultRefusal } {
  const env = parseSignedProbeResult(raw);
  if (!env) return { refused: 'malformed' };
  const r = env.result;
  if (r.network !== args.network) return { refused: 'wrong-network' };
  if (r.prober === r.provider) return { refused: 'self-probe' };
  if (r.ts > args.now + PROBE_RESULT_MAX_SKEW_MS) return { refused: 'future' };
  if (args.now - r.ts > args.windowMs) return { refused: 'expired' };
  let ok = false;
  try { ok = args.verify(env.signature, probeResultPayload(r), r.prober); } catch { ok = false; }
  return ok ? { ok: env } : { refused: 'bad-signature' };
}

/** What a set of results is worth for one provider — `CalibrationResult`, plus when its support was measured. */
export interface SharedCalibration extends CalibrationResult {
  /** The oldest timestamp among the results the value rests on (0 when not confident). */
  measuredAt: number;
  /** Counted probers whose newest result carries a throughput half. */
  throughputProbers: number;
  // `throughputBytesPerSec` (from CalibrationResult): the MIN_DISTINCT_PROBERS-th
  // highest of theirs, set only once that many have one — else unmeasured.
}

/**
 * Count and combine results for `provider` (signatures already checked at the
 * boundary; everything else is re-checked here, so a caller's slip cannot
 * count a result twice). `attested(prober)` = the prober's open passed
 * `attestedOpenText`.
 */
export function aggregateProbeResults(
  results: Iterable<ProbeResult>,
  args: { network: string; provider: string; now: number; windowMs: number; attested: (prober: string) => boolean },
): SharedCalibration {
  const newest = new Map<string, ProbeResult>();
  for (const r of results) {
    if (r.network !== args.network || r.provider !== args.provider || r.prober === r.provider) continue;
    if (r.ts > args.now + PROBE_RESULT_MAX_SKEW_MS || args.now - r.ts > args.windowMs) continue;
    if (!args.attested(r.prober)) continue;
    const prev = newest.get(r.prober);
    if (!prev || r.ts > prev.ts) newest.set(r.prober, r);   // one account, once (T3: its own clock only)
  }
  const counted = [...newest.values()].sort((a, b) => b.knee - a.knee || b.ts - a.ts);
  const n = counted.length;
  // Each prober's NEWEST result, throughput or not: an older one cannot stand in.
  const rates = counted.flatMap(r => r.throughput ? [r.throughput.bytesPerSec] : []).sort((a, b) => b - a);
  const base: SharedCalibration = {
    maxConcurrentReads: 0, lowerBoundOnly: false, confident: false, proberBound: false,
    samples: counted.reduce((s, r) => s + r.samples, 0), distinctProbers: n, levelsJudged: 0, measuredAt: 0,
    throughputProbers: rates.length,
    throughputBytesPerSec: rates.length >= MIN_DISTINCT_PROBERS ? rates[MIN_DISTINCT_PROBERS - 1] : undefined,
    reason: `${n} attested prober(s) in the window — needs ${MIN_DISTINCT_PROBERS}`,
  };
  if (n < MIN_DISTINCT_PROBERS) return base;
  const support = counted.slice(0, MIN_DISTINCT_PROBERS);
  const kth = support[MIN_DISTINCT_PROBERS - 1]!;
  const proberBound = kth.knee >= kth.ceiling;
  // A lower bound is still a measurement the provider DID serve; planning
  // against it only over-replicates. It is never rendered as a maximum.
  const lowerBoundOnly = proberBound || kth.knee >= TOP_RUNG;
  const confident = kth.knee > 0 && kth.judged >= 2;
  return {
    ...base,
    maxConcurrentReads: kth.knee,
    lowerBoundOnly,
    proberBound,
    confident,
    levelsJudged: kth.judged,
    measuredAt: confident ? Math.min(...support.map(r => r.ts)) : 0,
    reason: !confident
      ? `${MIN_DISTINCT_PROBERS} of ${n} attested probers agree on no rung above 0`
      : `${MIN_DISTINCT_PROBERS} of ${n} attested probers measured at least ${kth.knee} concurrent`
        + (lowerBoundOnly ? ' — a lower bound' : ''),
  };
}
