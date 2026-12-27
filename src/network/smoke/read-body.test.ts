import { describe, it, expect } from 'vitest';
import { declaredLength, MAX_READ_BYTES, readBody } from './read-body';

/** A body that sends `chunks` and then, like a smoke channel Chromium has not reported closed, never ends unless `close`. */
function body(chunks: number[], close = false): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) { c.enqueue(new Uint8Array(chunks[i]).fill(i + 1)); i++; return; }
      if (close) c.close();
      return new Promise(() => {});   // the close is still on its way
    },
  });
}

const within = <T>(p: Promise<T>, ms = 200) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('still waiting for the close')), ms))]);

describe('declaredLength — when to stop reading, never whether to trust the bytes', () => {
  it('reads the span of a 206 and the Content-Length of a 200', () => {
    expect(declaredLength(new Response(null, { status: 206, headers: { 'Content-Range': 'bytes 0-16383/262144' } }))).toBe(16_384);
    expect(declaredLength(new Response(null, { status: 206, headers: { 'Content-Range': 'bytes 10-19/*' } }))).toBe(10);
    expect(declaredLength(new Response(null, { status: 200, headers: { 'Content-Length': '262144' } }))).toBe(262_144);
  });

  it('has none when absent, malformed, inverted, or on a status that carries neither', () => {
    expect(declaredLength(new Response(null, { status: 200 }))).toBeUndefined();
    expect(declaredLength(new Response(null, { status: 206 }))).toBeUndefined();
    expect(declaredLength(new Response(null, { status: 206, headers: { 'Content-Range': 'bytes 9-3/20' } }))).toBeUndefined();
    expect(declaredLength(new Response(null, { status: 206, headers: { 'Content-Range': 'bytes */20' } }))).toBeUndefined();
    expect(declaredLength(new Response(null, { status: 200, headers: { 'Content-Length': '12abc' } }))).toBeUndefined();
    expect(declaredLength(new Response(null, { status: 200, headers: { 'Content-Length': '1e9' } }))).toBeUndefined();
    expect(declaredLength(new Response(null, { status: 404, headers: { 'Content-Length': '5' } }))).toBeUndefined();
  });
});

describe('readBody — ends at the declared last byte, not at the channel close', () => {
  it('returns as soon as the declared length is in, though the close never comes', async () => {
    const seen: number[] = [];
    const r = new Response(body([4, 4, 2]), { status: 206, headers: { 'Content-Range': 'bytes 0-9/10' } });
    const got = await within(readBody(r, n => seen.push(n)));
    expect([...got]).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3]);
    expect(seen).toEqual([4, 4, 2]);
  });

  it('without a length reads until the close; a close before the declared length is a lost connection, not a short block', async () => {
    expect((await readBody(new Response(body([3, 3], true)))).byteLength).toBe(6);
    expect(await within(readBody(new Response(body([3, 3])))).catch((e: Error) => e.message)).toBe('still waiting for the close');
    const short = new Response(body([3, 3], true), { status: 200, headers: { 'Content-Length': '100' } });
    await expect(readBody(short)).rejects.toThrow('closed after 6 of 100 bytes');
    const none = new Response(body([], true), { status: 206, headers: { 'Content-Range': 'bytes 0-9/10' } });
    await expect(readBody(none)).rejects.toThrow('closed after 0 of 10 bytes');
  });

  it('a chunk that runs past the declared length is not cut: it reads on until the close and the hash judges it', async () => {
    const r = new Response(body([4, 4], true), { status: 206, headers: { 'Content-Range': 'bytes 0-5/8' } });
    expect((await readBody(r)).byteLength).toBe(8);
    // Without the close it is still waiting: overshooting the length is not "arrived exactly".
    const open = new Response(body([4, 4]), { status: 206, headers: { 'Content-Range': 'bytes 0-5/8' } });
    expect(await within(readBody(open)).catch((e: Error) => e.message)).toBe('still waiting for the close');
  });

  it('a length smaller than the block stops there, so a lying header yields bytes the hash check refuses', async () => {
    const r = new Response(body([4, 4]), { status: 200, headers: { 'Content-Length': '4' } });
    expect((await within(readBody(r))).byteLength).toBe(4);
  });
});

describe('readBody — a peer cannot fill this device\'s memory', () => {
  /** Sends 1 MB pieces without end, and records whether it was cut off. */
  function flood() {
    const f = { sent: 0, cut: false, body: undefined as unknown as ReadableStream<Uint8Array> };
    f.body = new ReadableStream<Uint8Array>({ pull(c) { f.sent += 1 << 20; c.enqueue(new Uint8Array(1 << 20)); }, cancel() { f.cut = true; } });
    return f;
  }

  it('an endless body without a length stops at the limit, and the peer is cut off', async () => {
    const f = flood();
    await expect(readBody(new Response(f.body))).rejects.toThrow(`sent over ${MAX_READ_BYTES} bytes`);
    expect(f.cut).toBe(true);
    expect(f.sent).toBeLessThan(MAX_READ_BYTES + (3 << 20));
  });

  it('a declared terabyte is refused before a byte is kept', async () => {
    const f = flood();
    const r = new Response(f.body, { status: 206, headers: { 'Content-Range': 'bytes 0-1099511627775/1099511627776' } });
    await expect(readBody(r, () => { throw new Error('read'); }, { max: 16_384 })).rejects.toThrow('declared 1099511627776 bytes, over 16384');
    expect(f.cut).toBe(true);
  });

  it('exactly the limit is taken', async () => {
    expect((await readBody(new Response(body([10, 6], true)), undefined, { max: 16 })).byteLength).toBe(16);
  });

  it('given up: a silent peer, and one asked after the time ran out, are both cut off', async () => {
    for (const early of [true, false]) {
      let cut = false;
      const ctl = new AbortController();
      const r = new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel() { cut = true; } }));
      if (early) ctl.abort();
      const read = within(readBody(r, undefined, { signal: ctl.signal }));
      ctl.abort();
      await expect(read).rejects.toThrow('given up');
      expect(cut).toBe(true);
    }
  });
});
