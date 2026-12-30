import { describe, it, expect } from 'vitest';
import {
  MATCH_THRESHOLD, QUANT_BIN, ENROLL_SPREAD_LIMIT, ENROLL_SPREAD_WARN,
  compareFaces, descriptorSpread, classifySpread, averageDescriptors, quantizeDescriptor,
  measuredFace, readCanonical, writeCanonical,
} from './matching';
import { FACE_MODEL } from './sface';

const zeros = () => new Array(128).fill(0);
/** b = a shifted by `d` along one axis: Euclidean distance exactly |d| when d² round-trips. */
const shifted = (d: number, axis = 0) => { const v = zeros(); v[axis] = d; return v; };

describe('the constants that two gates must agree on', () => {
  it('MATCH_THRESHOLD is 0.9 and the spread gates derive from it', () => {
    // relay/face.ts FACE_MATCH_THRESHOLD is this constant, imported (ARCHITECTURE.md §10.6).
    expect(MATCH_THRESHOLD).toBe(0.9);
    expect(ENROLL_SPREAD_LIMIT).toBe(MATCH_THRESHOLD);
    expect(ENROLL_SPREAD_WARN).toBe(MATCH_THRESHOLD / 2);
    expect(QUANT_BIN).toBe(0.1);
  });
});

describe('compareFaces — the boundary at exactly 0.9', () => {
  it('a distance of exactly MATCH_THRESHOLD does NOT match (strictly below passes)', () => {
    const r = compareFaces(zeros(), shifted(MATCH_THRESHOLD));
    expect(r.distance).toBe(MATCH_THRESHOLD);   // Math.sqrt(0.9 ** 2) round-trips
    expect(r.match).toBe(false);
  });

  it('the next representable distance below matches, the next above does not', () => {
    const below = 0.8999999999999999;  // the double just under 0.9
    const above = 0.9000000000000001;  // the double just over 0.9
    const rb = compareFaces(zeros(), shifted(below));
    const ra = compareFaces(zeros(), shifted(above));
    expect(rb.distance).toBeLessThan(MATCH_THRESHOLD);
    expect(rb.match).toBe(true);
    expect(ra.distance).toBeGreaterThan(MATCH_THRESHOLD);
    expect(ra.match).toBe(false);
  });

  it('is symmetric and reads only the 128 components', () => {
    const a = zeros().map((_, i) => Math.sin(i) * 0.08);
    const b = zeros().map((_, i) => Math.cos(i) * 0.08);
    expect(compareFaces(a, b).distance).toBe(compareFaces(b, a).distance);
    expect(compareFaces([...a, 99], [...a, -99]).distance).toBe(0);
  });

  it('compares RAW values: a pair inside the gate stays inside — quantizing first would push it out', () => {
    // Components straddle bin edges, so the quantized pair is far further apart (the shipped D-class bug).
    // Every component moves 0.02 across the 0.05 bin edge; one moves 0.30.
    const a = zeros().map(() => 0.04);
    const b = zeros().map(() => 0.06);
    b[0] = 0.34;
    const raw = compareFaces(a, b);
    expect(raw.distance).toBeCloseTo(Math.sqrt(127 * 0.02 ** 2 + 0.3 ** 2), 9);   // ≈ 0.375
    expect(raw.match).toBe(true);
    const q = compareFaces(quantizeDescriptor(a), quantizeDescriptor(b));
    expect(q.distance).toBeGreaterThan(MATCH_THRESHOLD);
    expect(q.match).toBe(false);
  });
});

describe('enrollment spread', () => {
  it('pairwise mean and max; one sample has no pairs', () => {
    expect(descriptorSpread([zeros()])).toEqual({ mean: 0, max: 0 });
    const s = descriptorSpread([zeros(), shifted(0.1), shifted(0.3)]);
    expect(s.max).toBeCloseTo(0.3, 12);
    expect(s.mean).toBeCloseTo((0.1 + 0.3 + 0.2) / 3, 12);
  });

  it('classifies at the documented boundaries: reject AT the limit, warn AT the warn line', () => {
    expect(classifySpread(0.15)).toBe('ok');            // the measured good captures
    expect(classifySpread(ENROLL_SPREAD_WARN - 1e-9)).toBe('ok');
    expect(classifySpread(ENROLL_SPREAD_WARN)).toBe('warn');
    expect(classifySpread(ENROLL_SPREAD_LIMIT - 1e-9)).toBe('warn');
    expect(classifySpread(ENROLL_SPREAD_LIMIT)).toBe('reject');
  });

  it('the canonical is the mean direction, back at length 1 however much the samples disagree', () => {
    const c = averageDescriptors([shifted(1), shifted(1), shifted(1, 5)]);
    expect(c[0]).toBeCloseTo(2 / Math.sqrt(5), 12);
    expect(c[5]).toBeCloseTo(1 / Math.sqrt(5), 12);
    expect(c.length).toBe(128);
    expect(Math.hypot(...c)).toBeCloseTo(1, 12);
  });
});

describe('the canonical as stored in a key blob', () => {
  it('carries the model that made it, and comes back exactly', () => {
    const d = averageDescriptors([shifted(1), shifted(1, 7)]);
    expect(readCanonical(writeCanonical(measuredFace(d)))).toEqual({ model: FACE_MODEL, descriptor: d });
  });

  it('refuses anything else, a bare list of numbers included', () => {
    for (const bad of ['', 'null', '[0.1,0.2]', '{"model":"m"}', '{"descriptor":[1]}', '{"model":"m","descriptor":[]}', '{"model":"m","descriptor":[1,null]}']) {
      expect(readCanonical(bad), bad).toBeNull();
    }
  });
});
