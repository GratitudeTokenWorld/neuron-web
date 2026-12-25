import { describe, it, expect } from 'vitest';
import { copiesNeeded, findChance, passOnRatio, serveCrowd, type Crowd } from './popular-file.js';
import { MAX_REPLICA_TARGET, REDUNDANCY_TARGET } from '../content/custody.js';
import { MAX_PARALLEL_FETCH } from '../../network/smoke/peer-fetch.js';

const Mbit = 125_000, MB = 1_000_000;
/** ASSUMED: 10 Mbit/s up, 50 down (home or phone on wifi, sim/holder-audit.ts DEVICES); a quarter of the upload given, 60 s online. */
const crowd = (readers: number, over: Partial<Crowd> = {}): Crowd => ({
  readers, tauSec: 600, fileBytes: MB, uplink: 10 * Mbit, downlink: 50 * Mbit,
  sentPerRead: 1, readerShare: 0, staySec: 60, ...over,
});
const WAIT = 3; // people leave an image at three seconds (ARCHITECTURE §8.3)

describe('H1: more copies fix a popular file — falsified if readers cannot find the copies', () => {
  it('a reader asking 8 unrelated providers finds a holder only in a small network', () => {
    for (const p of [30, 100, 1_000, 100_000]) {
      console.log(`  ${p} providers: found with ${REDUNDANCY_TARGET} copies ${(100 * findChance(p, REDUNDANCY_TARGET, MAX_PARALLEL_FETCH)).toFixed(2)} %, `
        + `with ${MAX_REPLICA_TARGET} ${(100 * findChance(p, MAX_REPLICA_TARGET, MAX_PARALLEL_FETCH)).toFixed(2)} %`);
    }
    expect(findChance(30, 10, MAX_PARALLEL_FETCH)).toBeGreaterThan(0.97);
    expect(findChance(1_000, 10, MAX_PARALLEL_FETCH)).toBeLessThan(0.09);
    expect(findChance(1_000, MAX_REPLICA_TARGET, MAX_PARALLEL_FETCH)).toBeLessThan(0.23);
    // Even 1,000 copies among 100,000 providers: raising the cap does not fix finding.
    expect(findChance(100_000, 1_000, MAX_PARALLEL_FETCH)).toBeLessThan(0.09);
  });

  it('matches a direct count on a case small enough to enumerate', () => {
    // 5 providers, 2 copies, ask 2: misses are C(3,2)/C(5,2) = 3/10.
    expect(findChance(5, 2, 2)).toBeCloseTo(0.7, 12);
    expect(findChance(5, 5, 1)).toBe(1);
  });
});

describe('H2: copies needed grow with the audience — falsified if readers pass the file on', () => {
  it('prints copies needed for a 1 MB image, everyone served within 3 s', () => {
    for (const n of [1_000, 100_000, 1_000_000, 10_000_000]) {
      const wasteful = copiesNeeded(crowd(n, { sentPerRead: MAX_PARALLEL_FETCH }), WAIT);
      const single = copiesNeeded(crowd(n), WAIT);
      const passed = copiesNeeded(crowd(n, { readerShare: 0.25 }), WAIT);
      console.log(`  ${n} readers: 8 downloads per read ${wasteful}, one ${single}, one + readers pass it on ${passed}`);
      if (n >= 100_000) expect(wasteful / single).toBeGreaterThan(7); // whole copies round the small case
      expect(passed).toBeLessThanOrEqual(single);
    }
    expect(copiesNeeded(crowd(1_000_000), WAIT)).toBeGreaterThan(20 * MAX_REPLICA_TARGET);
  }, 60_000);

  it('the first seconds decide: with readers serving, holders send a small share of a big crowd', () => {
    const c = crowd(1_000_000, { readerShare: 0.25 });
    const need = copiesNeeded(c, WAIT);
    const r = serveCrowd(c, need);
    console.log(`  1,000,000 readers, ${need} copies: holders send ${(100 * r.holderShare).toFixed(1)} % of the bytes`);
    const at30 = serveCrowd(c, MAX_REPLICA_TARGET), alone30 = serveCrowd(crowd(1_000_000), MAX_REPLICA_TARGET);
    const today30 = serveCrowd(crowd(1_000_000, { sentPerRead: MAX_PARALLEL_FETCH }), MAX_REPLICA_TARGET);
    console.log(`  with 30 copies the slowest reader waits: readers serving ${at30.worstWaitSec.toFixed(0)} s, holders alone ${alone30.worstWaitSec} s, as built ${today30.worstWaitSec} s`);
    expect(at30.worstWaitSec).toBeLessThan(30);
    expect(alone30.worstWaitSec).toBeGreaterThan(10_000);
  });

  it('is sensitive to how long readers stay and what they give', () => {
    for (const staySec of [5, 20, 60, 300]) for (const readerShare of [0.1, 0.25]) {
      const c = crowd(1_000_000, { staySec, readerShare });
      console.log(`  stays ${staySec} s, gives ${readerShare * 100} %: passes on ${passOnRatio(c).toFixed(1)} copies, needs ${copiesNeeded(c, WAIT)}, slowest at 30 copies ${serveCrowd(c, 30).worstWaitSec.toFixed(0)} s`);
    }
    // Below one copy passed on, the audience does not carry itself.
    const brief = crowd(1_000_000, { staySec: 2, readerShare: 0.1 });
    expect(passOnRatio(brief)).toBeLessThan(1);
    expect(copiesNeeded(brief, WAIT)).toBeGreaterThan(20 * MAX_REPLICA_TARGET);
  }, 60_000);

  it('video: a viewer passes on more than it takes only below its own given upload', () => {
    // Two hours watched, so the viewer is online for the whole film.
    const film = (mbit: number) => passOnRatio({ uplink: 10 * Mbit, readerShare: 0.25, staySec: 7_200, fileBytes: mbit * Mbit * 7_200, sentPerRead: 1 });
    console.log(`  passed on per viewer: 1 Mbit/s film ${film(1).toFixed(2)}, 2.5 ${film(2.5).toFixed(2)}, 5 ${film(5).toFixed(2)}`);
    expect(film(1)).toBeGreaterThan(1);
    expect(film(5)).toBeCloseTo(0.5, 6);
  });

  it('conserves readers: with no waste and ample copies nobody waits longer than their own download', () => {
    const r = serveCrowd(crowd(10_000), 10_000);
    expect(r.worstWaitSec).toBeLessThanOrEqual(1);
    expect(r.holderShare).toBeCloseTo(1, 6);
  });
});
