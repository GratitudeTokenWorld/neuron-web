import { describe, it, expect } from 'vitest';
import { FrameGate, frameDigest } from './frame-gate';

const jpeg = (n: number) => Uint8Array.from([0xff, 0xd8, n & 0xff, (n >> 8) & 0xff, 0xff, 0xd9]);

describe('FrameGate — only frames the camera produced since the last one sent', () => {
  it('with presented-frame callbacks: nothing new is presented → nothing is drawn', () => {
    const g = new FrameGate(true);
    expect(g.hasNew()).toBe(true);           // the first frame on screen
    g.begin();
    expect(g.accept(jpeg(1))).toBe(true);
    expect(g.hasNew()).toBe(false);          // the camera stalled: no callback since
    g.presentedFrame();
    expect(g.hasNew()).toBe(true);
    g.begin();
    g.presentedFrame();                      // presented while the last one encoded: still new
    expect(g.hasNew()).toBe(true);
  });

  it('a stalled camera re-encoded to the same bytes is dropped, in either mode', () => {
    for (const cb of [true, false]) {
      const g = new FrameGate(cb);
      const sent: number[] = [];
      // 3 live frames, a 10-frame freeze on frame 3 (the T1 18:40 trace), then live again.
      const camera = [1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5];
      for (const f of camera) {
        g.presentedFrame();
        if (!g.hasNew()) continue;
        g.begin();
        if (g.accept(jpeg(f))) sent.push(f);
      }
      expect(sent).toEqual([1, 2, 3, 4, 5]);
    }
  });

  it('without callbacks every distinct encoding goes (no clock-based gate that could send nothing)', () => {
    const g = new FrameGate(false);
    for (let i = 0; i < 5; i++) { expect(g.hasNew()).toBe(true); g.begin(); expect(g.accept(jpeg(i))).toBe(true); }
  });

  it('the digest separates frames that differ in one byte', () => {
    expect(frameDigest(jpeg(1))).not.toBe(frameDigest(jpeg(2)));
    expect(frameDigest(jpeg(7))).toBe(frameDigest(jpeg(7)));
  });
});
