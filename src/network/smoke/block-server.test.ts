import { describe, it, expect, vi, afterEach } from 'vitest';
import { createBlockHandler, MAX_PUSH_BYTES, type BlockPushHandler } from './block-server';
import { computeCID } from './cid';
import { BlockRefusedError, type LocalBlocks } from './local-blocks';

afterEach(() => vi.restoreAllMocks());

describe('block server — a pushed block', () => {
  it('is stored and handed on by CID alone: an owner in the query string is never passed on', async () => {
    // Anyone holding a CID's bytes can push them; an owner taken from the push
    // let them re-assign a holder's copy and delete it (ARCHITECTURE.md §13).
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const written = new Map<string, Uint8Array>();
    const onPush = { admit: vi.fn(async () => true), received: vi.fn() };
    const handler = createBlockHandler({
      fs: { write: async (p: string, d: Uint8Array) => { written.set(p, d); } } as never,
      opfs: { write: async () => {} } as never,
      onReadReceipt: () => undefined,
      onBlockPush: () => onPush,
    });
    const bytes = new TextEncoder().encode('alice\'s file');
    const cid = await computeCID(bytes);
    const res = await handler(new Request(`http://peer:5891/block/${cid}?uploaderPub=mallory`, { method: 'POST', body: bytes }));
    expect(res.status).toBe(200);
    expect(written.get(`/blocks/${cid}`)).toEqual(bytes);
    expect(onPush.admit.mock.calls).toEqual([[cid, bytes.byteLength]]);
    expect(onPush.received.mock.calls).toEqual([[cid, bytes.byteLength]]);
  });

  /** A handler over a recording FS; `admit` decides. */
  function server(push: BlockPushHandler | undefined) {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const written: string[] = [];
    const handler = createBlockHandler({
      fs: { write: async (p: string) => { written.push(p); } } as never,
      opfs: { write: async (c: string) => { written.push(`opfs:${c}`); } } as never,
      onReadReceipt: () => undefined,
      onBlockPush: () => push,
    });
    return { handler, written };
  }

  it('is refused, and nothing written, when this node takes no pushes or the handler does not admit it', async () => {
    const bytes = new TextEncoder().encode('junk');
    const cid = await computeCID(bytes);
    const post = () => new Request(`http://peer:5891/block/${cid}`, { method: 'POST', body: bytes });
    const none = server(undefined);
    expect((await none.handler(post())).status).toBe(403);
    const received = vi.fn();
    const refusing = server({ admit: () => false, received });
    expect((await refusing.handler(post())).status).toBe(403);
    expect([...none.written, ...refusing.written]).toEqual([]);
    expect(received).not.toHaveBeenCalled();
  });

  it('past the largest block an uploader pushes is refused before it is read whole, declared or not', async () => {
    const admit = vi.fn(() => true);
    const s = server({ admit, received: vi.fn() });
    const big = new Uint8Array(MAX_PUSH_BYTES + 1);
    const cid = await computeCID(big);
    const declared = await s.handler(new Request(`http://peer:5891/block/${cid}`,
      { method: 'POST', body: big, headers: { 'content-length': String(big.byteLength) } }));
    expect(declared.status).toBe(413);
    // Streamed with no length: cut off once past the cap.
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(big.subarray(0, MAX_PUSH_BYTES)); c.enqueue(big.subarray(MAX_PUSH_BYTES)); c.close(); } });
    const undeclared = await s.handler(new Request(`http://peer:5891/block/${cid}`,
      { method: 'POST', body: stream, duplex: 'half' } as RequestInit));
    expect(undeclared.status).toBe(413);
    expect(admit).not.toHaveBeenCalled();
    expect(s.written).toEqual([]);
  });

  it('whose bytes do not hash to the CID is refused and handed to no one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onPush = { admit: vi.fn(() => true), received: vi.fn() };
    const handler = createBlockHandler({
      fs: { write: async () => {} } as never,
      opfs: { write: async () => {} } as never,
      onReadReceipt: () => undefined,
      onBlockPush: () => onPush,
    });
    const cid = await computeCID(new TextEncoder().encode('one'));
    const res = await handler(new Request(`http://peer:5891/block/${cid}`, { method: 'POST', body: new TextEncoder().encode('two') }));
    expect(res.status).toBe(400);
    expect(onPush.admit).not.toHaveBeenCalled();
    expect(onPush.received).not.toHaveBeenCalled();
  });
});

describe('block server — over a server\'s own blocks', () => {
  /** A LocalBlocks that serves and takes pushes itself; the browser's stores must stay untouched. */
  function overServerBlocks(intake: LocalBlocks['intake']) {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const touched: string[] = [];
    const blocks = {
      serve: vi.fn(async (req: Request) => new Response(`served ${req.headers.get('range')}`, { status: 206 })),
      intake: vi.fn(intake),
    } as unknown as LocalBlocks;
    const onPush = { admit: vi.fn(async () => true), received: vi.fn() };
    const browser = new Proxy({}, { get: (_t, k) => { touched.push(String(k)); return async () => { throw new Error('browser store used'); }; } });
    const handler = createBlockHandler({
      fs: browser as never, opfs: browser as never, blocks, onReadReceipt: () => undefined, onBlockPush: () => onPush,
    });
    return { handler, blocks, onPush, touched };
  }

  it('a read goes to the server\'s blocks with its Range; a push is streamed to them with admit, then handed on', async () => {
    const t = overServerBlocks(async (_cid, body, max, admit) => {
      let n = 0;
      for await (const c of body as AsyncIterable<Uint8Array>) n += c.length;
      expect(max).toBe(MAX_PUSH_BYTES);
      return (await admit(n)) ? n : 0;
    });
    const res = await t.handler(new Request('http://peer:5891/block/bafkreiabc', { headers: { Range: 'bytes=0-15' } }));
    expect([res.status, await res.text()]).toEqual([206, 'served bytes=0-15']);
    const bytes = new TextEncoder().encode('pushed');
    const push = await t.handler(new Request('http://peer:5891/block/bafkreiabc', { method: 'POST', body: bytes }));
    expect(push.status).toBe(200);
    expect(t.onPush.admit.mock.calls).toEqual([['bafkreiabc', 6]]);
    expect(t.onPush.received.mock.calls).toEqual([['bafkreiabc', 6]]);
    expect(t.touched).toEqual([]);
  });

  it('a refusal answers its own status and hands nothing on; a declared size past the cap is refused unread', async () => {
    for (const status of [403, 413, 503, 507]) {
      const t = overServerBlocks(async () => { throw new BlockRefusedError(status, 'no'); });
      const res = await t.handler(new Request('http://peer:5891/block/bafkreiabc', { method: 'POST', body: new Uint8Array(3) }));
      expect(res.status).toBe(status);
      expect(t.onPush.received).not.toHaveBeenCalled();
    }
    const t = overServerBlocks(async () => 0);
    const res = await t.handler(new Request('http://peer:5891/block/bafkreiabc', {
      method: 'POST', body: new Uint8Array(3), headers: { 'content-length': String(MAX_PUSH_BYTES + 1) },
    }));
    expect(res.status).toBe(413);
    expect(t.blocks.intake).not.toHaveBeenCalled();
  });
});

describe('block server — the browser\'s stores', () => {
  it('"not found" only when it looked and it is not there: a failed read or a closed store is 503', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const get = async (fs: object, opfs: object) => (await createBlockHandler({
      fs: { exists: async () => false, readdir: async () => [], ...fs } as never, opfs: { available: true, read: async () => null, ...opfs } as never,
      onReadReceipt: () => undefined, onBlockPush: () => undefined,
    })(new Request('http://peer:5891/block/bafkreiabc'))).status;
    const fail = async () => { throw new Error('disk'); };
    expect(await get({}, {})).toBe(404);
    expect(await get({ exists: fail }, {})).toBe(503);
    expect(await get({ exists: async () => true, read: fail }, {})).toBe(503);
    expect(await get({}, { read: fail })).toBe(503);
    expect(await get({}, { available: false })).toBe(503);
  });
});

describe('block server — a read receipt', () => {
  it('is read no further than its size limit', async () => {
    const onReceipt = vi.fn(() => ({ ok: true }));
    const handler = createBlockHandler({
      fs: {} as never, opfs: {} as never, onReadReceipt: () => onReceipt, onBlockPush: () => undefined,
    });
    const post = (body: BodyInit) => handler(new Request('http://peer:5891/receipt', { method: 'POST', body, duplex: 'half' } as RequestInit));
    let pulled = 0;
    const endless = new ReadableStream({ pull(c) { if (++pulled > 1000) c.close(); else c.enqueue(new Uint8Array(1024)); } }, { highWaterMark: 0 });
    expect((await post(endless)).status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect(onReceipt).not.toHaveBeenCalled();
    expect(await (await post('{"a":"é"}')).json()).toEqual({ ok: true });
    expect(onReceipt.mock.calls).toEqual([[{ a: 'é' }]]);
  });
});
