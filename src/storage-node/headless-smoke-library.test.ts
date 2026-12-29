import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpListener } from '@sinclair/smoke/http/listener.mjs';
import { NetSocket } from '@sinclair/smoke/net/socket.mjs';
import { fetch as smokeFetch } from '@sinclair/smoke/http/fetch.mjs';

/**
 * What patches/@sinclair+smoke+0.8.9.patch changes in the installed library: nothing a peer sends or stops sending may
 * end the storage node program (it exits on an unhandled rejection), leave a timer running, or make it reserve memory.
 */

/** A data channel under the test's control, and smoke's socket on it. */
function channel(from = 'stranger') {
  const dc = Object.assign(new EventTarget(), {
    readyState: 'open', bufferedAmount: 0, binaryType: '', label: '5891', sent: [] as Uint8Array[], closes: 0,
    send(b: Uint8Array) { this.sent.push(b); },
    close() { this.closes++; this.readyState = 'closed'; },
  });
  const peer = { datachannels: new Set([dc]), localAddress: 'server', remoteAddress: from, bytesSent: 0, bytesReceived: 0 };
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

/** As in the patch. */
const MAX_OPEN_PER_PEER = 128;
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

  it('one peer has at most so many requests open; the next is closed, others are served, and each that ends makes room', async () => {
    let accept!: (s: unknown) => void, served = 0;
    const ends: Array<() => void> = [];
    new HttpListener({ listen: (_o: unknown, cb: (s: unknown) => void) => { accept = cb; return { dispose() {} }; } } as never, { port: 5891 },
      (() => { served++; return new Promise<Response>(r => { ends.push(() => r(new Response(null))); }); }) as never);
    const ask = (from: string) => {
      const c = channel(from);
      accept(c.socket);
      c.message(request({ url: '/block/x', method: 'GET', headers: {} }));
      return c;
    };
    const all = Array.from({ length: MAX_OPEN_PER_PEER }, () => ask('greedy'));
    const over = ask('greedy');
    await settle();
    expect([served, over.dc.closes > 0, all.some(c => c.dc.closes > 0)]).toEqual([MAX_OPEN_PER_PEER, true, false]);
    ask('other');
    await settle();
    expect(served).toBe(MAX_OPEN_PER_PEER + 1);
    all[0]!.dc.readyState = 'closed';
    ends[0]!();
    await vi.waitFor(() => { ask('greedy'); expect(served).toBeGreaterThan(MAX_OPEN_PER_PEER + 1); }, { timeout: 3_000 });
  });

  describe('a write', () => {
    /** As a browser's channel: what is sent is queued until the test drains it. */
    function queued(other?: { bufferedAmount: number }) {
      const c = channel();
      if (other) (c as unknown as { socket: unknown }).socket = new NetSocket(
        { datachannels: new Set([c.dc, other]), localAddress: 'a', remoteAddress: 'b', bytesSent: 0, bytesReceived: 0 } as never, c.dc as never);
      c.dc.send = function (b: Uint8Array) { this.sent.push(b); this.bufferedAmount += b.byteLength; };
      return c;
    }
    /** As a browser: the event fires when the queue falls to the channel's threshold. */
    const drain = (dc: { bufferedAmount: number; bufferedAmountLowThreshold?: number; dispatchEvent(e: Event): boolean }, to: number) => {
      const was = dc.bufferedAmount, low = dc.bufferedAmountLowThreshold ?? 0;
      dc.bufferedAmount = to;
      if (was > low && to <= low) dc.dispatchEvent(new Event('bufferedamountlow'));
    };
    const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

    it('with room in the queue goes on at once, with no timer', async () => {
      vi.useFakeTimers();
      const c = queued();
      await c.socket.write(new Uint8Array(1000));
      await c.socket.write(new Uint8Array(1000));
      expect([c.dc.sent.length, vi.getTimerCount()]).toEqual([2, 0]);
    });

    it('waits for a full queue to drain, woken by the channel, and the queue limit stays', async () => {
      vi.useFakeTimers();
      const c = queued();
      let done = false;
      const w = c.socket.write(new Uint8Array(100_000)).then(() => { done = true; });
      await flush();
      expect(c.dc.sent.length).toBe(1);   // 32 KB queued of 64 KB: no room for another message
      // Woken once a message fits, not only when the queue is empty.
      for (let n = 2; n <= 4; n++) { drain(c.dc, 30_000); await flush(); expect(c.dc.sent.length).toBe(n); }
      await w;
      expect([done, c.dc.sent.reduce((s, b) => s + b.byteLength, 0), vi.getTimerCount()]).toEqual([true, 100_000, 0]);
    });

    it('waits on the next tick while another channel of the peer holds the bytes', async () => {
      vi.useFakeTimers();
      const other = { bufferedAmount: 65_535 };
      const c = queued(other);
      const w = c.socket.write(new Uint8Array(100));
      await flush();
      expect(c.dc.sent.length).toBe(0);
      other.bufferedAmount = 0;   // no event on this channel
      await vi.advanceTimersByTimeAsync(20);
      await w;
      expect([c.dc.sent.length, vi.getTimerCount()]).toEqual([1, 0]);
    });

    it('waiting on a channel that closes is refused at once, and leaves no timer or listener behind', async () => {
      vi.useFakeTimers();
      const c = queued();
      const added = vi.spyOn(c.dc, 'addEventListener'), removed = vi.spyOn(c.dc, 'removeEventListener');
      c.dc.bufferedAmount = 65_535;
      const refused = expect(c.socket.write(new Uint8Array(10))).rejects.toThrow('Socket closed unexpectedly');
      await flush();
      c.dc.readyState = 'closed';
      c.dc.dispatchEvent(new Event('close'));
      await refused;
      expect(vi.getTimerCount()).toBe(0);
      expect(removed.mock.calls).toEqual(added.mock.calls);
    });

    it('whose last byte went out does not fail when the other side closes right after', async () => {
      vi.useFakeTimers();
      const c = queued();
      const w = c.socket.write(new Uint8Array(32_768));   // fills the queue with its last byte
      await flush();
      c.dc.readyState = 'closed';
      c.dc.dispatchEvent(new Event('close'));
      await expect(w).resolves.toBeUndefined();
      expect(c.dc.sent.length).toBe(1);
    });

    it('with bytes left when the channel closes fails: none are said to have gone that did not', async () => {
      vi.useFakeTimers();
      const c = queued();
      c.dc.readyState = 'closed';
      await expect(c.socket.write(new Uint8Array(10))).rejects.toThrow('Socket closed unexpectedly');
      const d = queued();
      const w = expect(d.socket.write(new Uint8Array(40_000))).rejects.toThrow('Socket closed unexpectedly');
      await flush();
      d.dc.readyState = 'closed';
      drain(d.dc, 0);   // a channel may report its queue emptied as it closes
      await w;
      expect(d.dc.sent.length).toBe(1);
    });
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

describe('the smoke library as patched, on node-datachannel', () => {
  it('8 MB written whole arrive whole, and the write ends well though the reader closes at the last byte', async () => {
    const { RTCPeerConnection } = await import('node-datachannel/polyfill');
    const { installRtcGlobals } = await import('./rtc-adapter.js');
    installRtcGlobals(RTCPeerConnection as never);
    const { Network, Hubs } = await import('@sinclair/smoke');
    const server = new Network({ hub: new Hubs.Private() }), reader = new Network({ hub: new Hubs.Private() });
    try {
      const block = new Uint8Array(8 * 1024 * 1024).map((_, i) => i * 7);
      const wrote = new Promise<unknown>(done => {
        server.Net.listen({ port: 7 }, socket => { socket.write(block).then(() => done('ok'), done); });
      });
      const socket = await reader.Net.connect({ hostname: await server.Hub.address(), port: 7 });
      let got = 0, same = true;
      for await (const part of socket) {
        for (let i = 0; i < part.length && same; i++) same = part[i] === block[got + i];
        got += part.length;
        if (got >= block.length) break;
      }
      await socket.close();
      expect([got, same, await wrote]).toEqual([block.length, true, 'ok']);
    } finally { server.dispose(); reader.dispose(); }
  }, 60_000);
});

describe('the end of an answer: the reader closes, because a server that closes drops what it sent last', () => {
  /** Every frame a channel sent: its body's length, and the body. */
  const frames = (sent: Uint8Array[]) => {
    const all = Buffer.concat(sent), out: Buffer[] = [];
    for (let at = 0; at < all.length;) { const n = all.readUInt32BE(at + 4); out.push(all.subarray(at + 8, at + 8 + n)); at += 8 + n; }
    return out;
  };
  const get = request({ url: '/block/x', method: 'GET', headers: {} });
  const gone = (dc: { readyState: string; dispatchEvent(e: Event): boolean }) => { dc.readyState = 'closed'; dc.dispatchEvent(new Event('close')); };

  it.each([['a body', () => new Response('ok')], ['no body', () => new Response(null, { status: 404 })]])('%s: an empty frame ends it, and the server keeps the channel open', async (_n, answer) => {
    const c = channel();
    serve(c.socket, answer);
    c.message(get);
    await settle();
    expect(frames(c.dc.sent).at(-1)!.length).toBe(0);
    expect(c.dc.closes).toBe(0);
    gone(c.dc);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('an empty piece in the middle of a body is not sent as its end', async () => {
    const c = channel();
    const parts = [text('one'), new Uint8Array(0), text('two')];
    serve(c.socket, () => new Response(new ReadableStream({ pull(ctl) { const p = parts.shift(); if (p) ctl.enqueue(p); else ctl.close(); } })));
    c.message(get);
    await settle();
    expect(frames(c.dc.sent).slice(-3).map(f => String(f))).toEqual(['one', 'two', '']);
  });

  it('a reader that never closes is closed after a second, also one that keeps sending', async () => {
    vi.useFakeTimers();
    const c = channel();
    serve(c.socket);
    c.message(get);
    await vi.advanceTimersByTimeAsync(900);
    c.message(frame(1, text('more')));
    expect(c.dc.closes).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect([c.dc.closes, vi.getTimerCount()]).toEqual([1, 0]);
  });

  /** One request over `channel()`, answered with `body` frames. */
  async function answered(...body: Uint8Array[]) {
    const c = channel();
    const res = smokeFetch({ connect: async () => c.socket } as never, 'http://peer:5891/block/x', {});
    await settle();
    const { RESPONSE } = await import('@sinclair/smoke/http/signal.mjs');
    [RESPONSE as Uint8Array, text(JSON.stringify({ status: 200, statusText: '', headers: {} })), ...body].forEach((b, i) => c.message(frame(i, b)));
    return { c, res: await res };
  }

  it('the reader takes the empty frame as the end and closes', async () => {
    const { c, res } = await answered(text('ab'), text('cd'), new Uint8Array(0));
    expect(await res.text()).toBe('abcd');
    await vi.waitFor(() => expect(c.dc.closes).toBeGreaterThan(0));
  });

  it('a body nobody reads closes the channel when it is cancelled', async () => {
    const { c, res } = await answered(text('ab'), text('cd'));
    expect(c.dc.closes).toBe(0);
    await res.body!.cancel();
    expect(c.dc.closes).toBeGreaterThan(0);
  });
});
