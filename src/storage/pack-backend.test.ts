import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { PackBackend, type PackOptions } from './pack-backend.js';
import { ContentStore } from '../engine/content/content-store.js';
import { cidOf } from '../engine/content/cid.js';

// Hundreds of durable writes: about 5 ms each on a Linux disk.
vi.setConfig({ testTimeout: 60_000 });

vi.setConfig({ testTimeout: 60_000 });     // hundreds of real files and flushes: slow on a busy disk, never stuck

/** The private parts a crash or a full disk has to be staged through. */
interface Inside {
  packs: Map<number, { id: number; size: number; dead: number; fd: FileHandle | null; users: number; retryAt: number }>;
  active: { id: number; size: number; fd: FileHandle | null };
  graves: Map<string, unknown>;
  pumping: unknown; compacting: unknown;
  write(...a: unknown[]): Promise<number>;
  syncDir(): Promise<void>;
  sweep(): void;
}
const inside = (b: PackBackend) => b as unknown as Inside;

const HEAD = 24, REC = 24 + 64;     // a record's header and its 64-character key
const FIRST = '00000001.pack';
let root: string;
let opened: PackBackend[];

beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), 'neuron-pack-')); opened = []; });
afterEach(async () => {
  await Promise.all(opened.map(b => b.close()));
  await fs.rm(root, { recursive: true, force: true });
});

async function open(dir = root, o: PackOptions = {}): Promise<PackBackend> {
  const b = await PackBackend.open(dir, { durable: false, packBytes: 4000, ...o });
  opened.push(b);
  return b;
}
async function reopen(b: PackBackend, o: PackOptions = {}): Promise<PackBackend> { await b.close(); return open(root, o); }

/** Deterministic bytes, so a failure repeats. */
function rng(seed: number): () => number {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}
function block(n: number, size = 300): Uint8Array { const r = rng(n * 7919 + size); return Uint8Array.from({ length: size }, () => r() * 256); }
async function fill(b: PackBackend, from: number, count: number, size = 300): Promise<Uint8Array[]> {
  const out = Array.from({ length: count }, (_, i) => block(from + i, size));
  for (const x of out) await b.put(cidOf(x), x);
  return out;
}
async function settled(b: PackBackend): Promise<void> {
  const until = Date.now() + 10_000;
  while (inside(b).compacting || inside(b).pumping) {
    if (Date.now() > until) throw new Error('compaction does not come to an end');
    await new Promise(r => setTimeout(r, 1));
  }
}
/** The store holds exactly these blocks, every byte of them. */
async function holds(b: PackBackend, blocks: Uint8Array[]): Promise<void> {
  expect((await b.list()).sort()).toEqual(blocks.map(x => cidOf(x)).sort());
  for (const x of blocks) expect(Buffer.compare((await b.get(cidOf(x))) ?? new Uint8Array(0), x)).toBe(0);
  expect(await b.bytesUsed()).toBe(blocks.reduce((n, x) => n + x.length, 0));
}
async function patch(file: string, at: number, bytes: Uint8Array): Promise<void> {
  const h = await fs.open(join(root, file), 'r+');
  try { await h.write(bytes, 0, bytes.length, at); } finally { await h.close(); }
}

describe('PackBackend: the BlockBackend contract', () => {
  it('round-trips blocks, dedups by CID, reports usage and refuses a bad cid', async () => {
    const b = await open(), x = block(1), cid = cidOf(x);
    expect([await b.has(cid), await b.get(cid), await b.sizeOf(cid)]).toEqual([false, undefined, undefined]);
    expect(await b.put(cid, x)).toBe(x.length);
    expect(await b.get(cid)).toEqual(x);
    expect(await b.put(cid, x)).toBe(0);
    expect(await b.bytesUsed()).toBe(x.length);
    expect(await b.list()).toEqual([cid]);
    expect(await b.sizeOf(cid)).toBe(x.length);
    expect(await b.delete(cid)).toBe(x.length);
    expect([await b.has(cid), await b.get(cid), await b.bytesUsed()]).toEqual([false, undefined, 0]);
    expect(await b.delete(cid)).toBe(0);
    await expect(b.put('../../etc/passwd', x)).rejects.toThrow(/invalid cid/);
    await expect(b.delete('..')).rejects.toThrow(/invalid cid/);
    expect(await b.get('../lock')).toBeUndefined();
  });

  it('reads ranges, clipped to the block, and keeps an empty block', async () => {
    const b = await open(), x = block(2), cid = cidOf(x), none = new Uint8Array(0);
    await b.put(cid, x);
    expect(await b.getRange(cid, 10, 20)).toEqual(x.slice(10, 20));
    expect(await b.getRange(cid, 290, 999)).toEqual(x.slice(290));
    expect(await b.getRange(cid, -5, 3)).toEqual(x.slice(0, 3));
    expect((await b.getRange(cid, 500, 600))?.length).toBe(0);
    expect(await b.getRange(cidOf(none), 0, 1)).toBeUndefined();
    await b.put(cidOf(none), none);
    expect((await b.get(cidOf(none)))?.length).toBe(0);
    expect(await b.has(cidOf(none))).toBe(true);
  });

  it('backs a ContentStore, across a restart', async () => {
    const data = new TextEncoder().encode('persisted'.repeat(700));
    let b = await open();
    const store = new ContentStore(1 << 20, 1024, b);
    const res = await store.storeContent(data);
    b = await reopen(b);
    const again = new ContentStore(1 << 20, 1024, b);
    await again.open();
    expect(again.used()).toBe(store.used());
    expect(cidOf((await again.getContent(res.manifest!))!)).toBe(cidOf(data));
  });

  it('opens again with every block, put or deleted, over many packs', async () => {
    let b = await open();
    const x = await fill(b, 0, 60);
    for (const i of [0, 13, 59]) await b.delete(cidOf(x[i]!));
    const want = x.filter((_, i) => ![0, 13, 59].includes(i));
    b = await reopen(b);
    expect(inside(b).packs.size).toBeGreaterThan(3);
    await holds(b, want);
    await holds(await reopen(b), want);
  });
});

describe('PackBackend: many callers at once', () => {
  it('a put after an unfinished delete is stored, and a delete after an unfinished put deletes', async () => {
    const b = await open(), x = block(1), cid = cidOf(x);
    await b.put(cid, x);
    expect(await Promise.all([b.delete(cid), b.put(cid, x)])).toEqual([300, 300]);
    expect(await b.has(cid)).toBe(true);
    expect(await Promise.all([b.delete(cid), b.put(cid, x), b.delete(cid)])).toEqual([300, 300, 300]);
    const put = b.put(cid, x);
    while (!inside(b).pumping) await Promise.resolve();
    await new Promise(r => setImmediate(r));              // its batch has left the queue
    const del = b.delete(cid);
    expect(await Promise.all([put, del, b.has(cid)])).toEqual([300, 300, false]);
  });

  it('twenty puts of one block store it once', async () => {
    const b = await open(), x = block(1), cid = cidOf(x);
    const added = await Promise.all(Array.from({ length: 20 }, () => b.put(cid, x)));
    expect(added.filter(n => n === 300)).toHaveLength(1);
    expect(added.filter(n => n === 0)).toHaveLength(19);
    await holds(b, [x]);
  });

  it('no write is left waiting, whatever moment it arrives', async () => {
    const b = await open();
    for (let i = 0; i < 300; i++) {
      const cid = cidOf(block(i, 20)), first = b.put(cid, block(i, 20));
      let later: Promise<number> | undefined;
      const watch = (async () => {
        while (!await b.has(cid)) await new Promise(r => setImmediate(r));
        for (let k = 0; k < i % 8; k++) await Promise.resolve();
        later = b.delete(cid);
      })();
      await first; await watch; await later;
    }
  });

  // Every operation's answer is checked against a Map given the same calls in the same order.
  it.each([1, 2])('random puts, deletes, reads and restarts under compaction, seed %i', async seed => {
    const r = rng(seed), o = { deadShare: 0.25, maxOpen: 2, packBytes: 2500 };
    let b = await open(root, o);
    const model = new Map<string, Uint8Array>(), blocks = Array.from({ length: 40 }, (_, i) => block(i, 20 + ((i * 37) % 500)));
    for (let round = 0; round < 30; round++) {
      const calls: Promise<unknown>[] = [];
      for (let i = 0; i < 25; i++) {
        const x = blocks[Math.floor(r() * blocks.length)]!, cid = cidOf(x), roll = r();
        if (roll < 0.4) { const want = model.has(cid) ? 0 : x.length; model.set(cid, x); calls.push(b.put(cid, x).then(n => expect(n).toBe(want))); }
        else if (roll < 0.75) { const want = model.has(cid) ? x.length : 0; model.delete(cid); calls.push(b.delete(cid).then(n => expect(n).toBe(want))); }
        else calls.push(b.get(cid).then(got => { if (got) expect(Buffer.compare(got, x)).toBe(0); }));
        if (r() < 0.2) await new Promise(f => setImmediate(f));
      }
      await Promise.all(calls);
      if (r() < 0.2) b = await reopen(b, o);
      await holds(b, [...model.values()]);
    }
    await settled(b);
    await holds(await reopen(b, o), [...model.values()]);
  });
});

describe('PackBackend: damage', () => {
  it('a last record cut anywhere, or whose end reads as zeros, costs that block only', async () => {
    const b = await open(), x = await fill(b, 0, 2, 40), last = block(9, 40);
    const before = inside(b).active.size;
    await b.put(cidOf(last), last);
    await b.close();
    const whole = await fs.readFile(join(root, FIRST));
    for (let cut = before; cut < whole.length; cut += cut - before < 28 ? 1 : 7) {     // each header byte, then steps through key and data
      const zeros = Buffer.from(whole);
      zeros.fill(0, cut);
      for (const torn of [whole.subarray(0, cut), zeros]) {
        await fs.writeFile(join(root, FIRST), torn);
        let c = await open();
        const lost = Buffer.compare(torn, whole) !== 0;    // the last byte may be a zero already
        await holds(c, lost ? x : [...x, last]);
        expect(await c.put(cidOf(last), last)).toBe(lost ? 40 : 0);
        c = await reopen(c);
        await holds(c, [...x, last]);
        await c.close();
      }
    }
  });

  it('a pack cut anywhere in its own head is as good as none; any other file by that name stops the opening', async () => {
    for (let n = 0; n <= HEAD; n++) {
      await fs.writeFile(join(root, FIRST), new Uint8Array(n));
      const b = await open();
      await holds(b, []);
      await b.close();
    }
    await fs.writeFile(join(root, FIRST), new Uint8Array(100));
    await expect(open()).rejects.toThrow(/not a pack file/);
    expect((await fs.readFile(join(root, FIRST))).length).toBe(100);
    await fs.rm(join(root, FIRST));
    await open();                                          // and the failed opening left no lock
  });

  it('a damaged header in the middle costs one block; damaged data is a miss, forgotten, and can be stored again', async () => {
    let b = await open(root, { packBytes: 100_000 });
    const x = await fill(b, 0, 6);
    await b.close();
    await patch(FIRST, HEAD + 2 * (REC + 300) + 9, new Uint8Array([255, 255]));     // the third record's length
    await patch(FIRST, HEAD + 4 * (REC + 300) + REC + 50, new Uint8Array(40));      // the fifth one's data
    b = await open(root, { packBytes: 100_000 });
    expect(await b.get(cidOf(x[4]!))).toBeUndefined();
    expect(await b.has(cidOf(x[4]!))).toBe(false);
    await holds(b, [x[0]!, x[1]!, x[3]!, x[5]!]);
    expect(await b.put(cidOf(x[4]!), x[4]!)).toBe(300);
    b = await reopen(b, { packBytes: 100_000 });
    await holds(b, [x[0]!, x[1]!, x[3]!, x[4]!, x[5]!]);
    await patch(FIRST, HEAD + REC + 5, new Uint8Array(40));                         // damage while it is open
    expect(await b.get(cidOf(x[0]!))).toBeUndefined();
    await holds(await reopen(b, { packBytes: 100_000 }), [x[1]!, x[3]!, x[4]!, x[5]!]);
  });

  it('a header damaged while open does not stop compaction from saving the block behind it', async () => {
    const b = await open(root, { deadShare: 0.9 });
    const x = await fill(b, 0, 14);
    await patch(FIRST, HEAD + 3 * (REC + 300), new Uint8Array(24));
    (b as unknown as { o: { deadShare: number } }).o.deadShare = 0.01;
    await b.delete(cidOf(x[0]!));
    await settled(b);
    expect(await fs.readdir(root)).not.toContain(FIRST);
    await holds(b, x.slice(1));
    await holds(await reopen(b), x.slice(1));
  });

  it('a deleted block stays deleted when the header of its tombstone is damaged before compaction', async () => {
    const b = await open(root, { deadShare: 0.9 }), x = await fill(b, 0, 11), big = block(77, 2500);      // the first pack is full
    await b.put(cidOf(big), big);
    const at = inside(b).active.size;
    await b.delete(cidOf(x[0]!));
    x.push(...await fill(b, 20, 3));
    expect(inside(b).active.id).toBe(2);
    x.push(...await fill(b, 40, 1));
    await patch('00000002.pack', at, new Uint8Array(24));
    (b as unknown as { o: PackOptions }).o.deadShare = 0.3;
    await b.delete(cidOf(big));
    await settled(b);
    expect((await fs.readdir(root)).filter(n => n < '00000003')).toEqual([FIRST]);
    const c = await reopen(b);
    expect(await c.has(cidOf(x[0]!))).toBe(false);
    for (const y of x.slice(1)) expect(await c.get(cidOf(y))).toEqual(y);
  });

  it("record headers inside a stranger's block are never taken for records", async () => {
    const forged = 'f'.repeat(64), key = Buffer.from(forged, 'latin1');
    const fake = (salt: number) => {
      const h = Buffer.alloc(24);
      h.writeUInt32LE(0x4b434f42, 0); h.writeUInt8(1, 4); h.writeUInt8(64, 5); h.writeUInt32LE(5, 8); h.writeUInt32LE(crc32('hello'), 12);
      h.writeUInt32LE(crc32(key, crc32(h.subarray(0, 20), salt)), 20);
      return Buffer.concat([h, key, Buffer.from('hello')]);
    };
    const evil = new Uint8Array(Buffer.concat([fake(0), fake(crc32('NPACK001')), Buffer.alloc(500, 'BOCK'), fake(1)]));
    let b = await open(root, { packBytes: 100_000 });
    const x = await fill(b, 0, 1);
    await b.put(cidOf(evil), evil);
    x.push(...await fill(b, 1, 2));
    await b.close();
    const file = await fs.readFile(join(root, FIRST));
    // The control: the same bytes made with this pack's own salt ARE found, so the search does look there.
    const at = HEAD + REC + 300, own = Buffer.from(file);
    fake(file.readUInt32LE(HEAD - 4)).copy(own, at + REC);
    for (const [bytes, found] of [[file, false], [own, true]] as const) {
      await fs.writeFile(join(root, FIRST), bytes);
      await patch(FIRST, at, new Uint8Array(8));
      b = await open(root, { packBytes: 100_000 });
      expect(await b.has(forged)).toBe(found);
      for (const y of x) expect(await b.get(cidOf(y))).toEqual(y);
      if (!found) await holds(b, x);
      await b.close();
    }
  });
});

describe('PackBackend: compaction', () => {
  it('gives the space back while blocks are read and written, and loses none', async () => {
    const b = await open(root, { maxOpen: 1, deadShare: 0.2 });
    const x = await fill(b, 0, 80), keep = x.filter((_, i) => i % 3 === 0), drop = x.filter((_, i) => i % 3 !== 0);
    let done = false, reads = 0;
    const readers = [0, 1, 2, 3].map(async k => {
      for (let i = k; !done; i++, reads++) expect(await b.get(cidOf(keep[i % keep.length]!))).toEqual(keep[i % keep.length]!);
    });
    await Promise.all(drop.map(y => b.delete(cidOf(y))));
    const more = await fill(b, 500, 20);
    await settled(b);
    done = true;
    await Promise.all(readers);
    expect(reads).toBeGreaterThan(50);
    await holds(b, [...keep, ...more]);
    const live = 47 * (REC + 300);
    expect(b.diskBytes()).toBeLessThan(live / 0.8 + 2 * 4000);
    let onDisk = 0;
    for (const n of await fs.readdir(root)) if (n.endsWith('.pack')) onDisk += (await fs.stat(join(root, n))).size;
    expect(onDisk).toBe(b.diskBytes());
    await holds(await reopen(b), [...keep, ...more]);
  });

  it('makes progress although writers never pause', async () => {
    const b = await open(root, { deadShare: 0.2 });
    const x = await fill(b, 0, 30);
    await Promise.all(x.slice(0, 20).map(y => b.delete(cidOf(y))));
    let i = 1000;
    const gone = async () => !(await fs.readdir(root)).includes(FIRST);
    const until = Date.now() + 5000;
    const writers = [0, 1, 2, 3].map(async () => { while (!await gone() && Date.now() < until) { const y = block(i++, 30); await b.put(cidOf(y), y); } });
    await Promise.all(writers);
    expect(await gone()).toBe(true);
  });

  it('a pack of tombstones that are all still needed is left alone, and goes once they are not', async () => {
    const o = { packBytes: 3000, deadShare: 0.6 };
    let b = await open(root, o);
    const small: Uint8Array[] = [], big: Uint8Array[] = [];
    for (let p = 0; p < 6; p++) { small.push(...await fill(b, 100 * p, 10, 30)); big.push(...await fill(b, 9000 + p, 1, 2000)); }
    for (const y of small) await b.delete(cidOf(y));
    big.push(...await fill(b, 9100, 2, 2000));
    await settled(b);
    b = await reopen(b, o);
    await settled(b);
    await holds(b, big);
    expect(inside(b).graves.size).toBe(60);
    for (const y of big.slice(0, 6)) await b.delete(cidOf(y));
    await fill(b, 9200, 3, 2000);                          // seal the pack the last tombstones went to
    await settled(b);
    expect(b.diskBytes()).toBeLessThan(5 * 2000 / 0.4 + 2 * 5000);
    expect(inside(b).graves.size).toBeLessThan(10);
    for (const y of small) expect(await b.has(cidOf(y))).toBe(false);
  });

  it('a crash at any step, with or without what was not yet flushed, loses no block and brings none back', async () => {
    const o = { durable: true, deadShare: 0.95, packBytes: 2500 };
    const b = await open(root, o), i = inside(b);
    const x = await fill(b, 0, 26, 200), gone = x.filter((_, n) => n % 2 === 0), kept = x.filter((_, n) => n % 2 === 1);
    for (const y of gone) await b.delete(cidOf(y));
    kept.push(...await fill(b, 100, 6, 200));

    const flushed = new Map<string, number>(), dirs: string[] = [];
    let staged = false;
    const name = (id: number) => `${String(id).padStart(8, '0')}.pack`;
    for (const p of i.packs.values()) flushed.set(name(p.id), p.size);
    const proto = Object.getPrototypeOf(i.active.fd) as FileHandle, datasync = proto.datasync;
    proto.datasync = async function (this: FileHandle) {
      const size = (await this.stat()).size;
      if (staged) await crash();                           // written, not flushed
      await datasync.call(this);
      for (const p of i.packs.values()) if (p.fd === this) flushed.set(name(p.id), size);
    };
    const crash = async () => {
      for (const kind of ['all', 'cut', 'zeros']) {
        const dir = await fs.mkdtemp(join(tmpdir(), 'neuron-pack-crash-'));
        dirs.push(dir);
        for (const n of (await fs.readdir(root)).filter(f => f.endsWith('.pack'))) {
          let bytes = await fs.readFile(join(root, n));
          const safe = flushed.get(n) ?? HEAD;
          if (kind === 'cut') bytes = bytes.subarray(0, safe);
          if (kind === 'zeros') for (let at = safe; at + REC < bytes.length; at += REC + 200) bytes.fill(0, at + REC, at + REC + 200);   // headers reached the disk, data did not
          await fs.writeFile(join(dir, n), bytes);
        }
      }
    };
    const { write, syncDir } = i;
    i.write = async (...a) => { const n = await write.apply(b, a); await crash(); return n; };
    i.syncDir = async () => { await syncDir.call(b); await crash(); };
    try {
      (b as unknown as { o: PackOptions }).o.deadShare = 0.3;
      staged = true;
      i.sweep();
      await settled(b);
    } finally { proto.datasync = datasync; }
    expect(dirs.length).toBeGreaterThan(40);
    await holds(b, kept);
    try {
      for (const dir of dirs) {
        const c = await open(dir, o);
        await holds(c, kept);
        await settled(c);                                  // the interrupted compaction runs to its end
        await holds(c, kept);
        await c.close();
        const d = await open(dir, o);
        await holds(d, kept);
        await d.close();
      }
    } finally { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('a block moved by a compaction that then failed stays deleted once deleted', async () => {
    const b = await open(root, { deadShare: 0.2 }), i = inside(b), write = i.write;
    const x = await fill(b, 0, 14);
    let moves = 0;
    const first = x.slice(4, 7).map(y => cidOf(y));
    i.write = (...a) => (a[3] && ++moves && !first.includes(a[1] as string) ? Promise.reject(new Error('disk full')) : write.apply(b, a));
    for (const y of x.slice(0, 4)) await b.delete(cidOf(y));
    await settled(b);
    expect(moves).toBeGreaterThan(3);
    i.write = write;
    for (const y of x.slice(4, 7)) await b.delete(cidOf(y));                        // these were moved; pack 1 still has them
    for (let round = 0; round < 6; round++) { const y = await fill(b, 1000 + round * 20, 14); for (const z of y) await b.delete(cidOf(z)); }
    await settled(b);
    expect(await fs.readdir(root)).toContain(FIRST);
    await holds(await reopen(b, { deadShare: 0.2 }), x.slice(7));
  });
});

describe('PackBackend: a failed write', () => {
  const fail = (fd: FileHandle, call: 'writev' | 'datasync' | 'truncate', times = 1) => {
    const real = fd[call].bind(fd) as (...a: unknown[]) => Promise<unknown>;
    Object.assign(fd, { [call]: async (...a: unknown[]) => {
      if (times-- <= 0) return real(...a);
      if (call === 'writev') await fd.write((a[0] as Uint8Array[])[0]!, 0, 24, a[1] as number);     // half of it arrives
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    } });
  };

  it.each(['writev', 'datasync'] as const)('%s: every caller of the batch hears of it, and the store goes on', async call => {
    let b = await open(root, { durable: true });
    const x = await fill(b, 0, 2), y = block(50), z = block(51);
    fail(inside(b).active.fd!, call);
    const got = await Promise.allSettled([b.put(cidOf(y), y), b.delete(cidOf(x[0]!)), b.put(cidOf(z), z)]);
    expect(got.map(g => g.status)).toEqual(['rejected', 'rejected', 'rejected']);
    await holds(b, x);
    expect(await b.put(cidOf(y), y)).toBe(300);
    await holds(b, [...x, y]);
    b = await reopen(b);
    await holds(b, [...x, y]);
  });

  it('when the half-written bytes cannot be cut off, the pack is never appended to again', async () => {
    const b = await open(), x = await fill(b, 0, 2), y = block(50);
    fail(inside(b).active.fd!, 'writev');
    fail(inside(b).active.fd!, 'truncate');
    await expect(b.put(cidOf(y), y)).rejects.toThrow('no space left');
    expect(await b.put(cidOf(y), y)).toBe(300);
    expect(inside(b).active.id).toBe(2);
    expect(Number.isFinite(b.diskBytes())).toBe(true);
    await holds(await reopen(b), [...x, y]);
  });

  it('a delete that failed does not happen at the next opening, even when its bytes could not be cut off', async () => {
    const b = await open(), x = await fill(b, 0, 3), y = block(50);
    fail(inside(b).active.fd!, 'datasync');
    fail(inside(b).active.fd!, 'truncate');
    (b as unknown as { o: PackOptions }).o.durable = true;
    await expect(b.delete(cidOf(x[1]!))).rejects.toThrow('no space left');
    expect(await b.put(cidOf(x[1]!), x[1]!)).toBe(0);      // "already held": so it has to be there after a restart
    await b.put(cidOf(y), y);
    await settled(b);
    await holds(await reopen(b), [...x, y]);
  });

  // Linux reports a failed flush once and may then drop the pages: a later flush of the same file succeeds without them.
  it('compaction does not trust a flush that came after a failed one', async () => {
    const b = await open(root, { durable: true, deadShare: 0.95 }), i = inside(b);
    const x = await fill(b, 0, 60), gone = x.filter((_, n) => n % 3 === 0), kept = x.filter((_, n) => n % 3 !== 0);
    for (const y of gone) await b.delete(cidOf(y));
    const proto = Object.getPrototypeOf(i.active.fd) as FileHandle, datasync = proto.datasync, safe = new Map<number, number>();
    for (const p of i.packs.values()) safe.set(p.id, p.size);
    let calls = 0, failed = 0;
    proto.datasync = async function (this: FileHandle) {
      const { size } = await this.stat(), id = [...i.packs.values()].find(p => p.fd === this)?.id ?? -1, from = safe.get(id) ?? HEAD;
      if (id > 0 && ++calls % 4 === 0) {
        failed++;
        if (size > from) await this.write(new Uint8Array(size - from), 0, size - from, from);
        safe.set(id, size);
        throw Object.assign(new Error('lost'), { code: 'EIO' });
      }
      await datasync.call(this);
      safe.set(id, size);
    };
    try {
      (b as unknown as { o: PackOptions }).o.deadShare = 0.3;
      for (let round = 0; round < 40; round++) {
        for (const p of i.packs.values()) p.retryAt = 0;
        i.sweep();
        const y = block(700 + round);
        if (await b.put(cidOf(y), y).catch(() => 0)) kept.push(y);
      }
      await settled(b);
    } finally { proto.datasync = datasync; }
    expect(failed).toBeGreaterThan(5);
    expect(await fs.readdir(root)).not.toContain(FIRST);
    await holds(b, kept);
    await holds(await reopen(b), kept);
  });

  it('a new pack that cannot be created fails the write, not the store', async () => {
    const b = await open(), i = inside(b), { syncDir } = i, y = block(1);
    i.syncDir = () => Promise.reject(new Error('disk full'));
    await expect(b.put(cidOf(y), y)).rejects.toThrow('disk full');
    i.syncDir = syncDir;
    expect(await b.put(cidOf(y), y)).toBe(300);
    await holds(await reopen(b), [y]);
  });
});

describe('PackBackend: files and lock', () => {
  it('keeps to maxOpen with more packs than that, reading them all at once', async () => {
    let b = await open(root, { maxOpen: 2 });
    const x = await fill(b, 0, 80);
    b = await reopen(b, { maxOpen: 2 });
    expect(inside(b).packs.size).toBeGreaterThan(6);
    for (let round = 0; round < 5; round++) for (const [n, got] of (await Promise.all(x.map(y => b.get(cidOf(y))))).entries()) expect(got).toEqual(x[n]!);
    await b.get(cidOf(x[0]!));
    await b.get(cidOf(x[20]!));
    expect([...inside(b).packs.values()].filter(p => p.fd).length).toBeLessThanOrEqual(3);     // two, and the one being written
  });

  it('close finishes what was asked before it, then refuses', async () => {
    const b = await open(), x = Array.from({ length: 30 }, (_, i) => block(i));
    const puts = x.map(y => b.put(cidOf(y), y));
    await Promise.all([b.close(), b.close()]);
    expect(await Promise.all(puts)).toEqual(x.map(() => 300));
    expect(await b.get(cidOf(x[0]!))).toBeUndefined();
    await expect(b.put(cidOf(block(99)), block(99))).rejects.toThrow(/closed/);
    expect(await fs.readdir(root)).not.toContain('lock');
    await holds(await open(), x);
  });

  it('one opening per directory, however it is spelled', async () => {
    const got = await Promise.allSettled([open(), open(join(root, '.')), open(join(root, 'x', '..'))]);
    expect(got.filter(g => g.status === 'fulfilled')).toHaveLength(1);
    await opened[0]!.close();
    await open();
  });

  it('refuses while the owner lives, and takes over from a dead one, also when the dead one had our own pid', async () => {
    const lock = join(root, 'lock'), dead = spawnSync(process.execPath, ['-e', '']).pid;
    await fs.writeFile(lock, String(process.ppid));
    await expect(open()).rejects.toThrow(/in use by process/);
    expect(await fs.readFile(lock, 'utf8')).toBe(String(process.ppid));
    for (const left of [String(dead), `${dead} x:1`, `${process.pid} earlier-boot:1`, String(process.pid), '', 'nonsense', '-1']) {
      await fs.writeFile(lock, left);
      await fs.utimes(lock, 1, 1);
      await (await open()).close();
    }
  });

  it('an empty lock just made belongs to a process that has yet to write its pid', async () => {
    await fs.writeFile(join(root, 'lock'), '');
    await expect(open()).rejects.toThrow(/another process is opening/);
    expect(await fs.readdir(root)).toEqual(['lock']);
  });

  it.runIf(process.platform === 'linux')('a live process that merely got the dead owner\'s pid does not keep the lock', async () => {
    await fs.writeFile(join(root, 'lock'), `${process.ppid} earlier-boot:1`);
    await open();
  });
});

describe('PackBackend: what a review found', () => {
  type Proto = Record<'datasync' | 'read' | 'truncate', (this: FileHandle, ...a: never[]) => Promise<unknown>>;
  const protoOf = (b: PackBackend) => Object.getPrototypeOf(inside(b).active.fd) as Proto;
  const error = (code: string) => Object.assign(new Error(`${code}: staged`), { code });
  afterEach(() => { vi.restoreAllMocks(); });

  it('one flipped bit anywhere in a pack\'s head stops the opening and changes nothing', async () => {
    const b = await open();
    const x = await fill(b, 0, 14);                        // two packs
    await b.close();
    const files = (await fs.readdir(root)).filter(n => n.endsWith('.pack'));
    expect(files).toHaveLength(2);
    for (const f of files) for (let at = 0; at < HEAD; at++) {
      const whole = await fs.readFile(join(root, f)), hit = Buffer.from(whole);
      hit[at]! ^= 1 << (at % 8);
      await fs.writeFile(join(root, f), hit);
      await expect(open()).rejects.toThrow(/Nothing was changed/);
      expect(Buffer.compare(await fs.readFile(join(root, f)), hit)).toBe(0);
      await fs.writeFile(join(root, f), whole);
    }
    await holds(await open(), x);
  });

  it.each([1, 4, 7])('killed before flush %i of a compaction, opened again, then a power cut: nothing acknowledged is lost', async nth => {
    const o = { durable: true, deadShare: 0.95 }, b = await open(root, o), i = inside(b), run = i.write;
    const x = await fill(b, 0, 14), kept = x.slice(4);
    let last: Promise<unknown> = Promise.resolve();        // compaction's copies one flush at a time, so that each can be the last
    for (const y of x.slice(0, 4)) await b.delete(cidOf(y));
    const name = (id: number) => `${String(id).padStart(8, '0')}.pack`, flushed = new Map<string, number>();
    for (const p of i.packs.values()) flushed.set(name(p.id), p.size);
    const snap = await fs.mkdtemp(join(tmpdir(), 'neuron-pack-kill-')), proto = protoOf(b), { datasync } = proto;
    try {
      let calls = 0;
      proto.datasync = async function (this: FileHandle) {
        if (++calls === nth) for (const n of flushed.keys()) await fs.copyFile(join(root, n), join(snap, n));
        else if (calls < nth) flushed.set(name(2), (await this.stat()).size);
        return datasync.call(this);
      };
      (b as unknown as { o: PackOptions }).o.deadShare = 0.3;
      i.write = (...a) => { const next = last.then(() => run.apply(b, a)); last = next.catch(() => {}); return next; };
      i.sweep();
      await settled(b);
      expect(calls).toBeGreaterThanOrEqual(nth);
      expect((await fs.stat(join(snap, name(2)))).size).toBeGreaterThan(flushed.get(name(2))!);   // copies written, never flushed
      proto.datasync = async function (this: FileHandle) {
        const { ino, size } = await this.stat();
        for (const n of await fs.readdir(snap)) if ((await fs.stat(join(snap, n))).ino === ino) flushed.set(n, size);
        return datasync.call(this);
      };
      const c = await open(snap, { durable: true, deadShare: 0.3 });
      await settled(c);
      await holds(c, kept);
      proto.datasync = datasync;
      await c.close();
      for (const n of await fs.readdir(snap)) if (n.endsWith('.pack')) await fs.truncate(join(snap, n), flushed.get(n) ?? HEAD);
      await holds(await open(snap, o), kept);
    } finally { proto.datasync = datasync; await Promise.all(opened.map(c => c.close())); await fs.rm(snap, { recursive: true, force: true }); }
  });

  it('a disk that cannot flush at opening claims nothing and deletes nothing', async () => {
    const b = await open();
    const x = await fill(b, 0, 14), proto = protoOf(b), { datasync } = proto;
    await b.close();
    const before = (await fs.readdir(root)).sort();
    proto.datasync = async () => { throw error('EIO'); };
    try { await expect(open()).rejects.toThrow('EIO'); } finally { proto.datasync = datasync; }
    expect((await fs.readdir(root)).sort()).toEqual(before);
    await holds(await open(), x);
  });

  it('refuses new blocks while there is still room to delete and compact, and takes them again afterwards', async () => {
    const b = await open(), x = await fill(b, 0, 40), disk = b.diskBytes(), y = block(900);
    let free = 1e6;
    vi.spyOn(fs, 'statfs').mockImplementation((async () => ({ bavail: free, bsize: 1 })) as never);
    (b as unknown as { unchecked: number }).unchecked = Infinity;
    await expect(b.put(cidOf(y), y)).rejects.toThrow(/ENOSPC/);
    expect(await b.put(cidOf(x[0]!), x[0]!)).toBe(0);
    for (const z of x.slice(0, 30)) expect(await b.delete(cidOf(z))).toBe(300);
    await settled(b);
    expect(b.diskBytes()).toBeLessThan(disk / 2);
    await holds(b, x.slice(30));
    free = 1e12;
    expect(await b.put(cidOf(y), y)).toBe(300);
    await holds(await reopen(b), [...x.slice(30), y]);
  });

  it('an unreadable sector costs the block under it, not the store, and compaction gets past it', async () => {
    const o = { packBytes: 40_000 };
    let b = await open(root, o);
    const x = await fill(b, 0, 150), proto = protoOf(b), { read } = proto;
    const bad = HEAD + 40 * (REC + 300) + 10;              // in the 41st record's header, in the first pack
    await b.close();
    let first: number | bigint = 0;
    proto.read = async function (this: FileHandle, ...a: never[]) {
      const [, , len, at] = a as unknown as [unknown, unknown, number, number];
      const from = Math.floor(bad / 512) * 512;
      if (at < from + 512 && at + len > from && (await this.stat()).ino === first) throw error('EIO');
      return read.apply(this, a);
    };
    try {
      first = (await fs.stat(join(root, FIRST))).ino;
      b = await open(root, o);
      const held = new Set(await b.list()), lost = x.filter(y => !held.has(cidOf(y)));
      expect(lost.length).toBeGreaterThan(0);
      expect(lost.length).toBeLessThan(15);                // the 4 KB around it at most
      expect(await b.get(cidOf(x[0]!))).toEqual(x[0]);
      expect(await b.get(cidOf(x[60]!))).toEqual(x[60]);
      const gone = x.slice(60, 100).filter(y => held.has(cidOf(y)));
      for (const y of gone) await b.delete(cidOf(y));
      await settled(b);
      expect(await fs.readdir(root)).not.toContain(FIRST);
      for (const y of x.slice(0, 30)) expect(await b.get(cidOf(y))).toEqual(y);
    } finally { proto.read = read; }
  });

  it('an unreadable sector at the end of the newest pack is not cut away', async () => {
    let b = await open(root, { packBytes: 100_000 });
    const x = await fill(b, 0, 30), proto = protoOf(b), { read } = proto;
    await b.close();
    const { size } = await fs.stat(join(root, FIRST));
    proto.read = async function (this: FileHandle, ...a: never[]) {
      const [, , len, at] = a as unknown as [unknown, unknown, number, number];
      if (at + len > size - REC - 300) throw error('EIO');
      return read.apply(this, a);
    };
    try { b = await open(root, { packBytes: 100_000 }); await settled(b); } finally { proto.read = read; }
    await b.close();
    expect((await fs.stat(join(root, FIRST))).size).toBe(size);
    await holds(await open(root, { packBytes: 100_000 }), x);
  });

  it.each(['delete', 'put'] as const)('a rejected %s that could be neither flushed nor cut off does not take effect at the next opening', async kind => {
    const o = { durable: true, deadShare: 0.95 }, b = await open(root, o), x = await fill(b, 0, 3), y = block(50);
    const proto = protoOf(b), { datasync, truncate } = proto;
    proto.datasync = async () => { throw error('EIO'); };
    proto.truncate = async () => { throw error('EIO'); };
    try {
      await expect(kind === 'delete' ? b.delete(cidOf(x[1]!)) : b.put(cidOf(y), y)).rejects.toThrow('EIO');
      await b.close();
    } finally { Object.assign(proto, { datasync, truncate }); }
    await holds(await open(root, o), x);
  });

  it('a delete after close is refused, not answered with "not held"', async () => {
    const b = await open(), [x] = await fill(b, 0, 1);
    await b.close();
    await expect(b.delete(cidOf(x!))).rejects.toThrow(/closed/);
  });

  it('a lock from another container is judged by its age, since its process cannot be seen', async () => {
    const lock = join(root, 'lock');
    for (const pid of [process.pid, 1, 999_999]) {
      await fs.writeFile(lock, `${pid} b:1 pid:[1]`);
      await expect(open()).rejects.toThrow(/in use/);
      await fs.utimes(lock, 1, 1);
      await (await open()).close();
    }
  });

  it('keeps its lock fresh, and stops writing once another node has taken it', async () => {
    const b = await open(), lock = join(root, 'lock'), beat = () => (b as unknown as { beat(): Promise<void> }).beat();
    const [x] = await fill(b, 0, 1);
    await fs.utimes(lock, 1, 1);
    await beat();
    expect(Date.now() - (await fs.stat(lock)).mtimeMs).toBeLessThan(30_000);
    await fs.writeFile(lock, '1 b:1 pid:[1]');
    await beat();
    await expect(b.put(cidOf(block(2)), block(2))).rejects.toThrow(/closed/);
    expect(await b.get(cidOf(x!))).toEqual(x);
    await b.close();
    expect(await fs.readFile(lock, 'utf8')).toBe('1 b:1 pid:[1]');
  });

  it('a burst of reads never opens more packs than maxOpen', async () => {
    let b = await open(root, { packBytes: 100 });
    const x = await fill(b, 0, 30), openNow = () => [...inside(b).packs.values()].filter(p => p.fd).length;
    b = await reopen(b, { packBytes: 100, maxOpen: 4 });
    x.push(...await fill(b, 30, 30));
    expect(openNow()).toBeLessThanOrEqual(5);              // writing opens packs too
    let peak = 0, run = true;
    const watch = (async () => { while (run) { peak = Math.max(peak, openNow()); await new Promise(r => setImmediate(r)); } })();
    for (const [n, got] of (await Promise.all(x.map(y => b.get(cidOf(y))))).entries()) expect(got).toEqual(x[n]!);
    run = false;
    await watch;
    expect(peak).toBeLessThanOrEqual(5);                   // four, and the one being written
  });

  it('a block that cannot be asked for (no file handles left) is an error, not a miss', async () => {
    let b = await open(root, { packBytes: 100 });
    const x = await fill(b, 0, 5), cid = cidOf(x[0]!);
    b = await reopen(b, { packBytes: 100, maxOpen: 1 });
    await b.get(cidOf(x[1]!)); await b.get(cidOf(x[2]!));  // pushes the first pack out
    const spy = vi.spyOn(fs, 'open').mockRejectedValue(error('EMFILE'));
    await expect(b.get(cid)).rejects.toThrow(/cannot be read/);
    await expect(b.getRange(cid, 0, 5)).rejects.toThrow(/cannot be read/);
    spy.mockRestore();
    expect(await b.get(cid)).toEqual(x[0]);
  });
});
