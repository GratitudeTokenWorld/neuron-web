import { describe, it, expect } from 'vitest';
import { coveredFiles, chargeableBytes } from './storage-charge.js';
import { FREE_TIER_BYTES, GB_BYTES } from './storage-price.js';

/** In ten copies. */
const GB = 10 * GB_BYTES;

describe('coveredFiles — custody follows coverage', () => {
  const files = [
    { cid: 'a', sizeBytes: 0.6 * GB },
    { cid: 'b', sizeBytes: 0.4 * GB },
    { cid: 'c', sizeBytes: 5 * GB },
    { cid: 'd', sizeBytes: 1 },
  ];

  it('covers everything while paid', () => {
    expect([...coveredFiles(files, false)]).toEqual(['a', 'b', 'c', 'd']);
  });

  it('once lapsed, only the free prefix in priority order', () => {
    // d is tiny but sits after c: the prefix is positional, as one sum proof shows it.
    expect([...coveredFiles(files, true)]).toEqual(['a', 'b']);
  });

  it('chargeable bytes are what lies beyond the free tier', () => {
    expect(chargeableBytes(FREE_TIER_BYTES - 1)).toBe(0);
    expect(chargeableBytes(FREE_TIER_BYTES + 5)).toBe(5);
  });
});
