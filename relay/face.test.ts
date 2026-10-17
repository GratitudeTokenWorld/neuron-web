import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { createHmac } from 'crypto';
import { FACE_MATCH_THRESHOLD, findMatchingFace, setFaceDB, validateDescriptor } from './face.js';
import { mintTurnCredentials } from './turn.js';

/** A descriptor at distance `d` from the all-zero one (all the displacement on component 0). */
const at = (d: number) => { const v = new Array(128).fill(0); v[0] = d; return v; };

describe('findMatchingFace — the relay\'s Sybil gate, on RAW descriptors', () => {
  beforeEach(() => { setFaceDB([]); });

  it('matches strictly inside FACE_MATCH_THRESHOLD (0.45, = the client MATCH_THRESHOLD)', () => {
    expect(FACE_MATCH_THRESHOLD).toBe(0.45);
    setFaceDB([{ descriptor: at(0), count: 1, network: 'testnet', nid: 'n' }]);
    expect(findMatchingFace(at(0.449), 'testnet')?.nid).toBe('n');
    expect(findMatchingFace(at(0.45), 'testnet')).toBeNull();
    expect(findMatchingFace(at(0.6), 'testnet')).toBeNull();
  });

  it('returns the CLOSEST match when several are inside the threshold', () => {
    setFaceDB([
      { descriptor: at(0.0), count: 1, network: 'testnet', nid: 'far' },
      { descriptor: at(0.3), count: 1, network: 'testnet', nid: 'near' },
    ]);
    expect(findMatchingFace(at(0.25), 'testnet')?.nid).toBe('near');
  });

  it('never matches across networks', () => {
    setFaceDB([{ descriptor: at(0), count: 1, network: 'mainnet', nid: 'n' }]);
    expect(findMatchingFace(at(0), 'testnet')).toBeNull();
  });
});

describe('validateDescriptor', () => {
  it('accepts exactly 128 finite numbers in (-2, 2)', () => {
    expect(validateDescriptor(new Array(128).fill(0.5))).toBe(true);
  });
  it('rejects wrong length, non-numbers, NaN/Infinity and out-of-range values', () => {
    expect(validateDescriptor(new Array(127).fill(0))).toBe(false);
    expect(validateDescriptor(new Array(129).fill(0))).toBe(false);
    expect(validateDescriptor('x'.repeat(128))).toBe(false);
    expect(validateDescriptor(null)).toBe(false);
    for (const bad of [NaN, Infinity, 2, -2, '0.1']) {
      const v: unknown[] = new Array(128).fill(0);
      v[5] = bad;
      expect(validateDescriptor(v), String(bad)).toBe(false);
    }
  });
});

describe('mintTurnCredentials — coturn REST scheme', () => {
  it('username = <expiry>:neuron, credential = base64 HMAC-SHA1(secret, username)', () => {
    const c = mintTurnCredentials('s3cret', '203.0.113.7', 1_700_000_000_500, 3478, 3600);
    expect(c.username).toBe(`${1_700_000_000 + 3600}:neuron`);
    expect(c.credential).toBe(createHmac('sha1', 's3cret').update(c.username).digest('base64'));
    expect(c.urls).toEqual(['turn:203.0.113.7:3478?transport=udp', 'turn:203.0.113.7:3478?transport=tcp']);
    expect(c.ttl).toBe(3600);
    // The secret itself never appears in what is handed out.
    expect(JSON.stringify(c)).not.toContain('s3cret');
  });
});
