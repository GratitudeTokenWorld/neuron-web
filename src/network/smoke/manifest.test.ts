import { describe, it, expect } from 'vitest';
import {
  STREAM_CHUNK_SIZE, isChunked, splitChunks, chunksForRange, sliceChunk,
  manifestSubCids, parseByteRange,
} from './manifest';
import { computeCID, verifyCID, concatBytes } from './cid';
import { encryptBytes, decryptBytes } from '../../core/crypto';

function pattern(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + (i >>> 8)) & 0xff;
  return out;
}

async function aesKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

describe('chunk boundaries', () => {
  it('exactly STREAM_CHUNK_SIZE is one block, not the chunked path; one byte over is two chunks', () => {
    expect(isChunked(STREAM_CHUNK_SIZE)).toBe(false);
    expect(isChunked(STREAM_CHUNK_SIZE + 1)).toBe(true);

    const exact = splitChunks(pattern(STREAM_CHUNK_SIZE));
    expect(exact.map(c => c.byteLength)).toEqual([STREAM_CHUNK_SIZE]);

    const over = splitChunks(pattern(STREAM_CHUNK_SIZE + 1));
    expect(over.map(c => c.byteLength)).toEqual([STREAM_CHUNK_SIZE, 1]);
  });

  it('empty data yields no chunks; small chunk sizes split evenly with a remainder', () => {
    expect(splitChunks(new Uint8Array(0))).toEqual([]);
    expect(splitChunks(pattern(10), 4).map(c => c.byteLength)).toEqual([4, 4, 2]);
    expect(splitChunks(pattern(8), 4).map(c => c.byteLength)).toEqual([4, 4]);
  });
});

describe('chunk + manifest round trip', () => {
  it('splits, encrypts, addresses, decrypts and reassembles one byte over a chunk', async () => {
    const data = pattern(STREAM_CHUNK_SIZE + 1);
    const key = await aesKey();
    const stored: { cid: string; bytes: Uint8Array }[] = [];
    for (const slice of splitChunks(data)) {
      const bytes = await encryptBytes(slice, key);
      stored.push({ cid: await computeCID(bytes), bytes });
    }
    // Manifest as written by storeWithMeta, parsed back as clearCached does.
    const manifest = JSON.parse(JSON.stringify({
      size: data.byteLength, streamChunks: stored.map(s => ({ cid: s.cid, size: s.bytes.byteLength })),
    })) as Record<string, unknown>;
    expect(manifestSubCids(manifest)).toEqual(stored.map(s => s.cid));

    const parts: Uint8Array[] = [];
    for (const s of stored) {
      expect(await verifyCID(s.cid, s.bytes)).toBe(true);
      const plain = await decryptBytes(s.bytes, key);
      expect(plain).toBeDefined();
      parts.push(plain!);
    }
    // A plain scan, not toEqual: a deep diff over 8 MB costs ~20 s.
    const joined = concatBytes(parts);
    expect(joined.byteLength).toBe(data.byteLength);
    let firstDiff = -1;
    for (let i = 0; i < data.byteLength; i++) if (joined[i] !== data[i]) { firstDiff = i; break; }
    expect(firstDiff).toBe(-1);
  });

  it('a tampered chunk fails both the CID check and decryption', async () => {
    const key = await aesKey();
    const bytes = await encryptBytes(pattern(1024), key);
    const cid = await computeCID(bytes);
    const tampered = bytes.slice();
    tampered[100] ^= 0x01;
    expect(await verifyCID(cid, tampered)).toBe(false);
    expect(await decryptBytes(tampered, key)).toBeUndefined();
  });
});

describe('range reads over chunks', () => {
  // Reassemble [start, end] from the plan exactly as getChunkBytes does.
  function readRange(data: Uint8Array, chunkSize: number, start: number, end: number): Uint8Array {
    const chunks = splitChunks(data, chunkSize);
    const plan = chunksForRange(data.byteLength, chunks.length, start, end, chunkSize);
    const parts = plan.map(({ index, plainOffset }) => sliceChunk(chunks[index], plainOffset, start, end));
    return parts.length === 1 ? parts[0] : concatBytes(parts);
  }

  it('matches a direct slice for every range in a small file', () => {
    const data = pattern(23);
    for (let start = 0; start < 23; start++) {
      for (let end = start; end < 23; end++) {
        expect(readRange(data, 5, start, end)).toEqual(data.slice(start, end + 1));
      }
    }
  });

  it('reads only the overlapping chunks', () => {
    expect(chunksForRange(20, 4, 0, 4, 5)).toEqual([{ index: 0, plainOffset: 0 }]);
    expect(chunksForRange(20, 4, 4, 5, 5)).toEqual([{ index: 0, plainOffset: 0 }, { index: 1, plainOffset: 5 }]);
    expect(chunksForRange(21, 5, 20, 20, 5)).toEqual([{ index: 4, plainOffset: 20 }]);
  });

  it('a range ending past the file is clamped to the last byte', () => {
    const data = pattern(12);
    expect(readRange(data, 5, 8, 1_000)).toEqual(data.slice(8));
  });

  it('at production chunk size, a range straddling the boundary spans both chunks', () => {
    const data = pattern(STREAM_CHUNK_SIZE + 1);
    const out = readRange(data, STREAM_CHUNK_SIZE, STREAM_CHUNK_SIZE - 2, STREAM_CHUNK_SIZE);
    expect(Array.from(out)).toEqual(Array.from(data.slice(STREAM_CHUNK_SIZE - 2)));
  });
});

describe('manifestSubCids', () => {
  it('reads contentCid and chunk cids, ignoring malformed entries', () => {
    expect(manifestSubCids({ contentCid: 'a' })).toEqual(['a']);
    expect(manifestSubCids({ streamChunks: [{ cid: 'x' }, { cid: 7 }, {}] })).toEqual(['x']);
    expect(manifestSubCids({ contentCid: 3, streamChunks: 'nope' })).toEqual([]);
  });
});

describe('parseByteRange', () => {
  it('serves the whole body without a header or with an unsupported form', () => {
    expect(parseByteRange(null, 10)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=5-', 10)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=0-1,3-4', 10)).toEqual({ kind: 'none' });
  });

  it('clamps the end and rejects a start past the body', () => {
    expect(parseByteRange('bytes=2-4', 10)).toEqual({ kind: 'range', start: 2, end: 4 });
    expect(parseByteRange('bytes=8-99', 10)).toEqual({ kind: 'range', start: 8, end: 9 });
    expect(parseByteRange('bytes=10-12', 10)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=5-3', 10)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=0-0', 0)).toEqual({ kind: 'unsatisfiable' });
  });
});
