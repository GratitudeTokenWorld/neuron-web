import { describe, it, expect } from 'vitest';
import { computeCID } from './cid';
import { decodeFileManifest, encodeFileManifest, ENCRYPTION_OVERHEAD, tryDecodeFileManifest } from './manifest-codec';
import { STREAM_CHUNK_SIZE, type FullMeta } from './manifest';

/**
 * The file manifest's one stored and wire form (DECISIONS 2026-12-20). A
 * manifest is addressed by its bytes, so the decoder must accept exactly what
 * the encoder writes and nothing else.
 */

const cidA = await computeCID(new Uint8Array([1]));
const cidB = await computeCID(new Uint8Array([2]));
const cidC = await computeCID(new Uint8Array([3]));

const small: FullMeta = { mimeType: 'image/png', name: 'cat.png', size: 1234, encrypted: false, timestamp: 1_797_000_000_000, contentCid: cidA, contentPieces: 'a1'.repeat(32) };
const big: FullMeta = {
  mimeType: 'video/mp4', size: 2 * STREAM_CHUNK_SIZE + 5, encrypted: true, timestamp: 1_797_000_000_001,
  streamChunks: [
    { cid: cidA, size: STREAM_CHUNK_SIZE + ENCRYPTION_OVERHEAD, pieces: 'a1'.repeat(32) },
    { cid: cidB, size: STREAM_CHUNK_SIZE + ENCRYPTION_OVERHEAD, pieces: 'b2'.repeat(32) },
    { cid: cidC, size: 5 + ENCRYPTION_OVERHEAD, pieces: 'c3'.repeat(32) },
  ],
};

describe('round trip', () => {
  it('a single-block file, named, public', () => {
    expect(decodeFileManifest(encodeFileManifest(small))).toEqual(small);
  });
  it('a chunked encrypted file: chunk sizes derived, IV + tag included', () => {
    expect(decodeFileManifest(encodeFileManifest(big))).toEqual(big);
  });
  it('an unnamed file stays unnamed, an empty name stays empty', () => {
    const { name: _n, ...unnamed } = small;
    expect(decodeFileManifest(encodeFileManifest(unnamed))).toEqual(unnamed);
    expect(decodeFileManifest(encodeFileManifest({ ...small, name: '' })).name).toBe('');
  });
  it('MEASURED: a 3-chunk manifest is 3 digests and 3 roots over pieces plus framing, vs the JSON it replaces', () => {
    const bin = encodeFileManifest(big).length;
    const json = new TextEncoder().encode(JSON.stringify(big)).length;
    expect(bin).toBe(3 + 1 + 1 + 4 + 6 + 1 + 'video/mp4'.length + 4 + 3 * 64);   // magic, version, flags, size, ts, mime, chunkSize, digests and roots
    expect(json).toBeGreaterThan(2 * bin);
  });
});

describe('one encoding: the decoder refuses everything else', () => {
  const good = encodeFileManifest(small);
  it('another magic, another version, unknown flags', () => {
    for (const [i, v] of [[0, 0x4f], [3, 1], [4, 0x80]] as const) {
      const b = good.slice(); b[i] = v;
      expect(() => decodeFileManifest(b)).toThrow();
    }
  });
  it('truncation and trailing bytes', () => {
    expect(() => decodeFileManifest(good.slice(0, good.length - 1))).toThrow();
    expect(() => decodeFileManifest(Uint8Array.of(...good, 0))).toThrow();
  });
  it('a non-minimal varint (a second encoding of one size)', () => {
    // size 1234 = 0xd2 0x09; padded as 0xd2 0x89 0x00
    const at = 5;
    expect([good[at], good[at + 1]]).toEqual([0xd2, 0x09]);
    const padded = Uint8Array.of(...good.slice(0, at), 0xd2, 0x89, 0x00, ...good.slice(at + 2));
    expect(() => decodeFileManifest(padded)).toThrow(/non-minimal/);
  });
  it('a chunkSize that is not the canonical one for its size', () => {
    const one: FullMeta = { ...small, contentCid: undefined, streamChunks: [{ cid: cidA, size: small.size, pieces: 'a1'.repeat(32) }] };
    delete one.contentCid; delete one.contentPieces;
    const ok = encodeFileManifest(one);
    expect(decodeFileManifest(ok)).toEqual(one);
    // A one-chunk file stating chunkSize > size: same file, second encoding.
    const flagsAt = 4, sizeAt = 5;
    expect(ok[flagsAt]! & 2).toBe(2);
    const mimeEnd = sizeAt + 2 + 6 + 1 + 'image/png'.length + 1 + 'cat.png'.length;
    expect([ok[mimeEnd], ok[mimeEnd + 1]]).toEqual([0xd2, 0x09]);   // chunkSize = 1234
    const over = Uint8Array.of(...ok.slice(0, mimeEnd), 0xd3, 0x09, ...ok.slice(mimeEnd + 2));
    expect(() => decodeFileManifest(over)).toThrow(/chunkSize/);
  });
  it('a size claiming more chunks than the bytes hold is refused before any allocation', () => {
    const b = encodeFileManifest(big);
    const huge = Uint8Array.of(...b.slice(0, 5), 0xff, 0xff, 0xff, 0xff, 0x0f, ...b.slice(9));
    expect(() => decodeFileManifest(huge)).toThrow();
  });
  it('raw content is not a manifest (the delete path tells them apart)', () => {
    expect(tryDecodeFileManifest(new TextEncoder().encode('{"contentCid":"x"}'))).toBeUndefined();
    expect(tryDecodeFileManifest(new Uint8Array(64))).toBeUndefined();
  });
});

describe('the encoder refuses what it could not give back', () => {
  it('a chunk whose stored size the derivation would not reproduce', () => {
    const bent = { ...big, streamChunks: big.streamChunks!.map((c, i) => (i === 1 ? { ...c, size: c.size - 1 } : c)) };
    expect(() => encodeFileManifest(bent)).toThrow(/derivable/);
  });
  it('a CID that is not CIDv1 raw sha2-256, or not in canonical form', () => {
    expect(() => encodeFileManifest({ ...small, contentCid: 'bafy-not-a-cid' })).toThrow();
    expect(() => encodeFileManifest({ ...small, contentCid: cidA.toUpperCase() })).toThrow();
  });
  it('a block without the root over its pieces: its owner could never sign for a copy', () => {
    expect(() => encodeFileManifest({ ...small, contentPieces: undefined })).toThrow(/pieces/);
    expect(() => encodeFileManifest({ ...big, streamChunks: big.streamChunks!.map(c => ({ ...c, pieces: 'x' })) })).toThrow(/pieces/);
  });
  it('both a content CID and chunks, or neither', () => {
    expect(() => encodeFileManifest({ ...small, streamChunks: big.streamChunks })).toThrow();
    const { contentCid: _c, ...none } = small;
    expect(() => encodeFileManifest(none)).toThrow();
  });
});
