import { describe, it, expect } from 'vitest';
import { CAMERA_STATUS } from './camera-status-text';

describe('camera status texts', () => {
  const texts = Object.values(CAMERA_STATUS).map(s => (typeof s === 'function' ? s(3) : s));
  const technical = /frame|template|judge|relay|attest|descriptor|share|key|model|second/i;

  it('say nothing about how the face check works', () => {
    expect(texts.length).toBeGreaterThan(4);
    for (const t of texts) expect(t).not.toMatch(technical);
    // The texts of 2026-12-26 this replaced: the pattern can match.
    for (const old of ['Making face template…', 'Checking 26 frames…', 'Second check: ready', 'Waiting for the judge…']) expect(old).toMatch(technical);
  });
});
