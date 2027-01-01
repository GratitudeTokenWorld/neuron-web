/**
 * Does each confirmed holder still have the DATA of a file, not only its root? The hourly spot check asks for the
 * root, which for a large file is only the list of its parts: a holder could drop the parts and keep counting. So the
 * owner also asks for a few bytes at a random place in a random part, and compares them with bytes it knows are right.
 * It finds holders that LOST data. It does not stop one that keeps nothing and fetches the few bytes when asked, from
 * another holder or from the owner itself: nothing is timed (research/2026-12-27/pay-for-holding…).
 */

import { PeerRefusal, type SmokeStore } from '../smoke-store';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { CustodySignals } from '../../engine/content/custody';
import type { PauseStanding } from '../../engine/content/presence-pause';
import { fetchSlice } from './slice-checks';
import { checksFor, Doubts, FULL_PASS_EVERY } from './spot-checks';
import { sharedParts, type TrackedCid } from './types';

/** Bytes asked for. ASSUMED: small beside one packet train, far too many to guess. */
export const DATA_CHECK_BYTES = 16 * 1024;
/** Share of the hourly sweeps in which a file is checked at a holder of few files: about 4 times a day. ASSUMED. */
export const DATA_CHECK_SHARE = 1 / 6;
/** The share at a holder of `files` of this owner: like the root checks, a few files a sweep, and each about weekly (spot-checks.ts). */
export const dataCheckShare = (files: number): number => Math.min(DATA_CHECK_SHARE, checksFor(files) / Math.max(1, files));

/** Slices (≤ 0.8 MB) fetched in a sweep, of all files together. ASSUMED. */
export const SLICES_A_SWEEP = 8;

/** Time one sweep may spend on open failures and passes; files due by chance are few and always asked. */
export const DATA_BUDGET_MS = 2 * 60_000;

/** In memory only. holder → its last pass over all files it has of ours: the sweep it began in, and the files still to ask. */
export class DataCheckMemory {
  sweep = 0;
  pass = new Map<string, { began: number; left: Set<string> }>();
  /** As SpotCheckMemory.doubt; only for files with parts. */
  doubt(pub: string, cids: readonly string[]): void { this.doubts.add(this.pass, this.sweep, pub, cids); }
  private readonly doubts = new Doubts();
}

export interface DataCheckDeps {
  ledger: { providerLedger: Pick<EngineLedger['providerLedger'], 'get'> };
  store: Pick<SmokeStore, 'isStarted' | 'getBlock' | 'fetchBlockFromProvider' | 'fetchRangeFromProvider' | 'verifyBlockIntegrity' | 'replaceBlock'>;
  trackedCids: Map<string, TrackedCid>;
  cidStuckCount: Map<string, number>;
  signals: Pick<CustodySignals, 'recordSuccess' | 'recordFailure' | 'shouldEvict' | 'failuresOf'>;
  /** A paused holder may be unable to read its parts and says so (D33.3): the length of its pause decides, not this. */
  pauseStandingOf: (pub: string) => PauseStanding;
  /** This sweep's root checks found it there. One that is away is left to its lease: here it would lose its place file by file. */
  isThere: (pub: string) => boolean;
  /** Of a file in slices: the name of one this holder should have, at random. */
  sliceOf?: (t: TrackedCid, pub: string) => Promise<string | undefined>;
  /** As SpotCheckDeps.noteDropped. */
  noteDropped?: (cid: string, pub: string) => void;
  memory: DataCheckMemory;
  random?: () => number;
}

/**
 * The streak of data failures, apart from the root's: a root served each hour would clear it. NUL is the separator of
 * CustodySignals' own keys, so `signals.forget(cid)` drops this one too.
 */
export const streak = (cid: string): string => `${cid}\0data`;

/**
 * One sweep, after the spot checks. A file is due at a holder by chance, or at once while that holder has an open
 * failure on it. A failure makes all its other files due too, once a day at most: parts are lost together.
 * Wrong bytes or "not found" evict at once; silence after the usual number of failures in a row. When this device
 * does not have the part itself, it is fetched whole from one holder and hash-checked: at most one a sweep (≤ 8 MB).
 * Its own copy is not taken for right either: before anyone is blamed it is hashed, and a damaged one is replaced.
 */
export async function runDataChecks(deps: DataCheckDeps): Promise<void> {
  const { store, signals, memory, random = Math.random } = deps;
  if (!store.isStarted()) return;
  const sweep = ++memory.sweep, until = Date.now() + DATA_BUDGET_MS;
  let mayFetch = true, slices = SLICES_A_SWEEP;
  const files = new Map<string, number>();
  for (const t of deps.trackedCids.values()) {
    if (t.additionalCids.length > 0) for (const pub of t.confirmedProviders) files.set(pub, (files.get(pub) ?? 0) + 1);
  }
  for (const [pub, pass] of memory.pass) {
    if (!files.has(pub)) memory.pass.delete(pub);
    else for (const cid of pass.left) if (!deps.trackedCids.get(cid)?.confirmedProviders.has(pub)) pass.left.delete(cid);
  }
  const suspect = (pub: string) => {
    if (sweep - (memory.pass.get(pub)?.began ?? -FULL_PASS_EVERY) < FULL_PASS_EVERY) return;
    const left = new Set<string>();
    for (const [cid, t] of deps.trackedCids) if (t.additionalCids.length > 0 && t.confirmedProviders.has(pub)) left.add(cid);
    memory.pass.set(pub, { began: sweep, left });
  };

  // At random, open failures first: a file whose part is not here needs the one fetch of the sweep, and in a fixed order
  // the first files would take it every time.
  const order = [...deps.trackedCids];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  const failing = ([cid, t]: [string, TrackedCid]) => [...t.confirmedProviders].some(pub => signals.failuresOf(streak(cid), pub) > 0);
  for (const [cid, tracked] of [...order.filter(failing), ...order.filter(f => !failing(f))]) {
    const parts = sharedParts(tracked);
    if (parts.length === 0) continue;   // the root is the whole file, and the spot check hashes it
    const holders = [...tracked.confirmedProviders].flatMap(pub => {
      const addr = deps.ledger.providerLedger.get(pub)?.smokeAddr;
      // One that just failed to serve the root is being counted out by the spot check already.
      return addr && signals.failuresOf(cid, pub) === 0 && deps.isThere(pub) && deps.pauseStandingOf(pub) === 'serving' ? [{ pub, addr }] : [];
    });
    if (holders.length === 0) continue;
    // One draw for the file, so holders of equal share are asked together, for the same bytes.
    const draw = random(), late = Date.now() >= until;
    const due = holders.filter(({ pub }) => draw < dataCheckShare(files.get(pub) ?? 1)
      || (!late && (signals.failuresOf(streak(cid), pub) > 0 || memory.pass.get(pub)?.left.has(cid))));
    if (due.length === 0) continue;

    const drop = (pub: string, why: string) => {
      console.warn(`[StorageManager] ${pub.slice(0, 12)}… no longer counts for ${cid.slice(0, 16)}…: ${why}`);
      tracked.confirmedProviders.delete(pub);
      deps.cidStuckCount.delete(cid);   // repair runs promptly
      tracked.lastDistributed = 0;
    };
    const wrong = (pub: string) => { suspect(pub); signals.recordFailure(streak(cid), pub); deps.noteDropped?.(cid, pub); drop(pub, 'it sent wrong bytes for a part of the file'); };
    const missed = (pub: string, refused: boolean) => {
      suspect(pub);
      const n = signals.recordFailure(streak(cid), pub);
      if (refused) { deps.noteDropped?.(cid, pub); drop(pub, 'it says it does not have a part of the file'); }
      else if (signals.shouldEvict(streak(cid), pub)) drop(pub, `it did not give a part of the file ${n} times in a row`);
    };

    if (tracked.slices) {
      // Each has its own, which bears its name: no copy here is needed to see that it is right. In another order each time, for not all may be asked.
      for (const { pub, addr } of due.map(h => ({ ...h, r: random() })).sort((a, b) => a.r - b.r)) {
        const cidOf = slices > 0 ? await deps.sliceOf?.(tracked, pub) : undefined;
        if (!cidOf) continue;
        slices--;
        const is = await fetchSlice(store, addr, cidOf);
        memory.pass.get(pub)?.left.delete(cid);
        if (is === 'right') signals.recordSuccess(streak(cid), pub); else if (is === 'wrong') wrong(pub); else missed(pub, is === 'gone');
      }
      continue;
    }

    const part = parts[Math.floor(random() * parts.length)]!;
    /** The part whole from a random holder, hash-checked; null when none may be fetched or that holder failed. */
    const fetchWhole = async (): Promise<{ from: string; bytes: Uint8Array } | null> => {
      if (!mayFetch) return null;
      mayFetch = false;
      const { pub, addr } = holders[Math.floor(random() * holders.length)]!;
      let bytes: Uint8Array;
      try { bytes = await store.fetchBlockFromProvider(addr, part, 60_000); } catch (e) { missed(pub, e instanceof PeerRefusal); return null; }
      if (!await store.verifyBlockIntegrity(part, bytes)) { wrong(pub); return null; }
      signals.recordSuccess(streak(cid), pub);
      return { from: pub, bytes };
    };

    const local = await store.getBlock(part).catch(() => null);
    const fetched = local?.byteLength ? null : await fetchWhole();
    const right = local?.byteLength ? local : fetched?.bytes;
    if (!right?.byteLength) continue;

    const start = Math.floor(random() * Math.max(1, right.byteLength - DATA_CHECK_BYTES + 1));
    const want = right.subarray(start, start + DATA_CHECK_BYTES);
    const answers = await Promise.all(due.filter(h => h.pub !== fetched?.from).map(async ({ pub, addr }) => {
      let refused = false;
      const got = await store.fetchRangeFromProvider(addr, part, start, start + want.byteLength).catch(e => { refused = e instanceof PeerRefusal; return null; });
      return { pub, got, refused, same: got?.byteLength === want.byteLength && got.every((b, i) => b === want[i]) };
    }));

    if (!fetched && answers.some(a => !a.same) && !await store.verifyBlockIntegrity(part, right)) {
      console.warn(`[StorageManager] this device's own copy of a part of ${cid.slice(0, 16)}… is damaged: nobody is judged by it`);
      const good = await fetchWhole();
      if (good) await store.replaceBlock(part, good.bytes).catch(e => console.warn('[StorageManager] the damaged part could not be replaced:', e));
      continue;
    }
    for (const { pub } of due) memory.pass.get(pub)?.left.delete(cid);
    for (const { pub, got, same, refused } of answers) {
      if (same) signals.recordSuccess(streak(cid), pub);
      else if (got) wrong(pub);
      else missed(pub, refused);
    }
  }
}
