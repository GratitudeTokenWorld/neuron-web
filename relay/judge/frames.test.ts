import { describe, it, expect } from 'vitest';
import { jpegSize, frameAllowed, SocketFrames, MAX_FRAME_BYTES } from './frames.js';

/** A minimal JPEG header: SOI, an APP0 segment, then SOF0 with the given size. */
function jpeg(width: number, height: number, sof = 0xc0, pad = 0): Uint8Array {
  const app0 = [0xff, 0xe0, 0x00, 0x04, 0x00, 0x00];
  const sofSeg = [0xff, sof, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sofSeg, ...new Array(pad).fill(0)]);
}

describe('jpegSize / frameAllowed', () => {
  it('reads the size from the frame header without decoding', () => {
    expect(jpegSize(jpeg(640, 480))).toEqual({ width: 640, height: 480 });
    expect(jpegSize(jpeg(480, 640, 0xc2))).toEqual({ width: 480, height: 640 });   // progressive
  });

  it('is not fooled by a DHT marker (0xc4) in the SOF range', () => {
    expect(jpegSize(jpeg(640, 480, 0xc4))).toBeNull();
  });

  it('refuses what is not a JPEG, has no frame header, or is too big', () => {
    expect(jpegSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(jpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0, 0, 0]))).toBeNull();
    expect(frameAllowed(jpeg(640, 480))).toBe(true);
    expect(frameAllowed(jpeg(480, 1280))).toBe(true);
    expect(frameAllowed(jpeg(641, 480))).toBe(false);
    expect(frameAllowed(jpeg(8000, 8000))).toBe(false);
    expect(frameAllowed(jpeg(640, 1281))).toBe(false);
    expect(frameAllowed(jpeg(0, 480))).toBe(false);
    expect(frameAllowed(jpeg(640, 480, 0xc0, MAX_FRAME_BYTES))).toBe(false);
  });
});

describe('SocketFrames', () => {
  it('newest wins: a superseded frame is acked as dropped, the taken one as used — each exactly once', async () => {
    const used: number[] = [], dropped: number[] = [];
    const s = new SocketFrames(q => used.push(q), q => dropped.push(q));
    s.push({ bytes: new Uint8Array([1]), seq: 1 });
    s.push({ bytes: new Uint8Array([2]), seq: 2 });
    s.push({ bytes: new Uint8Array([3]), seq: 3 });
    expect((await s.next(10))!.seq).toBe(3);
    expect(dropped).toEqual([1, 2]);
    expect(used).toEqual([3]);
    expect(await s.next(10)).toBeNull();          // nothing newer: waits, then null
    expect(used).toEqual([3]);
  });

  it('a waiting reader wakes on the next push', async () => {
    const s = new SocketFrames();
    const p = s.next(5_000);
    setTimeout(() => s.push({ bytes: new Uint8Array([9]), seq: 7 }), 10);
    expect((await p)!.seq).toBe(7);
  });

  it('close wakes a waiting reader with null and ignores later pushes', async () => {
    const used: number[] = [];
    const s = new SocketFrames(q => used.push(q));
    const p = s.next(5_000);
    s.close();
    expect(await p).toBeNull();
    s.push({ bytes: new Uint8Array([1]), seq: 1 });
    expect(await s.next(10)).toBeNull();
    expect(used).toEqual([]);
  });
});
