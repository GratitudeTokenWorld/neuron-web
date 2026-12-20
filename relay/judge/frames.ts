/**
 * Streamed camera frames: what the judge accepts before anything decodes them,
 * and the newest-wins source the session reads from. Bounds (d0-d14 §8 #29):
 * a frame is a JPEG whose OWN header says ≤ MAX_WIDTH × MAX_HEIGHT and whose
 * bytes are ≤ MAX_FRAME_BYTES — an 8000×8000 frame is a 768 MB tensor, and a
 * pm2 restart of the relay at 1 GB.
 */
import { createHash } from 'node:crypto';

/** The client sends ≤ 640 wide at the camera's aspect; a phone held upright is 480×640, WOTLK allows up to twice as tall as wide. */
export const MAX_WIDTH = 640;
export const MAX_HEIGHT = 1280;
/** Synthetic 640×480 q80 frames measured 12.5–41 KB (d0-d14 §3.2); real webcam bytes UNKNOWN, so 6× headroom. */
export const MAX_FRAME_BYTES = 256 * 1024;

/**
 * A JPEG's size from its frame header (SOF0–SOF15 except DHT, JPG, DAC),
 * without decoding; null when it is not a JPEG or has no frame header before
 * the scan. Ported from WOTLK.FUN face/server.ts.
 */
export function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const u16 = (i: number) => (b[i]! << 8) | b[i + 1]!;
  let i = 2;
  while (i + 9 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: u16(i + 5), width: u16(i + 7) };
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    i += 2 + u16(i + 2);
  }
  return null;
}

export function frameAllowed(b: Uint8Array): boolean {
  if (b.length > MAX_FRAME_BYTES) return false;
  const size = jpegSize(b);
  return !!size && size.width > 0 && size.height > 0 && size.width <= MAX_WIDTH && size.height <= MAX_HEIGHT;
}

export function sha256Hex(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

/** One frame handed to the session: its bytes and its arrival number on the socket. */
export interface Frame { bytes: Uint8Array; seq: number }

export interface FrameSource {
  /** Waits up to `ms` for a frame newer than the last one returned; null if none came or the stream is gone. */
  next(ms: number): Promise<Frame | null>;
  readonly closed: boolean;
}

/**
 * Newest wins: a frame superseded before the judge took it is dropped, and the
 * client is told (`onDrop`), so it never waits on it and never keeps it — only
 * frames the judge analysed are in the receipt (`onUse`). Every frame is
 * acknowledged exactly once, which is what paces the client (2–3 in flight).
 */
export class SocketFrames implements FrameSource {
  private latest: Frame | null = null;
  private waiters: (() => void)[] = [];
  closed = false;

  constructor(
    private readonly onUse: (seq: number) => void = () => {},
    private readonly onDrop: (seq: number) => void = () => {},
  ) {}

  push(f: Frame): void {
    if (this.closed) return;
    if (this.latest) this.onDrop(this.latest.seq);
    this.latest = f;
    for (const w of this.waiters.splice(0)) w();
  }

  close(): void {
    this.closed = true;
    this.latest = null;
    for (const w of this.waiters.splice(0)) w();
  }

  async next(ms: number): Promise<Frame | null> {
    if (!this.latest && !this.closed) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        this.waiters.push(() => { clearTimeout(t); resolve(); });
      });
    }
    const f = this.latest;
    if (this.closed || !f) return null;
    this.latest = null;
    this.onUse(f.seq);
    return f;
  }
}
