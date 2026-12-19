import { describe, it, expect, vi, afterEach } from 'vitest';
import { createBlockHandler, MAX_PUSH_BYTES, MAX_STORAGE_MSG_BYTES, type BlockPushHandler } from './block-server';
import { computeCID } from './cid';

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

describe('block server — a storage message, delivered to the party it names (D8)', () => {
  function server(handle?: (kind: string, msg: unknown) => void) {
    return createBlockHandler({
      fs: {} as never, opfs: {} as never,
      onReadReceipt: () => undefined, onBlockPush: () => undefined,
      onStorageMessage: () => handle,
    });
  }
  const post = (body: string) => new Request('http://peer:5891/storage-msg', { method: 'POST', body });

  it('hands {kind, msg} to the storage layer and answers 202 at once', async () => {
    const got: Array<[string, unknown]> = [];
    const res = await server((k, m) => got.push([k, m]))(post(JSON.stringify({ kind: 'cache', msg: { cid: 'c' } })));
    expect(res.status).toBe(202);
    expect(got).toEqual([['cache', { cid: 'c' }]]);
  });

  it('refuses what it cannot parse, a body past the cap, and everything when no handler is set', async () => {
    const got: unknown[] = [];
    const h = server((k, m) => got.push([k, m]));
    expect((await h(post('{nope'))).status).toBe(400);
    expect((await h(post(JSON.stringify({ kind: 7, msg: {} })))).status).toBe(400);
    expect((await h(post(JSON.stringify({ kind: 'cache', msg: 'str' })))).status).toBe(400);
    expect((await h(post(JSON.stringify({ kind: 'cache', msg: { pad: 'x'.repeat(MAX_STORAGE_MSG_BYTES) } })))).status).toBe(413);
    expect(got).toEqual([]);
    expect((await server(undefined)(post(JSON.stringify({ kind: 'cache', msg: {} })))).status).toBe(403);
  });
});
