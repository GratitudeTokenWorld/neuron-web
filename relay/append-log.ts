/**
 * A file that only grows: bodies of bytes, each on disk before `append` resolves. What is there is never rewritten, so
 * neither a crash nor a version that misreads the file can lose it. It knows nothing of blocks (engine-blocks.ts does).
 *
 *   head   "NEBA" | version | 3 zero bytes | 16 bytes of salt | crc32 of all that
 *   frame  u32 length | u32 crc32(salt, offset, length) | first 16 bytes of sha256(salt, offset, length, body) | body
 *
 * Each frame is flushed before the next is begun, so a crash can leave only the last one unfinished: that one was never
 * acknowledged, and is put aside (`.dropped`, the latest only). Anything else that does not fit stops the relay with the
 * file untouched (S61). The salt is never served: without it a stranger's block could hold bytes that pass for a frame.
 * A last frame damaged after its flush looks unfinished too, hence `.dropped`.
 */

import { createHash, randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { crc32 } from 'zlib';
import { syncDir } from '../src/storage/sync-dir.js';
import { writeDurably } from './persist.js';

export const MAX_BODY = 4 * 1024 * 1024;
const MAGIC = Buffer.from([0x4e, 0x45, 0x42, 0x41, 2, 0, 0, 0]);   // "NEBA", version 2
const SALTED = MAGIC.length + 16;
export const HEAD_BYTES = SALTED + 4;
export const FRAME_BYTES = 24;

const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

/** Up to `length` bytes from `at`; fewer only at the end of the file. */
async function readAt(fh: fs.FileHandle, at: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, at + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

async function writeAt(fh: fs.FileHandle, buf: Buffer, at: number): Promise<void> {
  for (let done = 0; done < buf.length;) done += (await fh.write(buf, done, buf.length - done, at + done)).bytesWritten;
}

/** Its calls must not overlap: the caller waits for one before the next. */
export class AppendLog {
  private salt: Uint8Array = new Uint8Array(0);
  /** Where the next frame goes. 0: there is no file. Undefined: the file was not read yet, or could not be. */
  private end: number | undefined;

  constructor(readonly file: string) {}

  /** Every body, in the order they were appended. Throws, changing nothing, on a file that is not wholly as it was written. */
  async read(onBody: (body: Uint8Array) => void): Promise<void> {
    this.end = undefined;
    let fh: fs.FileHandle;
    try { fh = await fs.open(this.file, 'r+'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      this.end = 0;
      return;
    }
    try {
      const size = (await fh.stat()).size, head = await readAt(fh, 0, HEAD_BYTES);
      if (head.length < HEAD_BYTES || !head.subarray(0, MAGIC.length).equals(MAGIC) || crc32(head.subarray(0, SALTED)) !== head.readUInt32BE(SALTED)) {
        throw this.bad('not an archive this version can read');
      }
      this.salt = head.subarray(MAGIC.length, SALTED);
      let at = HEAD_BYTES;
      while (at < size) {
        const header = await readAt(fh, at, FRAME_BYTES), length = this.lengthIn(header, at);
        const body = length === undefined ? undefined : await readAt(fh, at + FRAME_BYTES, length);
        if (!body || body.length !== length || !this.holds(header, at, body)) {
          await this.dropUnfinished(fh, at, size, length);
          break;
        }
        onBody(new Uint8Array(body.buffer, body.byteOffset, body.length));
        at += FRAME_BYTES + length;
      }
      this.end = at;
    } finally { await fh.close(); }
  }

  /** On disk when it resolves. After a failure the same body can be appended again: it goes where it would have gone. */
  async append(body: Uint8Array): Promise<void> {
    if (!body.length || body.length > MAX_BODY) throw new Error(`${this.file}: a body of ${body.length} bytes`);
    if (this.end === undefined) await this.read(() => {});
    if (!this.end) {
      const salted = Buffer.concat([MAGIC, randomBytes(SALTED - MAGIC.length)]);
      await writeDurably(this.file, Buffer.concat([salted, u32(crc32(salted))]));
      this.salt = salted.subarray(MAGIC.length);
      this.end = HEAD_BYTES;
    }
    const at = this.end, head = this.headerOf(body, at);
    const fh = await fs.open(this.file, 'r+');
    try {
      const size = (await fh.stat()).size;
      if (size < at) throw this.bad('shorter than what was written to it');
      // What a failed append left. Gone for certain before anything is written in its place, or it could follow a whole frame.
      if (size > at) { await fh.truncate(at); await fh.sync(); }
      await writeAt(fh, Buffer.concat([head, body]), at);
      await fh.datasync();
      this.end = at + FRAME_BYTES + body.length;
    } finally { await fh.close(); }
  }

  /** Sets the whole file aside as `.bak`; the next append begins a new one. */
  async remove(): Promise<void> {
    try { await fs.rename(this.file, `${this.file}.bak`); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    this.end = 0;
    await syncDir(path.dirname(this.file));
  }

  private bad(why: string): Error {
    return new Error(`${this.file} is unreadable (${why}): restore it, or move it away to start without it. Nothing was changed`);
  }

  private place(at: number, length: number): Buffer {
    const b = Buffer.alloc(12);
    b.writeBigUInt64BE(BigInt(at));
    b.writeUInt32BE(length, 8);
    return b;
  }
  private checkOf(at: number, length: number): number { return crc32(this.place(at, length), crc32(this.salt)); }
  private hashOf(at: number, body: Uint8Array): Buffer {
    return createHash('sha256').update(this.salt).update(this.place(at, body.length)).update(body).digest().subarray(0, 16);
  }
  private headerOf(body: Uint8Array, at: number): Buffer {
    return Buffer.concat([u32(body.length), u32(this.checkOf(at, body.length)), this.hashOf(at, body)]);
  }
  /** The body length a header at `at` states, if it is one. */
  private lengthIn(header: Buffer, at: number): number | undefined {
    if (header.length < FRAME_BYTES) return undefined;
    const length = header.readUInt32BE(0);
    return length > 0 && length <= MAX_BODY && header.readUInt32BE(4) === this.checkOf(at, length) ? length : undefined;
  }
  private holds(header: Buffer, at: number, body: Uint8Array): boolean { return this.hashOf(at, body).equals(header.subarray(8)); }

  /** What begins at `at` is no frame: cut off if it is the last append, never finished; else damage, and it throws. */
  private async dropUnfinished(fh: fs.FileHandle, at: number, size: number, length: number | undefined): Promise<void> {
    const damaged = () => this.bad(`damaged at byte ${at}`);
    // More than one append leaves, or something after a frame of known length, so a later one was begun.
    if (size - at > FRAME_BYTES + MAX_BODY || (length !== undefined && size > at + FRAME_BYTES + length)) throw damaged();
    const rest = await readAt(fh, at, size - at);
    for (let o = 1; o + FRAME_BYTES < rest.length; o++) {
      const header = rest.subarray(o, o + FRAME_BYTES), n = this.lengthIn(header, at + o), start = o + FRAME_BYTES;
      if (n !== undefined && start + n <= rest.length && this.holds(header, at + o, rest.subarray(start, start + n))) throw damaged();
    }
    await writeDurably(`${this.file}.dropped`, rest);
    await fh.truncate(at);
    await fh.sync();
    console.warn(`[Archive] ${this.file}: dropped an unfinished last write (${rest.length} bytes, kept in ${this.file}.dropped)`);
  }
}
