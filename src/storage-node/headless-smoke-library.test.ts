import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpListener } from '@sinclair/smoke/http/listener.mjs';
import { NetSocket } from '@sinclair/smoke/net/socket.mjs';

/**
 * What patches/@sinclair+smoke+0.8.9.patch changes in the installed library: nothing a peer sends or stops sending may
 * end the storage node program (it exits on an unhandled rejection), leave a timer running, or make it reserve memory.
 */

/** A data channel under the test's control, and smoke's socket on it. */
function channel() {
  const dc = Object.assign(new EventTarget(), {
    readyState: 'open', bufferedAmount: 0, binaryType: '', label: '5891', sent: [] as Uint8Array[], closes: 0,
    send(b: Uint8Array) { this.sent.push(b); },
    close() { this.closes++; this.readyState = 'closed'; },
  });
  const peer = { datachannels: new Set([dc]), localAddress: 'server', remoteAddress: 'stranger', bytesSent: 0, bytesReceived: 0 };
  const socket = new NetSocket(peer as never, dc as never);
  return { dc, socket, message: (data: unknown) => dc.dispatchEvent(new MessageEvent('message', { data })) };
}

const frame = (ordinal: number, body: Uint8Array, length = body.byteLength) => {
  const b = new Uint8Array(8 + body.byteLength), v = new DataView(b.buffer);
  v.setUint32(0, ordinal); v.setUint32(4, length); b.set(body, 8);
  return b.buffer;
};
const text = (s: string) => new TextEncoder().encode(s);
const request = (o: unknown) => frame(0, text(typeof o === 'string' ? o : JSON.stringify(o)));

let unhandled: unknown[];
const note = (e: unknown) => { unhandled.push(e); };
beforeEach(() => { unhandled = []; process.on('unhandledRejection', note); });
afterEach(() => { process.off('unhandledRejection', note); vi.useRealTimers(); vi.restoreAllMocks(); });
const settle = () => new Promise(r => setTimeout(r, 60));

/** A listener as SmokeStore has it, handed one stranger's socket. */
function serve(socket: unknown, answer: () => Response | Promise<Response> = () => new Response('ok')) {
  let accept!: (s: unknown) => void;
  const listener = new HttpListener({ listen: (_o: unknown, cb: (s: unknown) => void) => { accept = cb; return { dispose() {} }; } } as never,
    { port: 5891 }, answer as never);
  accept(socket);
  return listener;
}

describe('the smoke library as patched', () => {
  it('a reader that goes away mid-response ends its own request only', async () => {
    const c = channel();
    let more!: () => void;
    const gone = new Promise<void>(r => { more = r; });
    let n = 0;
    serve(c.socket, () => new Response(new ReadableStream({
      async pull(ctl) { if (n++ > 0) await gone; ctl.enqueue(new Uint8Array(40_000)); },
    }, { highWaterMark: 0 })));
    c.message(request({ url: '/block/x', method: 'GET', headers: {} }));
    await vi.waitFor(() => expect(c.dc.sent.length).toBeGreaterThan(3));
    c.dc.bufferedAmount = 65_535;   // the reader stopped taking bytes…
    more();
    await settle();
    c.dc.readyState = 'closed';     // …and closed, so the write in flight is refused
    await settle();
    expect(unhandled).toEqual([]);
  });

  it.each([
    ['not JSON', 'nonsense'],
    ['no such method', { url: '/', method: 'TRACE', headers: {} }],
    ['a header no request may have', { url: '/', method: 'GET', headers: { 'bad name': 'x' } }],
    ['an address that is none', { url: ':99999999/', method: 'GET', headers: {} }],
    ['null', 'null'],
  ])('a malformed request (%s) is dropped and its channel closed', async (_n, sent) => {
    const c = channel();
    serve(c.socket);
    c.message(request(sent));
    await settle();
    expect(unhandled).toEqual([]);
    expect(c.dc.closes).toBeGreaterThan(0);
  });

  it('a write waiting on a channel that closed leaves no timer behind', async () => {
    const started = vi.spyOn(globalThis, 'setInterval'), cleared = vi.spyOn(globalThis, 'clearInterval');
    const c = channel();
    c.dc.bufferedAmount = 65_535;
    const refused = expect(c.socket.write(new Uint8Array(10))).rejects.toThrow('Socket closed');
    await settle();
    c.dc.readyState = 'closed';
    await refused;
    expect(started).toHaveBeenCalledTimes(1);
    expect(cleared.mock.calls.map(x => x[0])).toEqual([started.mock.results[0]!.value]);
  });

  it('closing a channel that is gone with bytes still queued does not retry for ever; an open one is drained first', async () => {
    vi.useFakeTimers();
    const gone = channel();
    gone.dc.bufferedAmount = 500; gone.dc.readyState = 'closed';
    await gone.socket.close();
    expect(vi.getTimerCount()).toBe(0);

    const open = channel();
    open.dc.bufferedAmount = 500;
    await open.socket.close();
    expect(open.dc.closes).toBe(0);
    open.dc.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(150);
    expect(open.dc.closes).toBe(1);
  });

  it('a text message is never read as a number of bytes to reserve', async () => {
    const c = channel();
    c.message('20000000');
    c.message(frame(0, text('hi')));
    expect((await c.socket.read())!.byteLength).toBe(10);
  });

  it('a frame said to be larger than any block is refused at once, one of a block\'s size is taken', async () => {
    const { FrameReader } = await import('@sinclair/smoke/stream/frames/reader.mjs');
    const big = channel();
    big.message(frame(0, new Uint8Array(1), 2 ** 31));
    await expect(new FrameReader(big.socket).read()).rejects.toThrow(/too large/);
    expect(big.dc.closes).toBe(1);

    const block = channel();
    block.message(frame(0, new Uint8Array(8 * 1024 * 1024)));
    expect((await new FrameReader(block.socket).read())!.byteLength).toBe(8 * 1024 * 1024);
  });
});
