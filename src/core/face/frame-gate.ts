/**
 * Which camera frames go to the judge: only frames the video has produced
 * since the last one sent. A stalled camera (a phone's at start-up, a busy
 * capture pipeline) keeps re-presenting its last image; re-encoding that sent
 * the judge byte-identical JPEGs, and its looped-still rule ended the session
 * as `static` (T1, 2026-12-20 18:40). Skipped, a stall is a gap in the stream,
 * which the relay's presence rule tolerates by frames AND time (922f824).
 * The relay's rule is unchanged: a client that does not skip still gets it.
 *
 * Two checks: where the browser reports presented frames
 * (`requestVideoFrameCallback`), a frame is new only if one was presented
 * since the last take; everywhere, an encoding byte-identical to the last one
 * sent is dropped. `video.currentTime` is not used: for a live stream it
 * need not move with frames, and a gate stuck on it would send nothing.
 */
export class FrameGate {
  private presented = 0;
  private taken = -1;
  private lastDigest = -1;
  private lastLength = -1;

  /** `callbackDriven`: the video reports each presented frame through `presentedFrame`. */
  constructor(readonly callbackDriven: boolean) {}

  /** The video presented a new frame (requestVideoFrameCallback fired). */
  presentedFrame(): void { this.presented++; }

  /** Is there a frame the judge has not had? Call before drawing; `begin` claims it. */
  hasNew(): boolean { return !this.callbackDriven || this.presented !== this.taken; }

  /** About to draw the current frame: whatever is presented by now is what gets encoded. */
  begin(): void { this.taken = this.presented; }

  /** The encoded frame; false = byte-identical to the last one sent (same image, re-encoded): do not send it. */
  accept(bytes: Uint8Array): boolean {
    const d = frameDigest(bytes);
    if (d === this.lastDigest && bytes.length === this.lastLength) return false;
    this.lastDigest = d; this.lastLength = bytes.length;
    return true;
  }
}

/** FNV-1a over every byte. A collision only skips one real frame (~2⁻³² a pair); it never sends a repeat. */
export function frameDigest(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]!; h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
