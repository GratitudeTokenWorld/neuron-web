import { describe, it, expect } from 'vitest';
import {
  STRANGERS, SAME_PERSON, MIDPOINT_MATCHES_BOTH, THRESHOLDS, shareBelow, zeroCountUpper95, expectedStrangers, refusedShare,
  populationAtRefusal, requiredFmr, matchBits, missedAtLeastOnce, quorumFor, tolerance, maxAccounts, maxAccountsBound,
  secondAccount, pickAvoids, available, race, sameTagChance, chiSquareCdf, effectiveDims, chiSquareStrangerRate,
  shardRecall, comparisonsPerOpen, FACE_MODELS, mixedRate, missRate, worstGroup,
} from './face-registry.js';
import { rng } from './human-count.js';

/** core/face/matching.ts → MATCH_THRESHOLD, restated: the engine may not import the app layer. If that gate moves, re-read the tables. */
const MATCH_THRESHOLD = 0.45;

/** Hypotheses H-A … H-D and their falsifiers: face-registry.ts. Tables: research/2026-12-24/D0b-face-registry.md. */

describe('H-A: which quorums hold one human to one account', () => {
  it('the search counts what a hand count gives (anchors independent of the formula)', () => {
    expect(maxAccounts(3, 1, 2, 0)).toBe(1);          // AB, then C alone
    expect(maxAccounts(3, 1, 2, 1)).toBe(2);          // liar L: LA, LB
    expect(maxAccounts(4, 1, 2, 0)).toBe(2);          // AB, CD
    expect(maxAccounts(3, 3, 2, 0)).toBe(4);          // 9 slots, 2 each: the testnet's FACE_MAX 3 at three relays
    expect(maxAccounts(3, 1, 2, 2)).toBe(Infinity);   // two liars are a quorum
  });

  it('search = ⌊(n − d)·f / (k − d)⌋, and it is 1 at f = 1 exactly when 2k > n + d', () => {
    for (let n = 2; n <= 7; n++) for (let k = 1; k <= n; k++) for (let d = 0; d < k; d++) for (const f of [1, 2]) {
      const found = maxAccounts(n, f, k, d);
      expect({ n, k, d, f, found }).toEqual({ n, k, d, f, found: maxAccountsBound(n, f, k, d) });
      if (f === 1) expect({ n, k, d, one: found === 1 }).toEqual({ n, k, d, one: 2 * k > n + d });
    }
  });

  it('three relays at k = 2 survive one absence and no liar; four at k = 3 survive one of each', () => {
    expect(quorumFor(3, 0)).toBe(2);
    expect(tolerance(3, 2)).toEqual({ liars: 0, offline: 1 });
    expect(tolerance(4, 3)).toEqual({ liars: 1, offline: 1 });
    expect(tolerance(7, 5)).toEqual({ liars: 2, offline: 2 });
  });

  it('asking the others closes one liar at three relays only while everyone answers', () => {
    expect(secondAccount(3, 2, 0, 1, 'local')).toMatchObject({ possible: false, enrolmentLives: true });
    expect(secondAccount(3, 2, 1, 0, 'local').possible).toBe(true);
    expect(secondAccount(3, 2, 1, 0, 'ask').possible).toBe(false);
    expect(secondAccount(3, 2, 1, 1, 'ask').possible).toBe(true);     // the one honest witness is down
    expect(secondAccount(3, 2, 1, 1, 'copy').possible).toBe(false);
    expect(secondAccount(4, 3, 1, 1, 'local')).toMatchObject({ possible: false, enrolmentLives: true });
    expect(secondAccount(3, 2, 2, 0, 'copy').possible).toBe(true);    // two liars: nothing helps
  });

  it('the exhaustive scenario search agrees with the quorum formula', () => {
    for (let n = 2; n <= 6; n++) for (let k = 1; k <= n; k++) for (let d = 0; d < k; d++) {
      expect({ n, k, d, p: secondAccount(n, k, d, 0, 'local').possible }).toEqual({ n, k, d, p: 2 * k <= n + d });
    }
  });

  it('tickets from every relay (today) make three relays less available than two; k of n makes them more', () => {
    expect(available(2, 2, 0.99)).toBeCloseTo(0.9801, 4);
    expect(available(3, 3, 0.99)).toBeCloseTo(0.9703, 4);
    expect(available(3, 2, 0.99)).toBeCloseTo(0.9997, 4);
    expect(pickAvoids(3, 2, 1)).toBeCloseTo(1 / 3, 12);               // one relay refusing a named person
  });
});

describe('H-B: two enrolments of one human at once', () => {
  it('a majority never opens both; below it local checks do', () => {
    for (const [n, k] of [[2, 2], [3, 2], [4, 3], [5, 3]] as const) expect(race(n, k, 'local').most).toBe(1);
    expect(race(4, 2, 'local').most).toBe(2);
  });

  it('FALSIFIED clause: asking before every signature is safe even at k ≤ n/2; asking once is not', () => {
    expect(race(4, 2, 'ask').most).toBe(1);
    expect(race(5, 2, 'ask').most).toBe(1);
    expect(race(4, 2, 'askOnce').most).toBe(2);
  });

  it('the price: both attempts can stop each other', () => {
    expect(race(3, 2, 'local').none).toBe(true);
    expect(race(4, 3, 'local').none).toBe(true);
  });
});

describe('H-C: how many strangers match at 0.45', () => {
  const rate = (c: Parameters<typeof shareBelow>[0]) => shareBelow(c, MATCH_THRESHOLD);

  it('the counts reproduce the rates Burgess et al. print at 0.60 (their Table 9)', () => {
    // Their denominators include pairs with no detected face; the paper's own comparison counts are used here.
    const printed = { morph: [681_000, 0.21], multipie: [172_000, 0.19], lfw: [287_000, 0.0069], vggface2: [457_000, 0.0042] } as const;
    for (const [k, [n, fmr]] of Object.entries(printed)) {
      const got = STRANGERS[k as keyof typeof printed].below[THRESHOLDS.indexOf(0.60)]! / n;
      expect(Math.abs(got - fmr) / fmr).toBeLessThan(0.03);
    }
  });

  it('honest strangers are refused at a testnet of hundreds, not at 10^10', () => {
    expect(rate(STRANGERS.vggface2)).toBeCloseTo(7.9e-5, 6);
    expect(rate(STRANGERS.morph)).toBeCloseTo(6.81e-3, 5);
    expect(rate(STRANGERS.morphBlackMen)).toBeCloseTo(1.587e-2, 5);
    // The best case: 1 % of newcomers refused at 127 faces, half of them at 8,775.
    expect(Math.round(populationAtRefusal(0.01, rate(STRANGERS.vggface2)))).toBe(127);
    expect(Math.round(populationAtRefusal(0.5, rate(STRANGERS.vggface2)))).toBe(8775);
    // Black men among Black men: half refused at 43 faces.
    expect(Math.round(populationAtRefusal(0.5, rate(STRANGERS.morphBlackMen)))).toBe(43);
    expect(expectedStrangers(1e10, rate(STRANGERS.vggface2))).toBeGreaterThan(7e5);
  });

  it('no false match seen is not a zero rate', () => {
    expect(STRANGERS.morphWhiteMen.below[3]).toBe(0);
    expect(zeroCountUpper95(STRANGERS.morphWhiteMen.pairs)).toBeCloseTo(1.93e-4, 6);
  });

  it('no threshold rescues it: the stricter gate loses the returning human first', () => {
    const need = requiredFmr(1e10, 0.01);
    expect(need).toBeCloseTo(1.005e-12, 14);
    expect(matchBits(need)).toBeGreaterThan(39.8);
    expect(matchBits(rate(STRANGERS.vggface2))).toBeLessThan(14);
    expect(shareBelow(STRANGERS.vggface2, 0.30)).toBeGreaterThan(need * 1e6);
    expect(shareBelow(SAME_PERSON.morph, 0.30)).toBeLessThan(0.36);   // two returns in three unseen
  });

  it('a returning human slips through by trying again, whatever the quorum', () => {
    const hit = rate(SAME_PERSON.morph);
    expect(1 - hit).toBeCloseTo(0.0696, 3);
    expect(missedAtLeastOnce(hit, 10)).toBeGreaterThan(0.5);
  });

  it('a midpoint of two strangers is inside the gate of both for most pairs', () => {
    for (const share of Object.values(MIDPOINT_MATCHES_BOTH)) expect(share).toBeGreaterThan(0.67);
  });

  it('the binomial model holds on a drawn gallery', () => {
    const rnd = rng(11), n = 400, trials = 4000, fmr = 0.002;
    let refused = 0;
    for (let t = 0; t < trials; t++) for (let i = 0; i < n; i++) if (rnd() < fmr) { refused++; break; }
    expect(Math.abs(refused / trials - refusedShare(n, fmr))).toBeLessThan(0.03);
  });
});

describe('H-E: what a better face model buys', () => {
  const half = (rate: number) => populationAtRefusal(0.5, rate);

  it("today's model on our own pipeline: East Asian people are confused most, and half of returning people are missed", () => {
    expect(worstGroup(FACE_MODELS.today)).toMatchObject({ group: 'eastAsian' });
    expect(worstGroup(FACE_MODELS.today).rate).toBeCloseTo(1.23e-2, 4);
    expect(Math.round(half(worstGroup(FACE_MODELS.today).rate))).toBe(56);
    expect(missRate(FACE_MODELS.today)).toBeCloseTo(0.473, 3);
  });

  it('the free candidates hold 100x more people of the worst-served group and miss fewer returning ones', () => {
    for (const m of [FACE_MODELS.intelStrict, FACE_MODELS.sfaceStrict]) {
      expect(half(worstGroup(m).rate) / half(worstGroup(FACE_MODELS.today).rate)).toBeGreaterThan(100);
      expect(half(mixedRate(m)) / half(mixedRate(FACE_MODELS.today))).toBeGreaterThan(20);
      expect(missRate(m)).toBeLessThan(missRate(FACE_MODELS.today) / 2);
      expect(m.megabytes).toBeLessThan(60);
      expect(m.slower).toBeLessThan(5);
    }
    // FaceNet misses twice as many as the Intel model at the same protection, for four times the work.
    expect(missRate(FACE_MODELS.facenet)).toBeGreaterThan(4 * missRate(FACE_MODELS.intel));
  });

  it('none reaches 10^10: 1 % of newcomers are refused within two thousand people, and the gap is over six orders', () => {
    const { round2, ...round1 } = FACE_MODELS;
    for (const m of [...Object.values(round1), ...Object.values(round2)]) {
      expect(populationAtRefusal(0.01, mixedRate(m))).toBeLessThan(2000);
      expect(mixedRate(m) / requiredFmr(1e10, 0.01)).toBeGreaterThan(1e6);
    }
  });

  it('round 2: compact SFace holds as many people as Intel and misses half as many; the 8-bit form costs nothing', () => {
    const { intelStrict: intel, sfaceCompactStrict: compact, sfaceStrict: full } = FACE_MODELS.round2;
    expect(worstGroup(intel)).toMatchObject({ group: 'southeastAsian' });
    expect(worstGroup(compact)).toMatchObject({ group: 'indian' });
    for (const m of [intel, compact, full]) expect(worstGroup(m).rate).toBeCloseTo(1e-4, 6);   // the gates' definition
    expect(missRate(compact) / missRate(intel)).toBeLessThan(0.5);
    expect(Math.abs(missRate(compact) - missRate(full))).toBeLessThan(0.005);
    expect(half(mixedRate(intel))).toBeCloseTo(113_881, -2);
    expect(half(mixedRate(compact))).toBeCloseTo(99_640, -2);
  });

  it('round 2: SFace spreads its errors more evenly over the groups than Intel', () => {
    const spread = (m: { groups: Record<string, readonly [number, number]> }) => {
      const r = Object.values(m.groups).map(([h, n]) => h / n);
      return Math.max(...r) / Math.min(...r);
    };
    expect(spread(FACE_MODELS.round2.intelStrict)).toBeCloseTo(6.7, 1);
    expect(spread(FACE_MODELS.round2.sfaceCompactStrict)).toBeCloseTo(2.8, 1);
    expect(spread(FACE_MODELS.round2.today)).toBeGreaterThan(200);
  });

  it('trying again still opens a second account: fewer misses only make it slower', () => {
    // Upper bounds: independence overstates it. Measured in round 2: 42 % (Intel), 24 % (SFace).
    expect(missedAtLeastOnce(1 - missRate(FACE_MODELS.today), 5)).toBeGreaterThan(0.95);
    expect(missedAtLeastOnce(1 - missRate(FACE_MODELS.sfaceStrict), 5)).toBeCloseTo(0.345, 2);
    expect(missedAtLeastOnce(1 - missRate(FACE_MODELS.intelStrict), 5)).toBeCloseTo(0.625, 2);
  });
});

describe('how far synthetic faces can be trusted', () => {
  it('χ² anchors: textbook values', () => {
    expect(chiSquareCdf(3.841, 1)).toBeCloseTo(0.95, 3);
    expect(chiSquareCdf(18.307, 10)).toBeCloseTo(0.95, 3);
    expect(chiSquareCdf(43.773, 30)).toBeCloseTo(0.95, 3);
  });

  it('inside one homogeneous group a Gaussian cloud gives the measured rate; in a mixed crowd it is far too kind', () => {
    const ratio = (c: (typeof STRANGERS)[keyof typeof STRANGERS]) => chiSquareStrangerRate(c, 0.45) / shareBelow(c, 0.45);
    expect(ratio(STRANGERS.morphBlackMen)).toBeGreaterThan(0.8);
    expect(ratio(STRANGERS.morphBlackMen)).toBeLessThan(1.25);
    expect(ratio(STRANGERS.vggface2)).toBeLessThan(0.02);
    expect(ratio(STRANGERS.lfw)).toBeLessThan(0.05);
  });

  it('real descriptors use a fraction of their 128 dimensions', () => {
    for (const c of Object.values(STRANGERS)) expect(effectiveDims(c)).toBeLessThan(64);
  });
});

describe('H-D and exact tags', () => {
  it('no bin size gives one human one tag without giving it to strangers', () => {
    const same = SAME_PERSON.morph.mean, strangers = STRANGERS.lfw.mean;
    expect(sameTagChance(same, 0.1)).toBeLessThan(1e-14);             // today's key-derivation bins
    const bin = [1, 2, 5, 10, 20, 30, 40].find(b => sameTagChance(same, b) >= 0.9)!;
    expect(bin).toBe(30);
    expect(sameTagChance(strangers, bin)).toBeGreaterThan(0.7);
  });

  it('a sharded search asks many shards, and more as shards are added', () => {
    const at = (shards: number, distance: number) => shardRecall({ shards, cloud: STRANGERS.morphBlackMen, distance, trials: 400, seed: 5 });
    const small = at(64, 0.334), large = at(1024, 0.334), edge = at(1024, 0.44);
    expect(small.ask99).toBeGreaterThan(5);
    expect(large.ask99).toBeGreaterThan(small.ask99 * 2);
    expect(edge.ask99).toBeGreaterThan(large.ask99);
    expect(large.steered50).toBeGreaterThan(large.ask90);             // the attacker picks the direction
    expect(large.ask99 / 1024).toBeLessThan(small.ask99 / 64);        // it still saves work
  }, 20_000);

  it('the work per enrolment is not the obstacle', () => {
    expect(comparisonsPerOpen(1e10, 4096, 282)).toBeLessThan(1e9);
  });
});
