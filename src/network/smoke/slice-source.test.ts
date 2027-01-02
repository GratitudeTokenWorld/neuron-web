import { afterEach, describe, expect, it, vi } from 'vitest';
import { SmokeStore } from '../smoke-store';
import { createBlockHandler } from './block-server';
import { computeCID } from './cid';
import { decodeSliceList, SLICE_LIST_PARTS, slicesOfNumber } from './slice-list';
import { parseSliceRef, sliceQuery, SliceSource, type SliceSourceDeps } from './slice-source';

const part = (n: number, by = 7) => Uint8Array.from({ length: n }, (_, i) => (i * by + (i >> 8)) & 255);

/** A store over memory, and what it answers others by the real handler. */
function node(fetch: (url: string, init?: RequestInit) => Promise<Response> = async () => { throw new Error('nobody'); }) {
  const files = new Map<string, Uint8Array>();
  const fs = {
    exists: async (p: string) => files.has(p),
    read: async (p: string) => { const f = files.get(p); if (!f) throw new Error(`ENOENT ${p}`); return f; },
    write: async (p: string, d: Uint8Array) => { files.set(p, d); },
    delete: async (p: string) => { files.delete(p); },
    readdir: async (dir: string) => [...files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1)),
  };
  const blocks = {
    has: async (c: string) => files.has(`/blocks/${c}`), read: async (c: string) => files.get(`/blocks/${c}`) ?? null,
    write: async (c: string, d: Uint8Array) => { files.set(`/blocks/${c}`, d); }, delete: async (c: string) => { files.delete(`/blocks/${c}`); },
  };
  const store = new SmokeStore('ws://unused');
  Object.assign(store as unknown as Record<string, unknown>, { fs, blocks, started: true, writes: fs, network: { Http: { fetch }, WebRtc: { terminate: async () => {} } } });
  const serve = createBlockHandler({ fs: fs as never, opfs: { available: true, read: async () => undefined } as never, blocks: blocks as never, onBlockPush: () => undefined, slice: ref => store.slices.serve(ref) });
  return { store, files, serve };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('a slice is made when a holder fetches it', () => {
  it('a holder asks by name and place, gets the block, and the storer keeps the list alone', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const owner = node(), parts = [part(90_000), part(40_001, 11)], cids: string[] = [];
    for (const p of parts) cids.push(await owner.store.store(p));
    const root = await owner.store.store(part(200, 3)), lists = (await owner.store.slices.list(root, cids))!;
    expect(lists).toHaveLength(1);
    const list = lists[0]!.cid, asked: string[] = [];
    const holder = node(async (url, init) => { asked.push(url); return owner.serve(new Request(url, init)); });
    await holder.store.cache(list, 5_000, 'aa');
    const mine = slicesOfNumber(decodeSliceList((await holder.store.getBlock(list))!), 37);
    for (const [i, b] of mine.entries()) await holder.store.cache(b.cid, 5_000, 'aa', undefined, undefined, { list, part: i, number: 37 });
    for (const b of mine) expect((await holder.store.getBlock(b.cid))!.byteLength).toBe(b.size);
    expect(asked.at(-1)).toMatch(new RegExp(`/block/${mine[1]!.cid}\\?of=${list}\\.1\\.37$`));
    // One that says a wrong place gets something else, and keeps nothing.
    await expect(holder.store.cache(decodeSliceList((await holder.store.getBlock(list))!)[0]!.slices[5]!.cid, 5_000, 'aa', undefined, undefined, { list, part: 0, number: 6 })).rejects.toThrow('do not match');
    // Without the place, or of a file it does not have: not found.
    expect((await owner.serve(new Request(`http://aa/block/${mine[0]!.cid}`))).status).toBe(404);
    expect((await owner.serve(new Request(`http://aa/block/${mine[0]!.cid}${sliceQuery({ list, part: 2, number: 1 })}`))).status).toBe(404);
    expect((await owner.serve(new Request(`http://aa/block/x${sliceQuery({ list: root, part: 0, number: 1 })}`))).status).toBe(404);
    expect([...owner.files.keys()].filter(f => f.startsWith('/blocks/'))).toHaveLength(4);
    expect([...owner.files.keys()].filter(f => f.startsWith('/slice-rows/'))).toHaveLength(0);
    // It goes with the file.
    await owner.store.deleteBlock(root);
    expect([...owner.files.keys()].filter(f => !f.startsWith('/blocks/'))).toEqual([]);
    expect(await owner.store.hasLocalBlock(list)).toBe(false);
  });

  it('a place is read strictly', () => {
    const ref = { list: 'bafk1', part: 255, number: 69 };
    expect(parseSliceRef(new URL(`http://a/${sliceQuery(ref)}`).searchParams.get('of'))).toEqual(ref);
    for (const bad of [null, '', 'bafk1', 'bafk1.1', 'bafk1.1.70', 'bafk1.256.1', 'bafk1.-1.1', 'bafk1.1.1.1', '../x.1.1', 'bafk1.1e1.1']) expect(parseSliceRef(bad)).toBeUndefined();
  });
});

describe('the storer', () => {
  /** `cut.some` is held until `free` is called. */
  function source(parts = SLICE_LIST_PARTS) {
    const notes = new Map<string, Uint8Array>(), made: string[] = [], named: string[] = [], filed: string[][] = [], again: number[] = [];
    let waiting: Array<() => void> = [], here = true;
    const deps: SliceSourceDeps = {
      read: async cid => (here ? new TextEncoder().encode(cid) : null), store: async b => `list${b.byteLength}`, has: async () => here,
      again: async ({ part, number }) => { again.push(part); await tick(); return number < 60 ? new TextEncoder().encode(`p${part}`) : undefined; },
      notes: { read: async (d, n) => notes.get(`${d}/${n}`), write: async (d, n, b) => { notes.set(`${d}/${n}`, b); }, drop: async (d, n) => { notes.delete(`${d}/${n}`); } },
      file: async (_r, l) => { filed.push([...l]); },
    };
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    let cid = '';
    const s = new SliceSource(deps, {
      name: async p => { named.push(text(p)); cid ||= await computeCID(p); return { size: p.byteLength, slices: Array.from({ length: 70 }, () => ({ cid, pieces: 'ab'.repeat(32) })) }; },
      some: async (p, n) => { made.push(`${text(p)}:${n.join()}`); await new Promise<void>(r => waiting.push(r)); return n.map(x => Uint8Array.of(x)); },
    });
    notes.set('slices/L', new TextEncoder().encode(JSON.stringify(Array.from({ length: parts }, (_, i) => `p${i}`))));
    return { s, notes, made, named, filed, again, free: () => { const w = waiting; waiting = []; for (const f of w) f(); }, gone: () => { here = false; } };
  }
  const tick = () => new Promise(r => setTimeout(r));

  it('makes four for the price of one, once for all who ask, and tells the ninth group to come again', async () => {
    const x = source(), four = [8, 9, 10, 11].map(number => x.s.serve({ list: 'L', part: 0, number }));
    await tick();
    expect(x.made).toEqual(['p0:8,9,10,11']);
    const more = Array.from({ length: 7 }, (_, i) => x.s.serve({ list: 'L', part: i + 1, number: 69 }));
    await tick();
    await expect(x.s.serve({ list: 'L', part: 9, number: 0 })).rejects.toThrow('Busy');
    const joined = x.s.serve({ list: 'L', part: 3, number: 68 });
    await tick();
    x.free();
    expect((await joined)![0]).toBe(68);
    expect((await Promise.all(four)).map(s => s![0])).toEqual([8, 9, 10, 11]);
    expect((await Promise.all(more)).map(s => s![0])).toEqual(Array(7).fill(69));
    expect(x.made.filter(m => m.endsWith(':68,69'))).toHaveLength(7);
    // The last four groups stay for the next one.
    await x.s.serve({ list: 'L', part: 7, number: 68 });
    expect(x.made).toHaveLength(8);
  });

  it('goes on after a restart where it was, and a long file has several lists', async () => {
    const x = source(), parts = Array.from({ length: SLICE_LIST_PARTS + 2 }, (_, i) => `q${i}`);
    const first = await x.s.list('root', parts.slice(0, 3));
    expect([first!.length, x.named.length]).toEqual([1, 3]);
    await x.s.list('root', [...parts.slice(0, 3)]);
    expect(x.named).toHaveLength(6);          // a list that is done leaves no rows behind
    const all = await x.s.list('root', parts);
    expect(all).toHaveLength(2);
    expect(x.filed.at(-1)).toHaveLength(2);
    expect([...x.notes.keys()].filter(k => k.startsWith('slice-rows/'))).toEqual([]);
  });

  it('a part it has let go comes back once for all who wait for a slice of it; for a slice nobody was given it does not', async () => {
    const x = source();
    x.gone();
    const some = [0, 4, 9].map(number => x.s.serve({ list: 'L', part: 2, number }));
    await tick(); await tick(); await tick();
    x.free();
    expect((await Promise.all(some)).map(s => s![0])).toEqual([0, 4, 9]);
    expect(x.again).toEqual([2]);
    expect(await x.s.serve({ list: 'L', part: 3, number: 61 })).toBeUndefined();
  });

  it('a part it could not keep serves the next groups too, and two such parts at most are held', async () => {
    const x = source(), take = async (part: number, number: number) => { const s = x.s.serve({ list: 'L', part, number }); await tick(); await tick(); await tick(); x.free(); return (await s)![0]; };
    x.gone();
    for (const number of [0, 4, 9, 13, 20]) expect(await take(2, number)).toBe(number);
    expect(x.again).toEqual([2]);
    await take(3, 0); await take(4, 0); await take(2, 30);
    expect(x.again).toEqual([2, 3, 4, 2]);
  });

  it('a file deleted meanwhile leaves nothing behind', async () => {
    const x = source();
    x.gone();
    expect(await x.s.list('root', ['a', 'b'])).toBeUndefined();
    expect([...x.notes.keys()]).toEqual(['slices/L']);
    expect(x.filed).toEqual([]);
  });
});
