import { describe, it, expect } from 'vitest';
import { declaredLength, readBody } from './read-body';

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

  it('without a length, or with one larger than what comes, reads until the close as before', async () => {
    expect((await readBody(new Response(body([3, 3], true)))).byteLength).toBe(6);
    expect(await within(readBody(new Response(body([3, 3])))).catch((e: Error) => e.message)).toBe('still waiting for the close');
    const short = new Response(body([3, 3], true), { status: 200, headers: { 'Content-Length': '100' } });
    expect((await readBody(short)).byteLength).toBe(6);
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
