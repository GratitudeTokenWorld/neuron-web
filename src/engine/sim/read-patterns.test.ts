import { describe, it, expect } from 'vitest';
import { judge, sweep, floorSensitivity, storageYieldOfPair } from './read-patterns.js';
import {
  patternStats, suspicion, taperRatioFor, MIN_WINDOWS_FOR_PATTERN,
  PER_PAIR_PERIOD_CEILING_BYTES,
} from '../content/read-patterns.js';
import { STORE_SERVE_RATIO, FREE_TIER_BYTES, GB_BYTES } from '../content/storage-settlement.js';

/**
 * H-R1: read-pattern shape separates honest readers from wash readers well
 * enough to replace an absolute cap.
 *
 * **FALSIFIED, on three independent counts.** The measurements are below and
 * they are the reason the classifier is not wired into credit. Recorded rather
 * than tuned until it passed, because a threshold moved until the test goes
 * green is a guess with a rosette on it.
 */

const MB = 1024 * 1024;

describe('H-R1, part 1: what the shape does catch', () => {
  it('catches a flat pump outright', () => {
    // A pump wants throughput, so it runs flat — the shape of the goal, and
    // the cheapest thing there is to detect.
    const s = sweep('pump-flat', 12, 40);
    expect(s.mean).toBeGreaterThan(0.9);
    expect(s.min).toBeGreaterThan(0.8);
  });

  it('catches a ramp — Lucian\'s "reads more and more"', () => {
    const s = sweep('pump-ramp', 12, 40);
    expect(s.mean).toBeGreaterThan(0.9);
  });

  it('holds its judgement until there is enough history', () => {
    // Unknown is not suspicious. A new pair has no shape, and treating it as
    // guilty would stop anyone starting (Principle 1).
    const short = patternStats([{ bytes: 1e9, reads: 100 }, { bytes: 1e9, reads: 100 }]);
    expect(short.windows).toBeLessThan(MIN_WINDOWS_FOR_PATTERN);
    expect(suspicion(short)).toBe(0);
  });

  it('steepens the taper rather than refusing credit', () => {
    // Lucian's formulation — act on the diminishing returns FASTER — is the
    // right response shape even though the signal turns out to be unreliable.
    const pump = judge('pump-flat', 12, 1);
    const human = judge('human-bursty', 12, 1);
    expect(pump.taperRatio).toBeLessThan(human.taperRatio);
    expect(pump.taperRatio).toBeGreaterThan(0);
  });
});

describe('H-R1, part 2: FALSIFIED — the three measurements that sink it', () => {
  it('F1: burstiness convicts the honest POWER USER', () => {
    // The worst of the three. A person who reads 300-800 MB from one provider
    // every period is consistent, and consistent IS flat: CV ~0.26, under the
    // 0.5 floor. So the signal cannot tell a steady heavy reader from a pump,
    // and it would take earnings from exactly the user a flat byte cap also
    // punished. Volume is not evidence, and neither is regularity.
    const heavy = sweep('human-heavy', 12, 40);
    expect(heavy.max).toBeGreaterThan(0.6);
    expect(heavy.mean).toBeGreaterThan(0.5);
  });

  it('F2: trend convicts the honest GROWING reader', () => {
    // Someone following more accounts each month really does read more each
    // month. Rank trend cannot distinguish that from a ramp, because they are
    // the same shape.
    const growing = sweep('human-growing', 12, 40);
    expect(growing.mean).toBeGreaterThan(0.5);
  });

  it('F3: a careful attacker evades the shape entirely', () => {
    // The decisive one. `pump-mimic` is shaped like `human-bursty` on purpose,
    // and scores innocent — because every number a validator sees about a
    // reader is a number that reader SIGNED. Shape is fabricable at no cost.
    const mimic = sweep('pump-mimic', 12, 40);
    expect(mimic.mean).toBeLessThan(0.05);

    // And it is not a small attack: it claims more per period than the flat
    // pump the classifier catches easily.
    expect(judge('pump-mimic', 12, 1).meanMB)
      .toBeGreaterThan(judge('pump-flat', 12, 1).meanMB);
  });

  it('even a bursty human is convicted sometimes, by luck alone', () => {
    // Twelve windows is a small sample, so an honest reader can draw a rising
    // run by chance. The mean is clean; the tail is not.
    const bursty = sweep('human-bursty', 12, 40);
    expect(bursty.mean).toBeLessThan(0.05);
    expect(bursty.max).toBeGreaterThan(0.3);
  });
});

describe('sensitivity: there is no floor that works', () => {
  it('trades honest convictions against detection at every setting', () => {
    // Reported rather than tuned away. If some floor separated cleanly this
    // table would show it; none does, which is the finding.
    const rows = floorSensitivity([0.2, 0.35, 0.5, 0.8, 1.2], 20);
    for (const r of rows) {
      expect(r.honestFalsePositive, `floor ${r.floor} convicts honest readers`)
        .toBeGreaterThan(0);
    }
    // And the burstiness floor is not even the binding problem: with it
    // effectively disabled the honest conviction rate does not move, because
    // the TREND signal convicts the growing reader on its own. There is no
    // setting of this knob that fixes F2.
    const loose = floorSensitivity([0.01], 20)[0]!;
    expect(loose.honestFalsePositive).toBeCloseTo(rows[2]!.honestFalsePositive, 5);
  });
});

describe('the ceiling: Lucian\'s arithmetic, confirmed and qualified', () => {
  it('makes one fabricated pair worth a tenth of a free signup', () => {
    // "what would that do really is get the reader 1/10 of the free storage
    // provided?" — msg 68. Exactly right: at the fixed store/serve rate a
    // credited byte buys a tenth of a byte of storage.
    expect(PER_PAIR_PERIOD_CEILING_BYTES / STORE_SERVE_RATIO).toBe(FREE_TIER_BYTES / 10);
  });

  it('bounds even the attacker the shape measure misses', () => {
    // F3 evades detection completely, so the ceiling is the only thing standing
    // between it and unlimited minting. A year of it buys ~1.2 GB of storage.
    const yearly = storageYieldOfPair({
      creditedBytesPerPeriod: Infinity,
      ceilingBytes: PER_PAIR_PERIOD_CEILING_BYTES,
      periodsPerYear: 12,
      costRatio: STORE_SERVE_RATIO,
    });
    expect(yearly).toBeGreaterThan(FREE_TIER_BYTES);   // NOT dominated — stated plainly
    expect(yearly).toBeLessThan(2 * GB_BYTES);         // but bounded and small
  });

  it('is 8x better than what it replaces, and still clips honest breadth', () => {
    // The qualification. 1 GB fixes most of the damage — but a provider with a
    // 10,000-file catalogue read once by one reader still loses ~90%, because
    // a flat number cannot know how much content legitimately exists.
    const honestCatalogue = 10_000 * MB;
    expect(PER_PAIR_PERIOD_CEILING_BYTES).toBe(8 * 128 * MB);
    expect(honestCatalogue / PER_PAIR_PERIOD_CEILING_BYTES).toBeGreaterThan(9);
  });
});
