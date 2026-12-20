/**
 * D22 — co-holder audits and hollow copies (research, 2026-12-21; nothing
 * decided, nothing built). Write-up:
 * docs/research/2026-12-21/D22-paying-for-holding.md §4–§5.
 *
 * Lucian's idea: each of the ≥ 10 holders of a file asks the others for the
 * hash of a random piece every 24 hours. Modelled here as a salted-hash
 * challenge — the checker holds the bytes, so it sends `(cid, ranges, nonce)`
 * and compares `H(nonce ‖ bytes)` with its own; nothing zero-knowledge is
 * needed and no file data crosses the wire. A HOLLOW holder is one that is
 * listed (and would be paid) without keeping the bytes; it BORROWS a piece
 * from a real holder when challenged.
 *
 * ## Hypotheses and falsifiers
 *
 * - **H-22g** — an audit catches a holder that has neither the bytes nor a
 *   source within days at any sampling rate, and never catches one with a
 *   reliable source. *Falsified if* days-to-evict with a 99.9 % source is
 *   under a year at one challenge a day, or over a week with no source.
 * - **H-22h** — the response deadline cannot separate borrowing from holding
 *   at any piece size an honest phone can answer. *Falsified if* a deadline
 *   exists that an ASSUMED slow honest device meets and a borrower on an
 *   ASSUMED home uplink misses.
 * - **H-22i** — borrowing costs bandwidth, not money, on a flat-rate link: the
 *   audit prices hollow copies only for metered devices. *Falsified if* the
 *   break-even file size on a flat-rate class is above zero.
 * - **H-22j** — "ask every co-holder of every file every day" is
 *   `O(files held)` connections a day, too many for a phone holding small
 *   files; a fixed daily budget keeps the load constant and still finds a
 *   mostly-hollow holder in under a day. *Falsified if* the every-pair load
 *   for a 10 GiB phone of 3 MiB files is under 1,000 dials a day.
 * - **H-22k** — observed co-failure merges a hollow holder with a phone-class
 *   accomplice within days and with a server-class one never (inside the
 *   7-day evidence window). *Falsified if* the shipping `FailureCorrelation`
 *   merges the server pair, or fails to merge the phone pair in 30 days.
 * - **H-22l** — durability falls with the SHARE of hollow holders, not with
 *   their detection: at share x a file keeps ~10(1−x) real copies and the
 *   counted stock still reads 10. *Falsified if* the measured mean real
 *   copies at x = 0.5 is above 6.
 *
 * ## Inputs
 *
 * CODE — `GET /block/<cid>` (src/network/smoke/block-server.ts:128–163)
 * serves any peer, with Range, and takes no requester identity; the spot-check
 * deadline is 8 s (storage/spot-checks.ts, calibration-book.ts:277);
 * `FAILURES_BEFORE_EVICTION` = 2; the lease, `planRepair` and
 * `FailureCorrelation` are the shipping ones. MEASURED — SHA-256 throughput
 * of the engine's own hash on this machine; challenge bytes from the block
 * codec's writer. ASSUMED — the audit protocol itself, every device class
 * figure (`DEVICE_CLASSES`), file-size mixes, churn. DERIVED — the tables.
 */

import { challengesForConfidence, FAILURES_BEFORE_EVICTION } from '../content/custody-sampling.js';
import { FailureCorrelation, observationBucketMs } from '../content/failure-domain.js';
import { planRepair, REDUNDANCY_TARGET, RELEASE_AT, MIN_REPLICAS } from '../content/custody.js';
import { MAX_OFFLINE_MS } from '../content/provider-ledger.js';
import { GB_BYTES } from '../content/storage-settlement.js';
import { Writer } from '../core/block-codec.js';
import { hash } from '../core/hash.js';

export const MiB = 1024 * 1024;
export const GiB = GB_BYTES;
/** CODE: the owner's spot-check fetch deadline today. */
export const AUDIT_DEADLINE_MS = 8_000;
/** Listed co-holders of a file besides oneself, at the floor of ten copies. */
export const CO_HOLDERS = REDUNDANCY_TARGET - 1;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── 1. The challenge on the wire (MEASURED with the codec's writer) ──────────

/** Bytes of one challenge and its answer, before transport framing. */
export function challengeWireBytes(pieces: number): { request: number; response: number } {
  const w = new Writer();
  w.u8(1);                                                  // version
  w.hex('ab'.repeat(32), 32, 'cid');                        // the file's digest
  w.uv(pieces, 'pieces');
  for (let i = 0; i < pieces; i++) { w.uv(15 * GiB + i, 'offset'); w.uv(MiB, 'length'); }
  w.hex('cd'.repeat(16), 16, 'nonce');
  // One hash over all the pieces: the answer does not grow with them.
  return { request: w.done().length, response: 32 };
}

/** MEASURED: SHA-256 bytes per second of the engine's hash on this machine. */
export function measureHashThroughput(bytes = 8 * MiB, rounds = 3): number {
  const buf = new Uint8Array(bytes);
  for (let i = 0; i < buf.length; i += 4096) buf[i] = i & 0xff;
  let best = Infinity;
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now();
    hash(buf);
    best = Math.min(best, performance.now() - t0);
  }
  return bytes / (best / 1000);
}

// ── 2. Device classes (ASSUMED — every figure is a parameter) ────────────────

export interface DeviceClass {
  name: string;
  /** Hash speed relative to the machine the sim runs on. */
  hashFactor: number;
  downlinkMbps: number;
  uplinkMbps: number;
  /** USD per GiB per month of the storage it would hold on (purchase price over its life). */
  diskUsdPerGiBMonth: number;
  /** Marginal USD per GiB it DOWNLOADS (what a borrower pays); 0 = flat rate or free ingress. */
  fetchUsdPerGiB: number;
  /** Marginal USD per GiB it UPLOADS (what a source pays to be borrowed from). */
  serveUsdPerGiB: number;
  /** Share of 4-hour buckets it answers in. */
  uptime: number;
  /** GiB it would offer. */
  offeredGiB: number;
}

/**
 * ASSUMED, none measured here. Disk: phone flash $0.35/GiB over 36 months;
 * SD card $0.10/GiB over 36; HDD $0.015/GiB over 60; cloud block storage
 * $0.02/GiB-month. Bandwidth: metered mobile $1/GiB both ways; home links flat;
 * cloud ingress free, egress $0.05/GiB.
 */
export const DEVICE_CLASSES: readonly DeviceClass[] = [
  { name: 'phone (mobile data)', hashFactor: 0.3, downlinkMbps: 20, uplinkMbps: 5, diskUsdPerGiBMonth: 0.0097, fetchUsdPerGiB: 1, serveUsdPerGiB: 1, uptime: 0.6, offeredGiB: 10 },
  { name: 'phone (wifi)', hashFactor: 0.3, downlinkMbps: 50, uplinkMbps: 10, diskUsdPerGiBMonth: 0.0097, fetchUsdPerGiB: 0, serveUsdPerGiB: 0, uptime: 0.6, offeredGiB: 10 },
  { name: 'single-board computer', hashFactor: 0.1, downlinkMbps: 50, uplinkMbps: 10, diskUsdPerGiBMonth: 0.0028, fetchUsdPerGiB: 0, serveUsdPerGiB: 0, uptime: 0.95, offeredGiB: 32 },
  { name: 'laptop', hashFactor: 1, downlinkMbps: 100, uplinkMbps: 20, diskUsdPerGiBMonth: 0.0017, fetchUsdPerGiB: 0, serveUsdPerGiB: 0, uptime: 0.8, offeredGiB: 100 },
  { name: 'desktop / NAS', hashFactor: 1, downlinkMbps: 100, uplinkMbps: 20, diskUsdPerGiBMonth: 0.00025, fetchUsdPerGiB: 0, serveUsdPerGiB: 0, uptime: 0.95, offeredGiB: 1_000 },
  { name: 'cloud server', hashFactor: 1, downlinkMbps: 1_000, uplinkMbps: 1_000, diskUsdPerGiBMonth: 0.02, fetchUsdPerGiB: 0, serveUsdPerGiB: 0.05, uptime: 0.999, offeredGiB: 10_000 },
];

/** ASSUMED file-size mixes (mean bytes per file held). */
export const FILE_MIXES = {
  photos: 3 * MiB,
  mixed: 64 * MiB,
  video: 1 * GiB,
} as const;

// ── 3. Audit load per node ───────────────────────────────────────────────────

export type Cadence =
  /** Lucian's wording: every holder asks every other holder of every file, once a day. */
  | { kind: 'every-pair-daily' }
  /** A fixed number of challenges a node sends per day, spread over its (file, co-holder) pairs. */
  | { kind: 'budget'; perDay: number };

export interface AuditLoadArgs {
  heldBytes: number;
  meanFileBytes: number;
  /** Providers in the network: bounds the distinct peers a node shares files with. */
  fleet: number;
  cadence: Cadence;
  /** Pieces per challenge, and bytes per piece (clipped to the file). */
  pieces: number;
  pieceBytes: number;
  /** Hash speed of this device, bytes per second. */
  hashBytesPerSec: number;
}

export interface AuditLoad {
  files: number;
  /** (file, co-holder) pairs: 9 per file. */
  pairs: number;
  /** Distinct peers behind those pairs. */
  distinctPeers: number;
  /** Challenges sent per day (the same number arrive, in a fleet of similar nodes). */
  challengesPerDay: number;
  /** Request + response bytes per day, both directions. */
  wireBytesPerDay: number;
  /** Bytes read from disk and hashed per day: answering, and checking against the own copy. */
  hashedBytesPerDay: number;
  cpuSecondsPerDay: number;
  /** Peers dialled per day (a challenge to a peer already connected reuses the link — ASSUMED not, worst case). */
  dialsPerDay: number;
  /** Days between two audits of one holder's copy of one file, by its nine co-holders together. */
  slotIntervalDays: number;
  /** Per-pair state a node keeps: one entry per distinct peer, removed when the last shared file goes. */
  stateEntries: number;
}

/** Expected distinct co-holders when `picks` holder slots are drawn from `fleet − 1` other nodes. */
export function distinctPeers(picks: number, fleet: number): number {
  const others = Math.max(1, fleet - 1);
  return others * (1 - Math.pow(1 - 1 / others, picks));
}

export function auditLoad(a: AuditLoadArgs): AuditLoad {
  const files = Math.max(1, Math.round(a.heldBytes / a.meanFileBytes));
  const pairs = files * CO_HOLDERS;
  const peers = distinctPeers(pairs, a.fleet);
  const sent = a.cadence.kind === 'every-pair-daily' ? pairs : Math.min(pairs, a.cadence.perDay);
  const wire = challengeWireBytes(a.pieces);
  const perChallenge = a.pieces * Math.min(a.pieceBytes, a.meanFileBytes);
  // Each challenge is hashed twice: by the node answering, and by the checker over its own copy.
  // A node sends `sent` (checks) and receives `sent` (answers).
  const hashed = 2 * sent * perChallenge;
  return {
    files, pairs, distinctPeers: peers,
    challengesPerDay: sent,
    wireBytesPerDay: 2 * sent * (wire.request + wire.response),
    hashedBytesPerDay: hashed,
    cpuSecondsPerDay: hashed / a.hashBytesPerSec,
    dialsPerDay: Math.min(sent, peers) * 2,
    slotIntervalDays: pairs / (sent * CO_HOLDERS),
    stateEntries: peers,
  };
}

// ── 4. Detection ─────────────────────────────────────────────────────────────

/**
 * Chance one challenge of `pieces` pieces is answered: a piece is held with
 * probability `heldFraction`, else borrowed in time with probability
 * `sourceAvailability`.
 */
export function passProbability(heldFraction: number, sourceAvailability: number, pieces: number): number {
  const p = heldFraction + (1 - heldFraction) * sourceAvailability;
  return Math.pow(Math.min(1, Math.max(0, p)), pieces);
}

/** A source is reachable if any of `sources` holders with `uptime` each is up. */
export function sourceAvailability(uptime: number, sources: number): number {
  return 1 - Math.pow(1 - uptime, Math.max(0, sources));
}

/** Days until the first failed challenge is seen with `confidence` (shipping `challengesForConfidence`). */
export function daysToFirstFailure(args: { pass: number; challengesPerDay: number; confidence: number }): number {
  if (args.pass >= 1) return Infinity;
  return challengesForConfidence(args.pass, args.confidence) / args.challengesPerDay;
}

/**
 * Expected challenges until `FAILURES_BEFORE_EVICTION` consecutive failures —
 * the shipping eviction rule — when each fails with probability q:
 * Σ q⁻ⁱ for i = 1…n.
 */
export function expectedChallengesToEviction(pass: number, consecutive = FAILURES_BEFORE_EVICTION): number {
  const q = 1 - pass;
  if (q <= 0) return Infinity;
  let sum = 0;
  for (let i = 1; i <= consecutive; i++) sum += Math.pow(q, -i);
  return sum;
}

/** The same by simulation (seeded) — the cross-check on the formula. */
export function simulateEviction(args: { pass: number; trials: number; seed: number; cap?: number }): number {
  const rand = rng(args.seed);
  const cap = args.cap ?? 10_000_000;
  let total = 0;
  for (let t = 0; t < args.trials; t++) {
    let streak = 0, n = 0;
    while (streak < FAILURES_BEFORE_EVICTION && n < cap) {
      n++;
      streak = rand() < args.pass ? 0 : streak + 1;
    }
    total += n;
  }
  return total / args.trials;
}

// ── 5. Borrowing: bandwidth against disk, and the deadline ───────────────────

/** Bytes a hollow holder fetches per day to answer for one file it does not keep. */
export function borrowBytesPerDay(args: { challengesOnFilePerDay: number; pieces: number; pieceBytes: number; fileBytes: number }): number {
  return args.challengesOnFilePerDay * args.pieces * Math.min(args.pieceBytes, args.fileBytes);
}

export interface BreakEven {
  holdUsdPerMonth: number;
  borrowUsdPerMonth: number;
  cheaper: 'hold' | 'borrow';
  /** Files larger than this are cheaper to borrow than to hold on this device (bytes); 0 = every file. */
  breakEvenFileBytes: number;
  /** Borrowed bytes per month as a multiple of the file. */
  borrowedPerMonthOverFile: number;
  /** What serving those bytes costs a source of this class per month. */
  sourceUsdPerMonth: number;
}

/** Holding a file against answering for it by borrowing, on one device class (ASSUMED prices). */
export function borrowBreakEven(d: DeviceClass, args: { fileBytes: number; challengesOnFilePerDay: number; pieces: number; pieceBytes: number }): BreakEven {
  const borrowed = 30 * borrowBytesPerDay(args);
  const hold = (args.fileBytes / GiB) * d.diskUsdPerGiBMonth;
  const borrow = (borrowed / GiB) * d.fetchUsdPerGiB;
  // Above this size the piece is `pieceBytes` whatever the file: borrow cost is flat, hold cost grows.
  const flat = 30 * args.challengesOnFilePerDay * args.pieces * args.pieceBytes;
  return {
    holdUsdPerMonth: hold,
    borrowUsdPerMonth: borrow,
    cheaper: borrow < hold ? 'borrow' : 'hold',
    breakEvenFileBytes: d.diskUsdPerGiBMonth > 0 ? (flat * d.fetchUsdPerGiB) / d.diskUsdPerGiBMonth : Infinity,
    borrowedPerMonthOverFile: borrowed / args.fileBytes,
    sourceUsdPerMonth: (borrowed / GiB) * d.serveUsdPerGiB,
  };
}

/** GiB a device can claim to hold without holding any, bounded only by its downlink, when `auditedFractionPerDay` of claimed bytes is challenged daily. */
export function proxyCapacityGiB(downlinkMbps: number, auditedFractionPerDay: number): number {
  const perDay = (downlinkMbps * 1e6 / 8) * 86_400;
  return perDay / auditedFractionPerDay / GiB;
}

/** Milliseconds to answer a challenge of `bytes`: from the own disk, or fetched first from a source. */
export function answerMs(args: { bytes: number; hashBytesPerSec: number; diskBytesPerSec: number; rttMs: number; wakeMs?: number; sourceUplinkMbps?: number; sourceRttMs?: number }): number {
  const local = (args.bytes / args.diskBytesPerSec + args.bytes / args.hashBytesPerSec) * 1000 + args.rttMs + (args.wakeMs ?? 0);
  if (args.sourceUplinkMbps === undefined) return local;
  // Borrowed: no disk read, but the bytes cross the source's uplink first.
  return (args.bytes / args.hashBytesPerSec) * 1000 + args.rttMs + (args.bytes * 8 / (args.sourceUplinkMbps * 1e6)) * 1000 + (args.sourceRttMs ?? 0);
}

// ── 6. What the source sees ──────────────────────────────────────────────────

/**
 * Reads a real holder serves for a hollow one, per shared file per day, and
 * their share of all reads of that file it serves. With open reads the hollow
 * holder spreads its fetches over every real holder, from a key nobody can
 * tie to it; with authenticated reads and the no-serve-to-co-holders rule one
 * accomplice serves them all.
 */
export function sourceReadPattern(args: { challengesOnFilePerDay: number; pieces: number; sources: number; organicReadsPerDay: number }): { borrowReadsPerSourcePerDay: number; shareOfReads: number } {
  const per = (args.challengesOnFilePerDay * args.pieces) / Math.max(1, args.sources);
  return { borrowReadsPerSourcePerDay: per, shareOfReads: per / (per + args.organicReadsPerDay) };
}

// ── 7. Co-failure: does the owner's evidence merge a hollow holder with its source? ──

/**
 * Days until the shipping `FailureCorrelation` reports the hollow holder and
 * its one accomplice as the same failure domain, observing both once per
 * 4-hour bucket; Infinity if not within `maxDays`. The hollow holder answers
 * only while BOTH are up.
 */
export function daysToMerge(args: { accompliceUptime: number; hollowUptime: number; independent?: boolean; maxDays: number; seed: number }): number {
  const rand = rng(args.seed);
  const corr = new FailureCorrelation();
  const bucket = observationBucketMs();
  const perDay = Math.round((24 * 3600 * 1000) / bucket);
  for (let b = 0; b < args.maxDays * perDay; b++) {
    const now = b * bucket + 1;
    const accUp = rand() < args.accompliceUptime;
    const ownUp = rand() < args.hollowUptime;
    corr.record('accomplice', accUp, now);
    // The control: two honest holders with the same uptimes fail independently.
    corr.record('hollow', args.independent ? ownUp : ownUp && accUp, now);
    if (corr.sameDomain('hollow', 'accomplice')) return (b + 1) / perDay;
  }
  return Infinity;
}

/** Share of `trials` runs merged within `maxDays`, and the median day among those. */
export function mergeStats(args: { accompliceUptime: number; hollowUptime: number; independent?: boolean; maxDays: number; trials: number }): { merged: number; medianDays: number } {
  const days: number[] = [];
  for (let t = 0; t < args.trials; t++) {
    const d = daysToMerge({ ...args, seed: 1000 + t });
    if (Number.isFinite(d)) days.push(d);
  }
  days.sort((a, b) => a - b);
  return { merged: days.length / args.trials, medianDays: days.length ? days[Math.floor(days.length / 2)]! : Infinity };
}

// ── 8. Durability with hollow copies (shipping planRepair + lease) ───────────

export interface HollowScenario {
  objects: number;
  fleet: number;
  /** Share of nodes that keep no bytes and answer by borrowing. */
  hollowShare: number;
  churnPerTick: number;
  rejoinPerTick: number;
  repairPerTick: number;
  /** One tick = one hour. */
  ticks: number;
  seed?: number;
}

export interface HollowStats {
  /** Mean holders the owner counts as live, at the end (the number on its screen). */
  meanCounted: number;
  /** Mean holders that really keep the bytes and hold a live lease, over the run. */
  meanReal: number;
  minReal: number;
  /** Share of object-hours with fewer real copies than the handoff floor (5) / the safe-to-close floor (2). */
  belowRelease: number;
  belowMin: number;
  /** Objects that at some hour had NO real live copy: every hollow holder fails with them. */
  everZeroReal: number;
}

/**
 * `sim/repair.ts` with one change: a share of the fleet is hollow. A hollow
 * holder counts as live while its lease is and at least one REAL holder of the
 * object is online to borrow from; the owner cannot tell it from a real one,
 * so repair (the shipping `planRepair`) places on real and hollow candidates
 * alike. A placement needs an online real source.
 */
export function runHollowScenario(cfg: HollowScenario): HollowStats {
  const { objects, fleet, hollowShare, churnPerTick, rejoinPerTick, repairPerTick, ticks } = cfg;
  const rand = rng(cfg.seed ?? 1);
  const leaseTicks = Math.round(MAX_OFFLINE_MS / 3_600_000);
  const hollow = Array.from({ length: fleet }, () => rand() < hollowShare);
  const offlineFor = new Int32Array(fleet);
  const online = (n: number) => offlineFor[n] === 0;
  const leaseLive = (n: number) => offlineFor[n]! < leaseTicks;
  const holders: Set<number>[] = Array.from({ length: objects }, () => new Set());
  for (let o = 0; o < objects; o++) {
    // A random initial assignment: the mix of real and hollow is the fleet's.
    while (holders[o]!.size < REDUNDANCY_TARGET) holders[o]!.add(Math.floor(rand() * fleet));
  }
  const realOnline = (o: number) => { for (const n of holders[o]!) if (!hollow[n] && online(n)) return true; return false; };
  const counted = (n: number, src: boolean) => leaseLive(n) && (!hollow[n] || src);

  let realSum = 0, belowRelease = 0, belowMin = 0, minReal = REDUNDANCY_TARGET;
  const zero = new Set<number>();
  for (let t = 0; t < ticks; t++) {
    for (let n = 0; n < fleet; n++) {
      if (online(n)) { if (rand() < churnPerTick) offlineFor[n] = 1; }
      else if (rand() < rejoinPerTick) offlineFor[n] = 0;
      else offlineFor[n] = offlineFor[n]! + 1;
    }
    let budget = repairPerTick;
    for (let i = 0; i < objects; i++) {
      const o = (i + t) % objects;
      const src = realOnline(o);
      const candidates: string[] = [];
      const start = Math.floor(rand() * fleet);
      for (let j = 0; j < fleet && candidates.length < REDUNDANCY_TARGET * 2; j++) {
        const n = (start + j) % fleet;
        if (online(n) && !holders[o]!.has(n)) candidates.push(String(n));
      }
      const plan = planRepair({
        holders: [...holders[o]!].map(String),
        isLive: (p) => counted(Number(p), src),
        candidates,
      });
      for (const gone of plan.drop) holders[o]!.delete(Number(gone));
      for (const add of plan.add) {
        if (budget <= 0 || !src) break;                // nothing to copy from
        budget--;
        holders[o]!.add(Number(add));
      }
      let real = 0;
      for (const n of holders[o]!) if (!hollow[n] && leaseLive(n)) real++;
      realSum += real;
      if (real < RELEASE_AT) belowRelease++;
      if (real < MIN_REPLICAS) belowMin++;
      if (real === 0) zero.add(o);
      if (real < minReal) minReal = real;
    }
  }
  let countedSum = 0;
  for (let o = 0; o < objects; o++) {
    const src = realOnline(o);
    for (const n of holders[o]!) if (counted(n, src)) countedSum++;
  }
  const cells = objects * ticks;
  return {
    meanCounted: countedSum / objects,
    meanReal: realSum / cells,
    minReal,
    belowRelease: belowRelease / cells,
    belowMin: belowMin / cells,
    everZeroReal: zero.size,
  };
}

export { FAILURES_BEFORE_EVICTION, REDUNDANCY_TARGET, RELEASE_AT, MIN_REPLICAS };
