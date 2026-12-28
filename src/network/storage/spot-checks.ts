/**
 * Owner-side spot checks: ask each holder of this owner's files for the roots of a FEW of them and hash-check the
 * answers. The results are the evidence everything else runs on — liveness (the lease), co-failure (domains),
 * calibration level 1, the displayed score — because only the owner's own observations count (DECISIONS.md D7). The
 * receipt it signs stays here: no one else is told (D8).
 *
 * The work is per HOLDER, not per file: a device that keeps files of many uploaders would otherwise answer mostly
 * checks (each file at each holder was asked for every hour). What a sample can miss is one lost file among many, so
 * every file comes round (`COVER_SWEEPS`), and one miss at a holder that answers opens a pass over all it has of ours.
 * Part of each sample is drawn blind: a holder sees every question, so with the oldest-first part alone it could keep
 * only the few files due next.
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import { PeerRefusal, type SmokeStore } from '../smoke-store';
import { REDUNDANCY_TARGET, type CustodySignals } from '../../engine/content/custody';
import { signReceipt } from './receipts';
import { isOtherDevice } from './selection';
import type { StorageReceipt, TrackedCid } from './types';

/** Files asked of one holder in one sweep, at least. ASSUMED: enough samples a day for latency and co-failure. */
export const CHECKS_PER_HOLDER = 4;
/** Of those, drawn at random from all it has; the rest are the ones asked longest ago. */
export const BLIND_CHECKS = 2;
/** Sweeps within which every file of a holder is asked for once: a week of hourly sweeps if this device stays on, up to six in a large
 * network, whose sweeps are up to 6 h apart (`pollIntervalMs`). ASSUMED. */
export const COVER_SWEEPS = 168;
/** Sweeps between two full passes at one holder: failing one file an hour must not buy an hourly pass. */
export const FULL_PASS_EVERY = 24;
/** Time one holder may take in one sweep: the next holders wait for it, and their leases with them. The rest of a pass is carried over. */
export const HOLDER_BUDGET_MS = 2 * 60_000;
/** Holders asked at the same time. */
const HOLDERS_AT_ONCE = 8;

/** How many of the `files` a holder has are asked for in one sweep. */
export const checksFor = (files: number): number => Math.min(files, Math.max(CHECKS_PER_HOLDER, BLIND_CHECKS + Math.ceil(files / COVER_SWEEPS)));

/** What the last sweeps asked, in memory only: after a restart the order starts at random. Each sweep keeps only the pairs that still exist. */
export class SpotCheckMemory {
  sweep = 0;
  /** `cid pub` → the sweep it was last asked in. */
  asked = new Map<string, number>();
  /** holder → its last full pass: the sweep it began in, and the files still to ask. */
  fullPass = new Map<string, { began: number; left: Set<string> }>();
  /** Holders whose lease the last sweep renewed. */
  there = new Set<string>();

  /** `pub` did not say whether it has these files (shelf-checks.ts): each is asked for by a fetch, once a day at most. */
  doubt(pub: string, cids: readonly string[]): void { this.doubts.add(this.fullPass, this.sweep, pub, cids); }
  private readonly doubts = new Doubts();
}

/** Adds doubted files to a holder's pass, each once in FULL_PASS_EVERY sweeps: a slow holder says nothing every hour. */
export class Doubts {
  private readonly at = new Map<string, number>();

  add(passes: Map<string, { began: number; left: Set<string> }>, sweep: number, pub: string, cids: readonly string[]): void {
    for (const [k, was] of this.at) if (sweep - was >= FULL_PASS_EVERY) this.at.delete(k);
    const due = cids.filter(cid => !this.at.has(`${cid} ${pub}`));
    if (due.length === 0) return;
    const pass = passes.get(pub) ?? { began: sweep, left: new Set<string>() };
    passes.set(pub, pass);
    for (const cid of due) { pass.left.add(cid); this.at.set(`${cid} ${pub}`, sweep); }
  }
}

export interface SpotCheckDeps {
  ledger: Pick<EngineLedger, 'getStorageProviders' | 'providerLedger'>;
  store: Pick<SmokeStore, 'isStarted' | 'fetchBlockFromProvider' | 'verifyBlockIntegrity'>;
  localKeys: Map<string, KeyPair>;
  trackedCids: Map<string, TrackedCid>;
  /** Re-replication backoff per CID; cleared on eviction so repair runs promptly. */
  cidStuckCount: Map<string, number>;
  signals: CustodySignals;
  recordCoFailure: (pub: string, ok: boolean) => void;
  recordProbe: (pub: string, level: number, ok: boolean, latencyMs: number) => void;
  liveHolderCount: (confirmed: Iterable<string>) => number;
  handleReceipt: (receipt: StorageReceipt) => Promise<void>;
  /** It said, or was shown, that it does not have a file it held: others are asked for the next copy first. */
  noteDropped?: (cid: string, pub: string) => void;
  /** Judge a file on what is already known, without asking anyone: whether it is handed off, whether repair is due. */
  reconsider: (cid: string) => void;
  localDeviceId: () => string;
  memory: SpotCheckMemory;
  random?: () => number;
}

type Provider = NonNullable<ReturnType<EngineLedger['providerLedger']['get']>>;
interface Holder { pub: string; provider: Provider; cids: string[] }

/** One sweep: every holder once, and under-replicated files at providers that may hold them without our knowing. */
export async function runSpotChecks(deps: SpotCheckDeps): Promise<void> {
  const { store, localKeys, ledger, signals, memory, random = Math.random } = deps;
  if (!store.isStarted()) return;

  const myPub = Array.from(localKeys.keys())[0];
  const myKeys = myPub ? localKeys.get(myPub) : undefined;
  if (!myPub || !myKeys) return;

  const holders = new Map<string, Holder>();
  const under: string[] = [];
  for (const [cid, tracked] of deps.trackedCids) {
    for (const pub of tracked.confirmedProviders) {
      const provider = ledger.providerLedger.get(pub);   // held or discovered
      if (!provider?.smokeAddr) continue;
      const h = holders.get(pub);
      if (h) h.cids.push(cid); else holders.set(pub, { pub, provider, cids: [cid] });
    }
    if (deps.liveHolderCount(tracked.confirmedProviders) < REDUNDANCY_TARGET) under.push(cid);
  }

  const sweep = ++memory.sweep;
  const pair = (cid: string, pub: string) => `${cid} ${pub}`;
  const known = memory.asked, asked = new Map<string, number>(), fullPass: SpotCheckMemory['fullPass'] = new Map();
  for (const { pub, cids } of holders.values()) {
    for (const cid of cids) { const at = known.get(pair(cid, pub)); if (at !== undefined) asked.set(pair(cid, pub), at); }
    const pass = memory.fullPass.get(pub);
    if (pass) fullPass.set(pub, { began: pass.began, left: new Set(cids.filter(cid => pass.left.has(cid))) });
  }
  memory.asked = asked; memory.fullPass = fullPass; memory.there = new Set();

  /** Longest unasked first, at random among equals. */
  const byAge = (cids: string[], pub: string, map: Map<string, number>): string[] => cids
    .map(cid => ({ cid, at: map.get(pair(cid, pub)) ?? -1, r: random() }))
    .sort((a, b) => a.at - b.at || a.r - b.r).map(x => x.cid);

  /** Ask one holder for one root. The lease is the caller's: one word per sweep. */
  const ask = async ({ pub, provider }: Pick<Holder, 'pub' | 'provider'>, cid: string): Promise<'served' | 'refused' | 'silent' | 'withdrawn'> => {
    const tracked = deps.trackedCids.get(cid);
    if (!tracked) return 'withdrawn';   // by this owner, since the sweep began: it says nothing about the holder
    // Snapshot BEFORE the check: an eviction below removes the holder, and
    // the receipt guard must still see that it WAS a confirmed holder — or
    // the very failure that evicted it is never recorded.
    const wasConfirmed = tracked.confirmedProviders.has(pub);
    if (wasConfirmed) asked.set(pair(cid, pub), sweep);
    const start = Date.now();
    let latencyMs = 9999;
    let success = false;
    let silent = false;
    const evict = () => {
      tracked.confirmedProviders.delete(pub);
      // Clear the backoff so repair runs promptly.
      deps.cidStuckCount.delete(cid);
      tracked.lastDistributed = 0;
    };

    try {
      const fetchedBytes = await store.fetchBlockFromProvider(provider.smokeAddr!, cid, 8_000);
      // The CID is the hash, so no local copy is needed to verify.
      if (await store.verifyBlockIntegrity(cid, fetchedBytes)) {
        latencyMs = Date.now() - start;
        success = true;
        signals.recordSuccess(cid, pub);
        // A free level-1 calibration sample.
        deps.recordProbe(pub, 1, true, latencyMs);
        if (!wasConfirmed) {
          console.log(`[StorageManager] Spot-check discovered unconfirmed provider ${pub.slice(0, 12)}… has ${cid.slice(0, 16)}… `
            + `— counted once its own receipt says it holds it for this owner`);
        }
      } else {
        // Wrong bytes are proof, not a flaky link — evict at once.
        console.warn(`[StorageManager] CID integrity failure from ${pub.slice(0, 12)}… - block is tampered`);
        if (wasConfirmed) { signals.recordFailure(cid, pub); deps.noteDropped?.(cid, pub); }
        evict();
      }
    } catch (err) {
      silent = !(err instanceof PeerRefusal);
      // Only a confirmed holder can be evicted (an unconfirmed probe failing is expected). "Not found" is its own word
      // and enough (DECISIONS 2026-12-28); silence only FAILURES_BEFORE_EVICTION times in a row: one flaky dial is no evidence.
      if (wasConfirmed) {
        const streak = signals.recordFailure(cid, pub);
        if (!silent || signals.shouldEvict(cid, pub)) {
          console.warn(`[StorageManager] Evicting ${pub.slice(0, 12)}… from ${cid.slice(0, 16)}… after `
            + (silent ? `${streak} checks in a row without an answer` : 'it said it does not have it'));
          if (!silent) deps.noteDropped?.(cid, pub);
          evict();
        }
      }
    }

    const result = success ? 'served' : silent ? 'silent' : 'refused';
    if (!success && !wasConfirmed) return result; // unconfirmed probe failed — skip receipt
    // This node's own observation, for this node: no one else is told (D8;
    // since D7 no one else's score may move on it anyway).
    // Bookkeeping: failing at it must not lose what was seen, the lease above all.
    try {
      await deps.handleReceipt(signReceipt(
        { providerPub: pub, requesterPub: myPub, cid, latencyMs, success, timestamp: Date.now(), providerSmokeAddr: provider.smokeAddr },
        myKeys,
      ));
    } catch (err) { console.warn('[StorageManager] a spot check could not be noted:', err); }
    return result;
  };

  const touched = new Set<string>();
  const checkHolder = async (h: Holder): Promise<void> => {
    const open = new Set(h.cids.filter(cid => signals.failuresOf(cid, h.pub) > 0));
    const rest = h.cids.filter(cid => !open.has(cid));
    // Open failures first (a second one decides), but never only those: a holder that lost files is still asked for others.
    const more = Math.max(checksFor(h.cids.length) - open.size, open.size ? 1 : 0);
    const blind = new Set(byAge(rest, h.pub, new Map()).slice(0, Math.min(BLIND_CHECKS, Math.ceil(more / 2))));
    const oldest = byAge(rest.filter(cid => !blind.has(cid)), h.pub, asked).slice(0, more - blind.size);
    const plan = new Set([...open, ...blind, ...oldest]);
    const got = { served: 0, refused: 0, silent: 0, withdrawn: 0 };
    const until = Date.now() + HOLDER_BUDGET_MS;
    // Two silences and nothing else: nobody is there, and more questions only wait out their timeouts. Once it served,
    // silence does not end the questions, or a holder would choose where they end.
    const mayAsk = () => (got.silent < 2 || got.served + got.refused > 0) && Date.now() < until;
    const run = async (cids: Iterable<string>, done?: Set<string>) => {
      for (const cid of cids) {
        if (!mayAsk()) return;
        touched.add(cid);
        const answer = await ask(h, cid);
        got[answer]++;
        done?.delete(cid);
      }
    };
    await run(plan);
    let pass = fullPass.get(h.pub);
    // It answers, and lacks something: losses come together, so look at everything it has of ours.
    if (got.refused + (got.served > 0 ? got.silent : 0) > 0 && (!pass || (pass.left.size === 0 && sweep - pass.began >= FULL_PASS_EVERY))) {
      pass = { began: sweep, left: new Set(rest) };
      fullPass.set(h.pub, pass);
    }
    if (pass) {
      for (const cid of plan) pass.left.delete(cid);
      const { left } = pass;
      await run(byAge([...left], h.pub, asked), left);
    }
    if (got.served + got.refused + got.silent === 0) return;
    // One word per sweep about the holder itself. Observed service renews the lease, but not one service among silences:
    // that holder is leaving, or answers just enough to keep its place.
    const there = got.served > 0 && got.silent < got.served + got.refused;
    if (there) memory.there.add(h.pub);
    ledger.providerLedger.liveness.record(h.pub, there);
    deps.recordCoFailure(h.pub, there);
  };

  // Under-replicated: also probe unconfirmed providers, which may hold it without their receipt having reached us. The
  // ones this owner assigned first: only those can be admitted.
  const localDeviceId = deps.localDeviceId();
  const strangers = under.length === 0 ? [] : ledger.getStorageProviders()
    .filter((p): p is typeof p & { smokeAddr: string } => !!p.smokeAddr && isOtherDevice(p, localDeviceId));
  const probeStranger = async (p: (typeof strangers)[number]): Promise<void> => {
    const may = under.filter(cid => !deps.trackedCids.get(cid)?.confirmedProviders.has(p.pub));
    const isAssigned = (cid: string) => deps.trackedCids.get(cid)?.assigned?.has(p.pub) === true;
    const order = byAge(may, p.pub, new Map());
    let quiet = 0;
    for (const cid of [...order.filter(isAssigned), ...order.filter(c => !isAssigned(c))].slice(0, checksFor(may.length))) {
      if (quiet >= 2) return;
      const answer = await ask({ pub: p.pub, provider: p as Provider }, cid);
      quiet = answer === 'silent' ? quiet + 1 : 0;
      if (answer !== 'served') continue;
      touched.add(cid);
      ledger.providerLedger.liveness.record(p.pub, true);
      deps.recordCoFailure(p.pub, true);
    }
  };

  const jobs = [...[...holders.values()].map(h => () => checkHolder(h)), ...strangers.map(p => () => probeStranger(p))];
  await Promise.all(Array.from({ length: HOLDERS_AT_ONCE }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await job().catch(err => console.warn('[StorageManager] a spot check stopped:', err));
  }));

  // What a check of the file used to trigger every hour, for the files nobody was asked about.
  for (const cid of deps.trackedCids.keys()) if (!touched.has(cid)) deps.reconsider(cid);
}
