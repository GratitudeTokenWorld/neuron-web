import { describe, it, expect } from 'vitest';
import {
  runLaunderingScenario, runHandoffRace, handoffLossClosedForm, poisonedScore,
  measuredGraceMs, discoveredLiveAt, discoveryPageCapture, graceStartAt, admitNow,
  monotoneOk, deferredFraction, maxFutureGainMs, ownerBoundWithdrawals, MAX_FUTURE_SKEW_MS,
  suppressedRepairLossProbability,
} from './liveness-evidence.js';
import { REDUNDANCY_TARGET } from '../content/custody.js';
import { CustodyLiveness, FAILURES_BEFORE_EVICTION } from '../content/custody-sampling.js';
import { MAX_OFFLINE_MS, ProviderLedger } from '../content/provider-ledger.js';
import {
  verifiedWithdrawals, fileAnnouncePayload, fileRemovePayload, tombstoneExpired, type FileRecord,
} from '../content/file-index.js';
import { generateKeyPair, sign, verify } from '../core/keys.js';
import type { Block } from '../core/block.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * Stream C findings. Every "today" assertion drives the SHIPPING classes
 * (CustodyLiveness, CustodySignals, planRepair, ProviderLedger,
 * selectDiscoveryBlocks, verifiedWithdrawals); every "proposed" assertion is
 * about a function defined only in liveness-evidence.ts.
 */

// Sixty days of hourly spot checks: long enough for departure to bite at the
// middle of the ASSUMED range, short enough to keep the suite quick.
const BASE = { objects: 20, honestFleet: 80, ticks: 60 * 24, seed: 7, departPerTick: 0.002 };

describe('Q3 — receipt laundering (shipping repair loop)', () => {
  const control = runLaunderingScenario({ ...BASE, attack: false, policy: 'any-signed-receipt' });
  const today = runLaunderingScenario({ ...BASE, attack: true, policy: 'any-signed-receipt' });
  const ownObs = runLaunderingScenario({ ...BASE, attack: true, policy: 'own-observation' });

  it('control: with honest evidence only, repair keeps every object', () => {
    expect(control.lost).toBe(0);
    expect(control.honestPlacements).toBeGreaterThan(0);
  });

  it('H3a: under today\'s rule the attack suppresses ALL repair and objects are lost', () => {
    expect(today.honestPlacements).toBe(0);
    expect(today.lost).toBeGreaterThan(control.lost);
    expect(today.lost).toBeGreaterThanOrEqual(BASE.objects / 4);
  });

  it('H3a cross-check: loss under suppressed repair matches honest departure alone', () => {
    // Averaged over seeds, because objects share holders and one run is noisy.
    let lost = 0;
    const seeds = [1, 2, 3, 4, 5, 6, 7, 8];
    for (const seed of seeds) {
      lost += runLaunderingScenario({ ...BASE, seed, attack: true, policy: 'any-signed-receipt' }).lost;
    }
    const measured = lost / (seeds.length * BASE.objects);
    const derived = suppressedRepairLossProbability(BASE.departPerTick, BASE.ticks);
    expect(Math.abs(measured - derived)).toBeLessThan(0.15);
  });

  it('H3a: the owner never sees a shortfall — detection time is "never"', () => {
    expect(today.minCountedLive).toBeGreaterThanOrEqual(REDUNDANCY_TARGET);
    expect(today.longestFakeCountedTicks).toBe(BASE.ticks);
    // Nearly every counted holder is a phantom.
    expect(today.meanPhantom).toBeGreaterThan(REDUNDANCY_TARGET * 0.9);
  });

  it('H3b: own-observation only — the same attack loses nothing the control keeps', () => {
    expect(ownObs.lost).toBe(control.lost);
    expect(ownObs.longestFakeCountedTicks).toBeLessThanOrEqual(FAILURES_BEFORE_EVICTION);
    expect(ownObs.honestPlacements).toBe(control.honestPlacements);
  });

  it('k distinct observers is exactly as strong as the price of k identities', () => {
    const cheap = runLaunderingScenario({ ...BASE, attack: true, policy: 'k-distinct-observers', observersK: 3 });
    const gated = runLaunderingScenario({
      ...BASE, attack: true, policy: 'k-distinct-observers', observersK: 3, attackerObserverIds: 2,
    });
    expect(cheap.lost).toBe(today.lost);          // free keys: no better than today
    expect(gated.lost).toBe(control.lost);        // fewer identities than k: no worse than control
  });

  it('sensitivity: the attack needs a refresh inside every eviction streak', () => {
    const lazy = runLaunderingScenario({ ...BASE, attack: true, policy: 'any-signed-receipt', receiptEveryTicks: 3 });
    expect(lazy.lost).toBe(0);
    expect(lazy.honestPlacements).toBeGreaterThan(0);
  });

  it('sensitivity: loss scales with honest departure — the attack only removes repair', () => {
    const slow = runLaunderingScenario({ ...BASE, departPerTick: 0.0005, attack: true, policy: 'any-signed-receipt' });
    const fast = runLaunderingScenario({ ...BASE, departPerTick: 0.005, attack: true, policy: 'any-signed-receipt' });
    expect(slow.lost).toBeLessThan(today.lost);
    expect(fast.lost).toBeGreaterThanOrEqual(today.lost);
    expect(fast.firstLossTick).toBeLessThan(today.firstLossTick);
  });
});

describe('Q3 — the publish handoff race', () => {
  it('Monte Carlo agrees with the closed form (the model is what it says)', () => {
    for (const [off, ov] of [[0, 200], [300, 500], [1000, 200]] as const) {
      const mc = runHandoffRace({ policy: 'today', honestSpreadMs: 4500, malloryOffsetMs: off, releaseOverheadMs: ov, trials: 20_000 });
      expect(Math.abs(mc.lossProbability - handoffLossClosedForm(10, 4500, off, ov))).toBeLessThan(0.02);
    }
  });

  it('today: an attacker faster than every honest target always wins', () => {
    const r = runHandoffRace({ policy: 'today', honestSpreadMs: 4500, malloryOffsetMs: -500, releaseOverheadMs: 200, trials: 5_000 });
    expect(r.lossProbability).toBe(1);
  });

  it('today: even a level race loses a large fraction of publishes', () => {
    const r = runHandoffRace({ policy: 'today', honestSpreadMs: 4500, malloryOffsetMs: 0, releaseOverheadMs: 200, trials: 20_000 });
    expect(r.lossProbability).toBeGreaterThan(0.5);
  });

  it('assigned-only + a release margin turns "always" into a rare event at a 10 % selection share', () => {
    const args = { honestSpreadMs: 4500, malloryOffsetMs: -500, releaseOverheadMs: 200, malloryWeightShare: 0.1, trials: 20_000 };
    const only = runHandoffRace({ ...args, policy: 'assigned-only' });
    const margin = runHandoffRace({ ...args, policy: 'assigned-margin', releaseAt: 5 });
    expect(only.lossProbability).toBeLessThan(0.5);
    expect(margin.lossProbability).toBeLessThan(0.01);
    // …and the margin is what buys it: assigned-only alone is still far from safe.
    expect(only.lossProbability).toBeGreaterThan(10 * margin.lossProbability);
  });

  it('sensitivity: at a 30 % selection share the margin no longer suffices', () => {
    const r = runHandoffRace({ policy: 'assigned-margin', releaseAt: 5, honestSpreadMs: 4500, malloryOffsetMs: -500, releaseOverheadMs: 200, malloryWeightShare: 0.3, trials: 20_000 });
    expect(r.lossProbability).toBeGreaterThan(0.05);
  });
});

describe('Q3 — failure receipts against an honest provider', () => {
  it('forged failures can floor the score 100× — a latent effect, only when something recomputes it', () => {
    expect(poisonedScore({ honestSuccesses: 24, forgedFailures: 0 })).toBe(1);
    expect(poisonedScore({ honestSuccesses: 24, forgedFailures: 216 })).toBeCloseTo(0.1, 6);
    expect(poisonedScore({ honestSuccesses: 24, forgedFailures: 216, forgedLatencyMs: 20_000 })).toBeCloseTo(0.01, 6);
  });
});

describe('Q8 — what a lying timestamp buys today (shipping code)', () => {
  it('H8a: an honest register gets one lease of grace', () => {
    expect(Math.abs(measuredGraceMs(0) - MAX_OFFLINE_MS)).toBeLessThan(2_000);
  });

  it('H8a closed (T4): a register dated a year ahead gets one lease from first sight, not a year', () => {
    // Before T4 the measured grace was 365 days + MAX_OFFLINE_MS.
    for (const future of [HOUR, 365 * DAY]) {
      expect(Math.abs(measuredGraceMs(future) - MAX_OFFLINE_MS)).toBeLessThan(2_000);
    }
  });

  it('re-registration: a held chain keeps its first date, a stranger sees a fresh grace', () => {
    // Held chain: ProviderLedger.durable pins firstRegisteredAt across re-registers.
    const held = new ProviderLedger();
    const reg = (ts: number, index: number) => ({
      accountId: 'p', index, type: 'storage-register', timestamp: ts, storage: { capacityGB: 10 },
    } as unknown as Block);
    held.apply(reg(0, 1));
    held.apply({ accountId: 'p', index: 2, type: 'storage-deregister', timestamp: 10 * DAY } as unknown as Block);
    held.apply(reg(30 * DAY, 3));
    expect(held.isLive('p', 30 * DAY + HOUR)).toBe(false);
    // Stranger: discovery folds the NEWEST register, so the same history is live.
    expect(discoveredLiveAt({ firstSightAt: 30 * DAY, claimedRegisteredAt: 30 * DAY, probeAfterMs: HOUR })).toBe(true);
  });

  // H8b, before T4: 20 future-dated registrations took all 20 slots, and so did
  // 20 dated "now" (the admission bound alone did not fix it).
  it('H8b closed (T4): across askers the attacker gets its share of the page, whatever it dates', () => {
    for (const attackerFutureMs of [0, 365 * DAY]) {
      let attacker = 0;
      let captured = 0;
      const salts = 200;
      for (let s = 0; s < salts; s++) {
        const r = discoveryPageCapture({ honest: 200, attackers: 20, limit: 20, now: 1e12, attackerFutureMs, salt: `q${s}` });
        attacker += r.attackerSlots;
        if (r.attackerSlots === 20) captured++;
      }
      const share = attacker / (salts * 20);
      expect(share).toBeGreaterThan(0.05);     // 20 of 220 = 9.1 %
      expect(share).toBeLessThan(0.14);
      expect(captured).toBe(0);                 // no asker sees only the attacker
    }
  });

  it('T4: a page reads no timestamp — re-dating every registration changes nothing', () => {
    const a = discoveryPageCapture({ honest: 50, attackers: 5, limit: 10, now: 1e12, attackerFutureMs: 0, salt: 'x' });
    const b = discoveryPageCapture({ honest: 50, attackers: 5, limit: 10, now: 1e12, attackerFutureMs: 365 * DAY, salt: 'x' });
    expect(b).toEqual(a);
  });

  it('file-index hijack: ANY key\'s tombstone withdraws another owner\'s CID, and future-dating makes it permanent', () => {
    const alice = generateKeyPair();
    const mallory = generateKeyPair();
    const now = 1e12;
    const cid = 'bafy-alice-photo';
    const ann: FileRecord = { cid, sizeBytes: 1000, uploaderPub: alice.pub, timestamp: now, signature: '' };
    ann.signature = sign(fileAnnouncePayload(ann), alice.priv);
    const tsM = now + 10 * 365 * DAY;
    const tomb: FileRecord = {
      cid, sizeBytes: 0, uploaderPub: mallory.pub, timestamp: tsM, removed: true,
      signature: sign(fileRemovePayload(cid, mallory.pub, tsM), mallory.priv),
    };
    // Alice re-announces a day later — too late to outrank a future-dated tombstone.
    const re: FileRecord = { ...ann, timestamp: now + DAY };
    re.signature = sign(fileAnnouncePayload(re), alice.priv);
    const v = (payload: string, pub: string, sig: string) => verify(sig, payload, pub);

    return Promise.resolve(verifiedWithdrawals([ann, tomb, re], v)).then(withdrawn => {
      // Fixed 2026-09-26: the shipping fold is per uploader, so Mallory's
      // tombstone withdraws only Mallory's record and never names Alice.
      expect(withdrawn.get(cid)?.has(alice.pub)).toBe(false);
      expect(tombstoneExpired(tomb, now + 365 * DAY)).toBe(false);   // and it never retires
      // Proposed: newest-wins only within the owner's own records.
      const owner = (c: string) => (c === cid ? alice.pub : undefined);
      expect(ownerBoundWithdrawals([ann, tomb, re], v, owner).has(cid)).toBe(false);
      const own: FileRecord = { cid, sizeBytes: 0, uploaderPub: alice.pub, timestamp: now + 2 * DAY, removed: true,
        signature: sign(fileRemovePayload(cid, alice.pub, now + 2 * DAY), alice.priv) };
      expect(ownerBoundWithdrawals([ann, tomb, re, own], v, owner).has(cid)).toBe(true);
      // No local owner record: keep the bytes.
      expect(ownerBoundWithdrawals([own], v, () => undefined).size).toBe(0);
    });
  });
});

describe('Q8 — the proposed rule', () => {
  it('T4: grace from min(claimed, first-seen) is one lease whatever the claim', () => {
    const firstSeen = 1e12;
    for (const future of [0, HOUR, 365 * DAY]) {
      const l = new CustodyLiveness();
      l.noteRegistered('p', graceStartAt(firstSeen + future, firstSeen));
      expect(l.isLive('p', firstSeen + MAX_OFFLINE_MS - 1, MAX_OFFLINE_MS)).toBe(true);
      expect(l.isLive('p', firstSeen + MAX_OFFLINE_MS, MAX_OFFLINE_MS)).toBe(false);
    }
  });

  it('T2 is replay-safe because it is one-sided; a "not older than" bound is not', () => {
    const ts = 1e12;
    const firstSight = ts + 1_000;
    const replay = ts + 400 * DAY;
    expect(admitNow(ts, firstSight)).toBe('admit');
    expect(admitNow(ts, replay)).toBe('admit');             // history still loads
    const notOlderThan = (t: number, now: number) => now - t <= MAX_FUTURE_SKEW_MS;
    expect(notOlderThan(ts, firstSight)).toBe(true);
    expect(notOlderThan(ts, replay)).toBe(false);            // would truncate valid chains at reload
    // And a future-dated block is deferred, then admitted once real time arrives.
    const future = firstSight + DAY;
    expect(admitNow(future, firstSight)).toBe('defer');
    expect(admitNow(future, future - MAX_FUTURE_SKEW_MS)).toBe('admit');
  });

  it('T1: monotone per chain', () => {
    expect(monotoneOk(5, undefined)).toBe(true);
    expect(monotoneOk(5, 5)).toBe(true);
    expect(monotoneOk(4, 5)).toBe(false);
  });

  it('honest cost of the 5-minute bound under the ASSUMED clock mixture', () => {
    const mixture = [
      { share: 0.97, aheadMs: 50 },            // NTP-synced (this host measured +9..11 ms)
      { share: 0.02, aheadMs: 2 * 60_000 },    // loosely synced, minutes off
      { share: 0.008, aheadMs: 2 * HOUR },     // wrong timezone handling / manual clock
      { share: 0.002, aheadMs: 365 * DAY },    // broken RTC set in the future
    ];
    expect(deferredFraction(mixture)).toBeCloseTo(0.01, 6);
    expect(deferredFraction(mixture, 60_000)).toBeCloseTo(0.03, 6);   // presence's 60 s would defer 3 %
    expect(maxFutureGainMs()).toBe(MAX_FUTURE_SKEW_MS);
  });
});
