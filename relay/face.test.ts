import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { createHmac } from 'crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { FACE_DB_FILE } from './config.js';
import { eraseFaces, FACE_MATCH_THRESHOLD, faceDB, findMatchingFace, loadFaceDB, markFacesDirty, saveFaceDB, setFaceDB, validateDescriptor } from './face.js';
import { mintTurnCredentials } from './turn.js';
import { MATCH_THRESHOLD } from '../src/core/face/matching.js';
import { FACE_MODEL } from '../src/core/face/sface.js';

/** A descriptor at distance `d` from the all-zero one (all the displacement on component 0). */
const at = (d: number) => { const v = new Array(128).fill(0); v[0] = d; return v; };

describe('findMatchingFace — the relay\'s Sybil gate, on RAW descriptors', () => {
  beforeEach(() => { setFaceDB([]); });

  it('matches strictly inside FACE_MATCH_THRESHOLD (= the client MATCH_THRESHOLD)', () => {
    expect(FACE_MATCH_THRESHOLD).toBe(MATCH_THRESHOLD);
    setFaceDB([{ model: FACE_MODEL, descriptor: at(0), count: 1, network: 'testnet', nid: 'n' }]);
    expect(findMatchingFace(at(0.899), 'testnet')?.nid).toBe('n');
    expect(findMatchingFace(at(0.9), 'testnet')).toBeNull();
    expect(findMatchingFace(at(1.2), 'testnet')).toBeNull();
  });

  it('returns the CLOSEST match when several are inside the threshold', () => {
    setFaceDB([
      { model: FACE_MODEL, descriptor: at(0.0), count: 1, network: 'testnet', nid: 'far' },
      { model: FACE_MODEL, descriptor: at(0.3), count: 1, network: 'testnet', nid: 'near' },
    ]);
    expect(findMatchingFace(at(0.25), 'testnet')?.nid).toBe('near');
  });

  it('never matches across networks', () => {
    setFaceDB([{ model: FACE_MODEL, descriptor: at(0), count: 1, network: 'mainnet', nid: 'n' }]);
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

describe('stored faces — kept by every restart and update, gone after a network reset', () => {
  const face = { model: FACE_MODEL, descriptor: new Array(128).fill(0.1), count: 1, network: 'testnet', nid: 'n', bound: { a: 0 } };
  beforeEach(() => { rmSync(FACE_DB_FILE, { force: true }); rmSync(`${FACE_DB_FILE}.bak`, { force: true }); setFaceDB([]); });

  it('a restart loads what was saved, fields it does not know included', async () => {
    const newer = { ...face, fieldFromAnotherVersion: 1 };
    setFaceDB([newer]);
    markFacesDirty();
    await saveFaceDB();
    setFaceDB([]);
    await loadFaceDB();
    expect(faceDB()).toEqual([newer]);
  });

  it('a file it cannot read stops the relay and stays as it was; only a missing one means no faces', async () => {
    for (const bad of ['[{"descriptor":[0.1', '{"version":2}']) {
      writeFileSync(FACE_DB_FILE, bad);
      await expect(loadFaceDB()).rejects.toThrow();
      expect(readFileSync(FACE_DB_FILE, 'utf8')).toBe(bad);
    }
    rmSync(FACE_DB_FILE);
    await loadFaceDB();
    expect(faceDB()).toEqual([]);
  });

  it('faces of another model stop the relay and stay as they were: never compared, dropped or overwritten', async () => {
    const { model: _, ...unnamed } = face;
    for (const other of [{ ...face, model: 'dlib-1' }, unnamed]) {
      const text = JSON.stringify([face, other]);
      writeFileSync(FACE_DB_FILE, text);
      await expect(loadFaceDB()).rejects.toThrow('runs only');
      expect(faceDB()).toEqual([]);
      expect(readFileSync(FACE_DB_FILE, 'utf8')).toBe(text);
    }
  });

  it('a reset leaves no face on disk, the .bak included', async () => {
    setFaceDB([face]);
    for (let i = 0; i < 2; i++) { markFacesDirty(); await saveFaceDB(); }
    expect(existsSync(`${FACE_DB_FILE}.bak`)).toBe(true);
    await eraseFaces('testnet');
    expect(JSON.parse(readFileSync(FACE_DB_FILE, 'utf8'))).toEqual([]);
    expect(existsSync(`${FACE_DB_FILE}.bak`)).toBe(false);
  });
});
