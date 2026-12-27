/**
 * Does each confirmed holder still have the DATA of a file, not only its root? The hourly spot check asks for the
 * root, which for a large file is only the list of its parts: a holder could drop the parts and keep counting. So the
 * owner also asks for a few bytes at a random place in a random part, and compares them with bytes it knows are right.
 * It finds holders that LOST data. It does not stop one that keeps nothing and fetches the few bytes when asked, from
 * another holder or from the owner itself: nothing is timed (research/2026-12-27/pay-for-holding…).
 */

import type { SmokeStore } from '../smoke-store';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { CustodySignals } from '../../engine/content/custody';
import type { PauseStanding } from '../../engine/content/presence-pause';
import type { TrackedCid } from './types';

/** Bytes asked for. ASSUMED: small beside one packet train, far too many to guess. */
export const DATA_CHECK_BYTES = 16 * 1024;
/**
 * Share of the hourly sweeps in which a file is checked: about 4 times a day. ASSUMED. Every answer of a node on an S3
 * account is a paid read, so hourly checks of each file would spend its budget (STORAGE-NODE.md).
 */
export const DATA_CHECK_SHARE = 1 / 6;

export interface DataCheckDeps {
  ledger: { providerLedger: Pick<EngineLedger['providerLedger'], 'get'> };
  store: Pick<SmokeStore, 'isStarted' | 'getBlock' | 'fetchBlockFromProvider' | 'fetchRangeFromProvider' | 'verifyBlockIntegrity' | 'replaceBlock'>;
  trackedCids: Map<string, TrackedCid>;
  cidStuckCount: Map<string, number>;
  signals: Pick<CustodySignals, 'recordSuccess' | 'recordFailure' | 'shouldEvict' | 'failuresOf'>;
  /** A paused holder may be unable to read its parts and says so (D33.3): the length of its pause decides, not this. */
  pauseStandingOf: (pub: string) => PauseStanding;
  random?: () => number;
}

/**
 * The streak of data failures, apart from the root's: a root served each hour would clear it. NUL is the separator of
 * CustodySignals' own keys, so `signals.forget(cid)` drops this one too.
 */
export const streak = (cid: string): string => `${cid}\0data`;

/**
 * One sweep, after the spot checks. A file is due by chance, or at once while a holder of it has an open failure.
 * Wrong bytes evict at once; silence or "not found" after the usual number of failures in a row. When this device
 * does not have the part itself, it is fetched whole from one holder and hash-checked: at most one a sweep (≤ 8 MB).
 * Its own copy is not taken for right either: before anyone is blamed it is hashed, and a damaged one is replaced.
 */
export async function runDataChecks(deps: DataCheckDeps): Promise<void> {
  const { store, signals, random = Math.random } = deps;
  if (!store.isStarted()) return;
  let mayFetch = true;

  for (const [cid, tracked] of deps.trackedCids) {
    const parts = tracked.additionalCids;
    if (parts.length === 0) continue;   // the root is the whole file, and the spot check hashes it
    const holders = [...tracked.confirmedProviders].flatMap(pub => {
      const addr = deps.ledger.providerLedger.get(pub)?.smokeAddr;
      // One that just failed to serve the root is being counted out by the spot check already.
      return addr && signals.failuresOf(cid, pub) === 0 && deps.pauseStandingOf(pub) === 'serving' ? [{ pub, addr }] : [];
    });
    if (holders.length === 0) continue;
    const failing = holders.some(h => signals.failuresOf(streak(cid), h.pub) > 0);
    if (!failing && random() >= DATA_CHECK_SHARE) continue;

    const drop = (pub: string, why: string) => {
      console.warn(`[StorageManager] ${pub.slice(0, 12)}… no longer counts for ${cid.slice(0, 16)}…: ${why}`);
      tracked.confirmedProviders.delete(pub);
      deps.cidStuckCount.delete(cid);   // repair runs promptly
      tracked.lastDistributed = 0;
    };
    const wrong = (pub: string) => { signals.recordFailure(streak(cid), pub); drop(pub, 'it sent wrong bytes for a part of the file'); };
    const missed = (pub: string) => {
      const n = signals.recordFailure(streak(cid), pub);
      if (signals.shouldEvict(streak(cid), pub)) drop(pub, `it did not give a part of the file ${n} times in a row`);
    };

    const part = parts[Math.floor(random() * parts.length)]!;
    /** The part whole from a random holder, hash-checked; null when none may be fetched or that holder failed. */
    const fetchWhole = async (): Promise<{ from: string; bytes: Uint8Array } | null> => {
      if (!mayFetch) return null;
      mayFetch = false;
      const { pub, addr } = holders[Math.floor(random() * holders.length)]!;
      let bytes: Uint8Array;
      try { bytes = await store.fetchBlockFromProvider(addr, part, 60_000); } catch { missed(pub); return null; }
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
    const answers = await Promise.all(holders.filter(h => h.pub !== fetched?.from).map(async ({ pub, addr }) => {
      const got = await store.fetchRangeFromProvider(addr, part, start, start + want.byteLength).catch(() => null);
      return { pub, got, same: got?.byteLength === want.byteLength && got.every((b, i) => b === want[i]) };
    }));

    if (!fetched && answers.some(a => !a.same) && !await store.verifyBlockIntegrity(part, right)) {
      console.warn(`[StorageManager] this device's own copy of a part of ${cid.slice(0, 16)}… is damaged: nobody is judged by it`);
      const good = await fetchWhole();
      if (good) await store.replaceBlock(part, good.bytes).catch(e => console.warn('[StorageManager] the damaged part could not be replaced:', e));
      continue;
    }
    for (const { pub, got, same } of answers) {
      if (same) signals.recordSuccess(streak(cid), pub);
      else if (got) wrong(pub);
      else missed(pub);
    }
  }
}
