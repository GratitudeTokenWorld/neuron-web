import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCID } from '../network/smoke/cid.js';
import { FileSystemBackend } from '../storage/fs-backend.js';
import { PackBackend } from '../storage/pack-backend.js';
import { hexOfBlockName } from '../storage/block-name.js';
import { BlockStore, StoreUnavailableError } from './block-store.js';
import { MIN_CHARGE, SpaceKeeper, SpaceRefusedError, type SpaceOptions } from './space.js';

// Hundreds of durable writes: about 5 ms each on a Linux disk.
vi.setConfig({ testTimeout: 60_000 });

let dir: string;
let store: BlockStore;
let keeper: SpaceKeeper;
let lost: string[];
beforeEach(async () => {
  dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'space-'));
  store = new BlockStore(new FileSystemBackend(join(dir, 'blocks')));
  lost = [];
});
afterEach(async () => { await keeper?.close(); await fs.rm(dir, { recursive: true, force: true }); });

const open = async (o: Partial<SpaceOptions> = {}) => {
  keeper = await SpaceKeeper.open(store, { dir: join(dir, 'index'), limitBytes: 4000, onCustodyLost: f => lost.push(...f), ...o });
  return keeper;
};
const reopen = async (o: Partial<SpaceOptions> = {}) => { await keeper.close(); return open(o); };

async function block(size = 1000) {
  const bytes = new Uint8Array(randomBytes(size));
  return { bytes, name: await computeCID(bytes) };
}
/** The bytes in 1000-byte chunks; `pulled` counts how many the reader asked for. */
function body(bytes: Uint8Array) {
  const s = { pulled: 0, gen: null as unknown as AsyncGenerator<Uint8Array> };
  s.gen = (async function* () {
    for (let at = 0; at < bytes.length; at += 1000) { s.pulled++; yield bytes.subarray(at, at + 1000); }
  })();
  return s;
}
const take = async (b: { name: string; bytes: Uint8Array }) => keeper.intake(b.name, body(b.bytes).gen, 1_048_576);
const held = async (names: string[]) => Promise.all(names.map(async n => (await store.size(n)) !== undefined));

describe('SpaceKeeper: the limit', () => {
  it('has no default', async () => {
    await expect(SpaceKeeper.open(store, { dir: join(dir, 'index') } as SpaceOptions)).rejects.toThrow(/limitBytes is required/);
  });

  it('a push larger than the room left is refused mid-stream, with nothing written or counted', async () => {
    await open({ limitBytes: 10_000 });
    const big = await block(30_000);
    const b = body(big.bytes);
    await expect(keeper.intake(big.name, b.gen, 1_048_576)).rejects.toBeInstanceOf(SpaceRefusedError);
    expect(b.pulled).toBe(11);   // refused on the chunk that passed 10 000 bytes, not after reading all 30
    expect(await store.names()).toEqual([]);
    expect(keeper.state()).toMatchObject({ charged: 0, reserved: 0 });
    // and the room is still there for what fits
    const small = await block(9_000);
    expect(await take(small)).toBe(9_000);
  });

  it('a push over the size a block may have is refused as too large', async () => {
    await open({ limitBytes: 1_000_000 });
    const big = await block(5_000);
    await expect(keeper.intake(big.name, body(big.bytes).gen, 4_000)).rejects.toMatchObject({ tooLarge: true });
  });

  it('pushes at once cannot pass the limit together', async () => {
    await open({ limitBytes: 5_000 });
    const blocks = await Promise.all([1, 2, 3, 4].map(() => block(2_000)));
    await Promise.allSettled(blocks.map(take));
    // A later push may evict an earlier one's spare, but never pass the limit.
    const kept = (await held(blocks.map(b => b.name))).filter(Boolean).length;
    expect(kept).toBeGreaterThan(0);
    expect(keeper.state()).toMatchObject({ charged: kept * 2_000, reserved: 0 });
    expect(keeper.state().charged).toBeLessThanOrEqual(5_000);
  });

  it('bounds the index: a block costs at least MIN_CHARGE', async () => {
    await open({ limitBytes: 10 * MIN_CHARGE });
    let n = 0;
    for (let i = 0; i < 20; i++) { try { await take(await block(10)); n++; } catch { /* full */ } }
    expect(n).toBe(20);   // each new spare evicts the oldest, so the count stays at the bound
    expect(keeper.state()).toMatchObject({ spare: 10, charged: 10 * MIN_CHARGE });
  });
});

describe('SpaceKeeper: eviction', () => {
  it('only under pressure, never on a clock', async () => {
    vi.useFakeTimers();
    try {
      await open();
      const a = await block();
      await take(a);
      await keeper.lease('f', [a.name]);
      await keeper.release('f');
      await vi.advanceTimersByTimeAsync(365 * 86_400_000);
      expect(keeper.classOf(a.name)).toBe('released');
      expect(await held([a.name])).toEqual([true]);
    } finally { vi.useRealTimers(); }
  });

  it('released first, then spare, each oldest first; a push never evicts a leased block', async () => {
    await open();
    const [a, b, c, d] = await Promise.all([block(), block(), block(), block()]);
    for (const x of [a, b, c, d]) await take(x);
    await keeper.lease('fa', [a.name]);
    await keeper.lease('fb', [b.name]);
    await keeper.release('fb');           // b released, c and d spare (c older)
    expect([a, b, c, d].map(x => keeper.classOf(x.name))).toEqual(['leased', 'released', 'spare', 'spare']);
    const e = await block(); await take(e);
    expect(await held([b.name, c.name, d.name])).toEqual([false, true, true]);
    const f = await block(); await take(f);
    expect(await held([c.name, d.name])).toEqual([false, true]);
    await keeper.lease('fdef', [d.name, e.name, f.name]);
    await expect(take(await block())).rejects.toBeInstanceOf(SpaceRefusedError);
    expect(await held([a.name, d.name, e.name, f.name])).toEqual([true, true, true, true]);
    expect(lost).toEqual([]);
  });

  it('a lower limit takes a leased block last, drops its file whole and says so', async () => {
    await open();
    const [a, b, c, d] = await Promise.all([block(), block(), block(), block()]);
    for (const x of [a, b, c, d]) await take(x);
    await keeper.lease('f1', [a.name, b.name]);
    await keeper.lease('f2', [c.name]);
    // d is spare: it goes first; then the oldest leased (a), and f1 with it
    expect(await keeper.setLimit(2_000)).toEqual(['f1']);
    expect(lost).toEqual(['f1']);
    expect(await held([a.name, b.name, c.name, d.name])).toEqual([false, true, true, false]);
    expect(keeper.classOf(b.name)).toBe('spare');   // kept, counted by nobody
    expect(keeper.leases()).toEqual([['f2', [c.name]]]);
  });

  it('released blocks go before spares, even a spare that came first', async () => {
    await open({ limitBytes: 3_000 });
    const [a, b, c] = await Promise.all([block(), block(), block()]);
    for (const x of [a, b, c]) await take(x);
    await keeper.lease('fa', [a.name]);
    await keeper.lease('fb', [b.name]);
    await keeper.lease('fc', [c.name]);
    await keeper.lapse('fa');     // a spare, first in time
    await keeper.release('fb');   // b released, later
    await take(await block());
    expect(await held([a.name, b.name, c.name])).toEqual([true, false, true]);
  });
});

describe('SpaceKeeper: custody is all or nothing per file', () => {
  it('a lease naming a block not held changes nothing', async () => {
    await open();
    const a = await block(), missing = await block();
    await take(a);
    expect(await keeper.lease('f', [a.name, missing.name])).toEqual([missing.name]);
    expect(keeper.classOf(a.name)).toBe('spare');
    expect(keeper.leases()).toEqual([]);
    expect(await keeper.lease('f', [a.name])).toEqual([]);
    expect(keeper.classOf(a.name)).toBe('leased');
  });

  it('a block shared by two files stays leased until both let it go', async () => {
    await open();
    const a = await block();
    await take(a);
    await keeper.lease('f1', [a.name]);
    await keeper.lease('f2', [a.name]);
    await keeper.release('f1');
    expect(keeper.classOf(a.name)).toBe('leased');
    await keeper.release('f2');
    expect(keeper.classOf(a.name)).toBe('released');
  });
});

describe('SpaceKeeper: state across restarts', () => {
  it('leases, classes and the eviction order survive a restart', async () => {
    await open();
    const [a, b, c, d] = await Promise.all([block(), block(), block(), block()]);
    for (const x of [a, b, c, d]) await take(x);
    await keeper.lease('fa', [a.name]);
    await keeper.lease('fd', [d.name]);
    await keeper.release('fd');
    await reopen();
    expect([a, b, c, d].map(x => keeper.classOf(x.name))).toEqual(['leased', 'spare', 'spare', 'released']);
    await take(await block());
    await take(await block());
    expect(await held([a.name, b.name, c.name, d.name])).toEqual([true, false, true, false]);
  });

  it('a compacted index reads back the same', async () => {
    await open({ limitBytes: 100_000_000 });
    const a = await block(); await take(a);
    for (let i = 0; i < 700; i++) { await keeper.lease(`file-${i}`, [a.name]); await keeper.release(`file-${i}`); }
    await keeper.lease('kept', [a.name]);
    expect((await fs.stat(join(dir, 'index', 'space.snap'))).size).toBeGreaterThan(0);
    expect((await fs.stat(join(dir, 'index', 'space.log'))).size).toBeLessThan(70_000);
    await reopen({ limitBytes: 100_000_000 });
    expect(keeper.leases()).toEqual([['kept', [a.name]]]);
  });

  it('blocks the index lost are spares; indexed blocks the store lost are forgotten and their files reported', async () => {
    await open();
    const [a, b] = await Promise.all([block(), block()]);
    await take(a); await take(b);
    await keeper.lease('f', [a.name, b.name]);
    await keeper.close();
    await store.delete(a.name);
    const c = await block(); await store.write(c.name, c.bytes);   // written, never indexed: a kill in between
    await open();
    expect(lost).toEqual(['f']);
    expect([a, b, c].map(x => keeper.classOf(x.name))).toEqual([undefined, 'spare', 'spare']);
    expect(keeper.state().charged).toBe(2_000);
  });

  it('a torn last record is dropped; the program starts', async () => {
    await open();
    const a = await block(); await take(a);
    await keeper.close();
    await fs.appendFile(join(dir, 'index', 'space.log'), '["b",99,"bafkreia');
    await open();
    expect(keeper.classOf(a.name)).toBe('spare');
  });

  it('an unreadable record stops the program and nothing is overwritten', async () => {
    await open();
    const a = await block(); await take(a);
    await keeper.close();
    const log = join(dir, 'index', 'space.log');
    const before = await fs.readFile(log, 'utf8');
    await fs.writeFile(log, 'garbage\n' + before);
    await expect(open()).rejects.toThrow(/unreadable/);
    expect(await fs.readFile(log, 'utf8')).toBe('garbage\n' + before);
    expect(await held([a.name])).toEqual([true]);
  });

  it('an unreadable snapshot stops the program and nothing is overwritten', async () => {
    await fs.mkdir(join(dir, 'index'), { recursive: true });
    await fs.writeFile(join(dir, 'index', 'space.snap'), '{"v":1,"seq":');
    await expect(open()).rejects.toThrow(/unreadable/);
    expect(await fs.readFile(join(dir, 'index', 'space.snap'), 'utf8')).toBe('{"v":1,"seq":');
  });
});

const pathOf = (name: string) => { const hex = hexOfBlockName(name); return join(dir, 'blocks', hex.slice(0, 2), hex); };
const journalOf = (k: SpaceKeeper) => (k as unknown as { journal: FileHandle }).journal;

describe('SpaceKeeper: eviction picks again as it goes', () => {
  it('a lower limit takes the rest of a file that already lost custody before another file\'s leased block', async () => {
    await open({ limitBytes: 10_000 });
    const [a, b, c, d] = await Promise.all([block(), block(), block(), block()]);
    for (const x of [a, d, b, c]) await take(x);   // G's block is older than F's b and c
    await keeper.lease('F', [a.name, b.name, c.name]);
    await keeper.lease('G', [d.name]);
    expect(await keeper.setLimit(1_000)).toEqual(['F']);
    expect(keeper.classOf(d.name)).toBe('leased');
    expect(keeper.state().charged).toBeLessThanOrEqual(1_000);
    expect(lost).toEqual(['F']);
  });
});

describe('SpaceKeeper: the eviction order is kept, not sorted per push', () => {
  /** Blocks in memory, so that only the index is timed. `failNext`: the next delete is refused. */
  function memory(n: number, size: number) {
    const on = new Map<string, number>();
    for (let i = 0; i < n; i++) on.set(`bafkrei${String(i).padStart(20, '0')}`, size);
    const s = {
      paused: false, failNext: false, gone: [] as string[], present: async () => true,
      names: async () => [...on.keys()], size: async (k: string) => on.get(k),
      write: async (k: string, b: Uint8Array) => { on.set(k, b.length); return b.length; },
      delete: async (k: string) => { if (s.failNext) { s.failNext = false; throw new Error('refused'); } s.gone.push(k); on.delete(k); return size; },
    };
    return s;
  }
  const seed = async (names: string[], size: number) => {
    await fs.mkdir(join(dir, 'index'), { recursive: true });
    await fs.writeFile(join(dir, 'index', 'space.log'), names.map((n, i) => JSON.stringify(['b', i + 1, n, size, 'spare']) + '\n').join(''));
  };

  it('the order after a restart is by age in the class, not by when a block first came', async () => {
    await open({ limitBytes: 10_000 });
    const [a, b, c] = [await block(), await block(), await block()];
    for (const x of [a, b, c]) await take(x);
    await keeper.lease('f', [a!.name]); await keeper.lapse('f');   // a is the newest spare now
    await (keeper as unknown as { compact(): Promise<void> }).compact();
    await reopen({ limitBytes: 10_000 });
    await keeper.setLimit(2_000);
    expect(await held([a!.name, b!.name, c!.name])).toEqual([true, false, true]);
    await keeper.setLimit(1_000);
    expect(await held([a!.name, c!.name])).toEqual([true, false]);
  });

  it('emptying the node meets each block once, whatever classes and leases it went through', async () => {
    await open({ limitBytes: 10_000 });
    const [a, b, c, d, e, f] = await Promise.all([block(), block(), block(), block(), block(), block()]);
    for (const x of [a, b]) await take(x);
    await keeper.lease('f', [a.name]); await keeper.release('f');   // spare, leased, released
    for (const x of [c, d, e, f]) await take(x);
    await keeper.lease('g', [d.name, e.name]); await keeper.lease('h', [f.name]);
    const gone: string[] = [];
    const del = store.delete.bind(store);
    vi.spyOn(store, 'delete').mockImplementation(n => { gone.push(n); return del(n); });
    await keeper.setLimit(0);
    expect(gone).toEqual([a, b, c, d, e, f].map(x => x.name));
    expect([lost, await store.names()]).toEqual([['g', 'h'], []]);
  });

  it('a delete that is refused leaves the block first in line', async () => {
    const m = memory(4, 1_000); store = m as unknown as BlockStore;
    const names = await m.names(); await seed(names, 1_000);
    await open();
    m.failNext = true;
    await expect(keeper.setLimit(3_000)).rejects.toThrow('refused');
    expect(keeper.classOf(names[0]!)).toBe('spare');
    await keeper.setLimit(2_000);
    expect(m.gone).toEqual(names.slice(0, 2));
  });

  it('files lost before a refused delete are still reported', async () => {
    const m = memory(3, 1_000); store = m as unknown as BlockStore;
    const names = await m.names(); await seed(names, 1_000);
    await open();
    for (const [i, n] of names.entries()) await keeper.lease(`f${i}`, [n]);
    const del = m.delete; let calls = 0;
    m.delete = async k => { if (++calls === 2) throw new Error('refused'); return del(k); };
    await expect(keeper.setLimit(0)).rejects.toThrow('refused');
    expect(lost).toEqual(['f0']);
  });

  it('evicting reads the order, never the whole index: 300 evictions of 20 000 blocks walk it only to save it', async () => {
    const m = memory(20_000, 512); store = m as unknown as BlockStore;
    const names = await m.names(); await seed(names, 512);
    await open({ limitBytes: 20_000 * 512 });
    const blocks = (keeper as unknown as { blocks: Map<string, unknown> }).blocks;
    let walks = 0;
    const walk = blocks[Symbol.iterator].bind(blocks);
    blocks[Symbol.iterator] = () => { walks++; return walk(); };
    await keeper.setLimit(19_700 * 512);
    expect(walks).toBeLessThanOrEqual(1);   // the snapshot
    expect([m.gone.length, m.gone[0], m.gone.at(-1)]).toEqual([300, names[0], names[299]]);
  });
});

describe('SpaceKeeper: a push frees nothing until its bytes are the block', () => {
  async function fill() {
    await open({ limitBytes: 10_000 });
    const blocks = await Promise.all([block(2_000), block(2_000), block(2_000), block(2_000)]);
    for (const x of blocks) await take(x);
    await keeper.lease('f', [blocks[0]!.name]);
    await keeper.release('f');
    return blocks;
  }

  it('garbage under a real block\'s name evicts no spare and no released block', async () => {
    const blocks = await fill();
    const real = await block(9_000);
    await expect(keeper.intake(real.name, body(new Uint8Array(9_000)).gen, 1_048_576)).rejects.toThrow(/not block/);
    expect(await held(blocks.map(x => x.name))).toEqual([true, true, true, true]);
    expect(keeper.state()).toMatchObject({ charged: 8_000, released: 1, spare: 3, reserved: 0 });
    expect(await take(real)).toBe(9_000);   // the real bytes do make room
  });

  it('a name no block can have is refused before a byte is read', async () => {
    await fill();
    const b = body(new Uint8Array(9_000));
    await expect(keeper.intake('../not-a-block', b.gen, 1_048_576)).rejects.toThrow(/not a block name/);
    expect(b.pulled).toBe(0);
    expect(keeper.state().charged).toBe(8_000);
  });

  it('a paused store reads nothing and evicts nothing, even when it pauses mid-push', async () => {
    const blocks = await fill();
    const x = await block(9_000);
    store.paused = true;
    const b = body(x.bytes);
    await expect(keeper.intake(x.name, b.gen, 1_048_576)).rejects.toBeInstanceOf(StoreUnavailableError);
    expect(b.pulled).toBe(0);
    store.paused = false;
    async function* pausing() { yield x.bytes.subarray(0, 5_000); store.paused = true; yield x.bytes.subarray(5_000); }
    await expect(keeper.intake(x.name, pausing(), 1_048_576)).rejects.toBeInstanceOf(StoreUnavailableError);
    store.paused = false;
    expect(await held(blocks.map(y => y.name))).toEqual([true, true, true, true]);
  });

  it('a re-push of a held block is read and checked, but evicts nothing and adds nothing; garbage for it is refused', async () => {
    const blocks = await fill();
    const b = body(blocks[1]!.bytes);
    expect(await keeper.intake(blocks[1]!.name, b.gen, 1_048_576)).toBe(0);
    expect(b.pulled).toBe(2);
    expect(keeper.state()).toMatchObject({ charged: 8_000, released: 1, spare: 3, reserved: 0 });
    const admit = vi.fn(() => true);
    await expect(keeper.intake(blocks[1]!.name, body(new Uint8Array(3)).gen, 1_048_576, admit)).rejects.toThrow(/not block/);
    expect(admit).not.toHaveBeenCalled();
  });

  it('leased room is no room: a push past what evicting could free is refused mid-stream', async () => {
    await open();
    const leased = await Promise.all([block(), block(), block()]);
    for (const x of leased) await take(x);
    await keeper.lease('f', leased.map(y => y.name));
    const x = await block(3_000);
    const b = body(x.bytes);
    await expect(keeper.intake(x.name, b.gen, 1_048_576)).rejects.toThrow(/no room left/);
    expect(b.pulled).toBe(2);   // 1 000 fit beside the 3 000 leased; the next chunk did not
  });

  it('room leased away while a push streams is checked again before it is written', async () => {
    await open();
    const spares = await Promise.all([block(), block(), block()]);
    for (const x of spares) await take(x);
    const x = await block(2_000);
    let go = () => {};
    async function* gated() { yield x.bytes; await new Promise<void>(r => { go = r; }); }   // every byte read, not yet ended
    const p = keeper.intake(x.name, gated(), 1_048_576);
    await new Promise(r => setTimeout(r, 20));
    await keeper.lease('f', spares.map(y => y.name));
    go();
    await expect(p).rejects.toThrow(/no room left/);
    expect(await held([x.name])).toEqual([false]);
    expect(keeper.state()).toMatchObject({ charged: 3_000, leased: 3, reserved: 0 });
  });

  it('two pushes of one block at once store it once and drop nothing', async () => {
    await open();
    const a = await block();
    const results = await Promise.all([take(a), take(a)]);
    expect(results.sort()).toEqual([0, 1_000]);
    await keeper.lease('f', [a.name]);
    expect(await take(a)).toBe(0);
    expect(keeper.classOf(a.name)).toBe('leased');
    expect(lost).toEqual([]);
  });
});

describe('SpaceKeeper: a slow pusher holds nothing for long', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** Sends `first`, then nothing until `go` is called. */
  function stalled(first: Uint8Array) {
    let go = () => {};
    const gen = (async function* () { yield first; await new Promise<void>(r => { go = r; }); })();
    return { gen, go: () => go() };
  }

  it('a silent push is refused after idleMs and its room given back', async () => {
    await open({ limitBytes: 10_000 });
    const s = stalled(new Uint8Array(9_000));
    const big = await block(20_000);
    const p = keeper.intake(big.name, s.gen, 1_048_576);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    expect(keeper.state().reserved).toBe(9_000);
    await expect(take(await block(2_000))).rejects.toThrow(/no room left/);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(p).rejects.toThrow(/stalled/);
    expect(keeper.state().reserved).toBe(0);
    expect(await take(await block(2_000))).toBe(2_000);
  });

  it('a trickle is refused after totalMs, and pushes past maxIntakes are refused at once', async () => {
    await open({ limitBytes: 1_000_000, maxIntakes: 1, totalMs: 60_000 });
    const x = await block(10_000);
    async function* trickle() {
      for (let at = 0; at < x.bytes.length; at += 100) { await new Promise(r => setTimeout(r, 20_000)); yield x.bytes.subarray(at, at + 100); }
    }
    const p = keeper.intake(x.name, trickle(), 1_048_576);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(10);
    await expect(take(await block(100))).rejects.toThrow(/busy/);
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(p).rejects.toThrow(/stalled/);
    expect(await take(await block(100))).toBe(100);
  });
});

describe('SpaceKeeper: memory', () => {
  it('maxBlocks bounds the entries whatever the byte limit', async () => {
    await open({ limitBytes: 1_000_000_000, maxBlocks: 3 });
    const blocks = await Promise.all([1, 2, 3, 4].map(() => block()));
    for (const x of blocks) await take(x);
    expect(await held(blocks.map(x => x.name))).toEqual([false, true, true, true]);
    expect(keeper.state().spare).toBe(3);
    await expect(open({ maxBlocks: 0 })).rejects.toThrow(/bad maxBlocks/);
  });
});

describe('SpaceKeeper: rules a lease must pass', () => {
  it('refuses a bad file id, repeated names and a 65th file on one block', async () => {
    await open();
    const a = await block(), b = await block();
    await take(a); await take(b);
    await expect(keeper.lease('has space', [a.name])).rejects.toThrow(/bad lease/);
    await expect(keeper.lease('f', [a.name, a.name])).rejects.toThrow(/bad lease/);
    await expect(keeper.lease('f', [])).rejects.toThrow(/bad lease/);
    for (let i = 0; i < 64; i++) await keeper.lease(`f${i}`, [a.name]);
    await expect(keeper.lease('f64', [a.name, b.name])).rejects.toThrow(/64 files/);
    expect(keeper.classOf(b.name)).toBe('spare');
    expect(await keeper.lease('f0', [a.name])).toEqual([]);   // a file already counted may lease it again
  });

  it('leasing a file again releases the blocks it no longer names', async () => {
    await open();
    const a = await block(), b = await block();
    await take(a); await take(b);
    await keeper.lease('f', [a.name, b.name]);
    await keeper.lease('f', [a.name]);
    expect([keeper.classOf(a.name), keeper.classOf(b.name)]).toEqual(['leased', 'released']);
  });

  it('a bad limit is refused', async () => {
    await open();
    expect(() => keeper.setLimit(-1)).toThrow(/bad limit/);
    expect(() => keeper.setLimit(1.5)).toThrow(/bad limit/);
    expect(keeper.state().limit).toBe(4_000);
  });

  it('once the index could not be written, every later call refuses', async () => {
    await open();
    const a = await block(); await take(a);
    const spy = vi.spyOn(journalOf(keeper), 'appendFile').mockRejectedValue(new Error('no space left on device'));
    await expect(keeper.lease('f', [a.name])).rejects.toThrow(/could not be written/);
    spy.mockRestore();
    await expect(keeper.lease('g', [a.name])).rejects.toThrow(/could not be written/);
    await expect(take(await block())).rejects.toThrow(/could not be written/);
  });
});

describe('SpaceKeeper: what the disk holds is checked', () => {
  it('a block cut short on the disk is forgotten at start, its file reported, and a re-push restores it', async () => {
    await open();
    const a = await block(3_000); await take(a);
    await keeper.lease('f', [a.name]);
    await keeper.close();
    await fs.truncate(pathOf(a.name), 100);
    await open();
    expect(lost).toEqual(['f']);
    expect(keeper.classOf(a.name)).toBeUndefined();
    expect(keeper.state().charged).toBe(0);
    expect(await take(a)).toBe(3_000);
    expect(await store.read(a.name, 0, 3_000)).toEqual(a.bytes);
  });

  it('a block cut short while running is replaced in place by a re-push: its file keeps its lease, a full node evicts nothing', async () => {
    await open();
    const a = await block(3_000), b = await block(); await take(a); await take(b);
    await keeper.lease('f', [a.name]);
    await fs.truncate(pathOf(a.name), 100);
    expect(await take(a)).toBe(3_000);
    expect(lost).toEqual([]);
    expect([keeper.classOf(a.name), await store.size(a.name), keeper.classOf(b.name)]).toEqual(['leased', 3_000, 'spare']);
    expect(await store.read(a.name, 0, 3_000)).toEqual(a.bytes);
    expect(keeper.state()).toMatchObject({ charged: 4_000, reserved: 0 });
  });

  it('a damaged block whose replacement cannot be written is forgotten and its file reported', async () => {
    await open();
    const a = await block(3_000); await take(a);
    await keeper.lease('f', [a.name]);
    await fs.truncate(pathOf(a.name), 100);
    vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('disk full'));
    await expect(take(a)).rejects.toThrow('disk full');
    expect([lost, keeper.classOf(a.name), keeper.state().charged]).toEqual([['f'], undefined, 0]);
    expect(await take(a)).toBe(3_000);
  });

  it('a store missing most of its indexed blocks (its disk not mounted) stops the start, and every lease is there once it is back', async () => {
    await open({ limitBytes: 10_000 });
    const blocks = await Promise.all([block(), block(), block()]);
    for (const x of blocks) await take(x);
    await keeper.lease('f', blocks.map(x => x.name));
    await keeper.close();
    const files = async () => Promise.all((await fs.readdir(join(dir, 'index'))).map(async f => [f, await fs.readFile(join(dir, 'index', f), 'utf8')]));
    const before = await files();
    await fs.rename(join(dir, 'blocks'), join(dir, 'away'));
    await expect(open({ limitBytes: 10_000 })).rejects.toThrow(/lacks 3 of the 3 blocks .* is its disk mounted/);
    expect([await files(), lost]).toEqual([before, []]);
    await fs.rename(join(dir, 'away'), join(dir, 'blocks'));
    await open({ limitBytes: 10_000 });
    expect(blocks.map(x => keeper.classOf(x.name))).toEqual(['leased', 'leased', 'leased']);
    // The operator may say they are gone for good.
    await keeper.close();
    await fs.rm(join(dir, 'blocks'), { recursive: true });
    await open({ limitBytes: 10_000, acceptLoss: true });
    expect([lost, keeper.state().charged]).toEqual([['f'], 0]);
  });

  it('one block gone is a kill during an eviction, and half of them gone is a loss: both start', async () => {
    await open();
    const a = await block(); await take(a);
    await keeper.close(); await store.delete(a.name);
    await open();
    expect(keeper.classOf(a.name)).toBeUndefined();
    const four = await Promise.all([block(), block(), block(), block()]);
    for (const x of four) await take(x);
    await keeper.close(); await store.delete(four[0]!.name); await store.delete(four[1]!.name);
    await open();
    expect(keeper.state()).toMatchObject({ charged: 2_000, spare: 2 });
  });

  it('a file under a block\'s name with other bytes is not adopted, and the right bytes can be pushed', async () => {
    await open();
    await keeper.close();
    const a = await block(3_000);
    await fs.mkdir(join(pathOf(a.name), '..'), { recursive: true });
    await fs.writeFile(pathOf(a.name), new Uint8Array(3_000));
    await open();
    expect(keeper.classOf(a.name)).toBeUndefined();
    expect(await take(a)).toBe(3_000);
    expect(await store.read(a.name, 0, 3_000)).toEqual(a.bytes);
  });

  it('with no index at all over a store holding blocks it refuses to start, unless told to adopt them', async () => {
    const a = await block(); await store.write(a.name, a.bytes);
    await expect(open()).rejects.toThrow(/no index/);
    await expect(fs.stat(join(dir, 'index'))).rejects.toThrow();   // nothing was created
    await open({ adopt: true });
    expect(keeper.classOf(a.name)).toBe('spare');
  });

  it('a file whose blocks the index does not have loses custody at start', async () => {
    const a = await block(), b = await block();
    await store.write(a.name, a.bytes);
    await fs.mkdir(join(dir, 'index'), { recursive: true });
    await fs.writeFile(join(dir, 'index', 'space.log'),
      `${JSON.stringify(['b', 1, a.name, 1000, 'spare'])}\n${JSON.stringify(['f', 2, 'f', [a.name, b.name]])}\n`);
    await open();
    expect(lost).toEqual(['f']);
    expect(keeper.classOf(a.name)).toBe('spare');
    expect(keeper.leases()).toEqual([]);
  });

  it('a start over a lower limit evicts down to it', async () => {
    await open();
    for (let i = 0; i < 4; i++) await take(await block());
    await reopen({ limitBytes: 2_000 });
    expect(keeper.state().charged).toBe(2_000);
    expect((await store.names()).length).toBe(2);
  });
});

describe('SpaceKeeper: the index files', () => {
  it('a torn last record is cut, so a later append and restart still read', async () => {
    await open();
    await take(await block());
    await keeper.close();
    await fs.appendFile(join(dir, 'index', 'space.log'), '["b",9');
    await open();
    const b = await block(); await take(b);
    await reopen();
    expect(keeper.classOf(b.name)).toBe('spare');
  });

  it('a refused start changes nothing, torn tail included', async () => {
    await open();
    await take(await block());
    await keeper.close();
    const log = join(dir, 'index', 'space.log');
    const text = 'garbage\n' + (await fs.readFile(log, 'utf8')) + '["b",9';
    await fs.writeFile(log, text);
    await expect(open()).rejects.toThrow(/Nothing was changed/);
    expect(await fs.readFile(log, 'utf8')).toBe(text);
  });

  it('a record that parses but is not valid stops the program', async () => {
    await fs.mkdir(join(dir, 'index'), { recursive: true });
    for (const bad of [['b', 1, 'NOT A NAME', 10, 'spare'], ['b', 1, 'bafkreiabcdefgh', -1, 'spare'], ['b', 0, 'bafkreiabcdefgh', 1, 'spare'], ['q', 1]]) {
      await fs.writeFile(join(dir, 'index', 'space.log'), JSON.stringify(bad) + '\n');
      await expect(open()).rejects.toThrow(/unreadable/);
    }
  });

  it('a snapshot entry that is not valid stops the program', async () => {
    await fs.mkdir(join(dir, 'index'), { recursive: true });
    const snap = join(dir, 'index', 'space.snap');
    for (const bad of [['b', 1, 'bafkreiabcdefgh', 1, 'leased'], ['x', 1, 'f'], ['f', 1, 'f', []]]) {
      await fs.writeFile(snap, `{"v":2,"seq":5}\n${JSON.stringify(bad)}\n`);
      await expect(open()).rejects.toThrow(/unreadable/);
    }
    const a = await block(); await store.write(a.name, a.bytes);
    await fs.writeFile(snap, `{"v":2,"seq":5}\n${JSON.stringify(['b', 1, a.name, 1000, 'released'])}\n`);
    await open();
    expect(keeper.classOf(a.name)).toBe('released');
  });
});

const child = fileURLToPath(new URL('./space-kill-child.ts', import.meta.url));

/** Starts the child, waits for `ops` operations, kills it after a random extra moment. */
async function runAndKill(where: string, kind: string, ops: number): Promise<void> {
  const p = spawn(process.execPath, ['--import', 'tsx', child, where, kind], { stdio: ['ignore', 'pipe', 'pipe'] });
  let seen = 0, err = '';
  p.stderr.on('data', (d: Buffer) => { err += d; });
  await new Promise<void>((go, fail) => {
    p.stdout.on('data', (d: Buffer) => { seen += d.length; if (seen >= ops) go(); });
    p.on('exit', (code) => fail(new Error(`child ended (${code}) after ${seen} ops: ${err}`)));
  });
  await new Promise(go => setTimeout(go, Math.random() * 50));
  p.removeAllListeners('exit');
  const gone = new Promise(go => p.on('exit', go));
  p.kill('SIGKILL');
  await gone;
}

describe.each(['fs', 'pack'])('SpaceKeeper: killed during writes (%s)', (kind) => {
  it('every restart opens, counts only whole blocks, and keeps each file whole', async () => {
    const where = join(dir, kind);
    for (let round = 0; round < 4; round++) {
      await runAndKill(where, kind, 20 + Math.floor(Math.random() * 40));
      const backend = kind === 'pack' ? await PackBackend.open(join(where, 'blocks')) : new FileSystemBackend(join(where, 'blocks'));
      const s = new BlockStore(backend);
      const k = await SpaceKeeper.open(s, { dir: join(where, 'index'), limitBytes: 2_000_000 });
      try {
        let sum = 0;
        for (const name of await s.names()) {
          const size = (await s.size(name))!;
          const bytes = (await s.read(name, 0, size))!;
          expect(await computeCID(bytes)).toBe(name);   // no partial block is held under a name
          expect(k.classOf(name)).toBeDefined();         // and every held block is counted
          sum += size;
        }
        expect(await s.bytesUsed()).toBe(sum);
        for (const [, names] of k.leases()) for (const n of names) expect(k.classOf(n)).toBe('leased');
        expect(k.state().charged).toBeLessThanOrEqual(2_000_000);
      } finally {
        await k.close();
        if (backend instanceof PackBackend) await backend.close();
      }
    }
  }, 120_000);
});

describe('SpaceKeeper: what the holder removes and admits itself', () => {
  it('remove() deletes the block; files counting it end released, reported as lost by nobody', async () => {
    await open({ limitBytes: 10_000 });
    const a = await block(), b = await block();
    await take(a); await take(b);
    expect(await keeper.lease('file', [a.name, b.name])).toEqual([]);
    expect(await keeper.remove(a.name)).toBe(1000);
    expect(await held([a.name, b.name])).toEqual([false, true]);
    expect(keeper.classOf(a.name)).toBeUndefined();
    expect(keeper.classOf(b.name)).toBe('released');
    expect(keeper.leases()).toEqual([]);
    expect(lost).toEqual([]);
    await reopen({ limitBytes: 10_000 });
    expect([keeper.classOf(a.name), keeper.classOf(b.name), keeper.state().charged]).toEqual([undefined, 'released', 1000]);
  });

  it('a block admit refuses is read whole but neither written nor counted', async () => {
    await open({ limitBytes: 10_000 });
    const a = await block(3000);
    const sizes: number[] = [];
    await expect(keeper.intake(a.name, body(a.bytes).gen, 1_048_576, s => { sizes.push(s); return false; }))
      .rejects.toThrow(/not taken in/);
    expect(sizes).toEqual([3000]);
    expect(await held([a.name])).toEqual([false]);
    expect(keeper.state()).toMatchObject({ charged: 0, reserved: 0 });
    expect(await keeper.intake(a.name, body(a.bytes).gen, 1_048_576, async () => true)).toBe(3000);
  });
});

describe('SpaceKeeper: a disk gone while running is an outage, never a loss', () => {
  /** The pinned root moved away, and a file put where it was (a mountpoint the service cannot write). */
  async function vanish() {
    await fs.rename(join(dir, 'blocks'), join(dir, 'away'));
    await fs.writeFile(join(dir, 'blocks'), 'not the disk');
  }
  async function back() { await fs.rm(join(dir, 'blocks')); await fs.rename(join(dir, 'away'), join(dir, 'blocks')); }
  async function pinned(o: Partial<SpaceOptions> = {}) {
    const be = new FileSystemBackend(join(dir, 'blocks'));
    await be.pinRoot();
    store = new BlockStore(be);
    await open(o);
  }

  it('a lease over blocks not on the disk is refused as unavailable, never granted', async () => {
    await pinned();
    const a = await block(), b = await block(); await take(a); await take(b);
    await vanish();
    await expect(keeper.lease('f', [a.name, b.name])).rejects.toBeInstanceOf(StoreUnavailableError);
    expect(keeper.leases()).toEqual([]);
    await back();
    expect(await keeper.lease('f', [a.name, b.name])).toEqual([]);
  });

  it('one indexed block missing from a disk that is there is not held: no lease', async () => {
    await pinned();
    const a = await block(), b = await block(); await take(a); await take(b);
    await fs.rm(pathOf(a.name));
    expect(await keeper.lease('f', [a.name, b.name])).toEqual([a.name]);
    expect(keeper.leases()).toEqual([]);
  });

  it('a re-push of a held block reports nothing lost and forgets nothing; every lease is there when the disk is back', async () => {
    await pinned();
    const a = await block(), b = await block(); await take(a); await take(b);
    await keeper.lease('f', [a.name, b.name]);
    await vanish();
    await expect(take(a)).rejects.toBeInstanceOf(StoreUnavailableError);
    await expect(keeper.setLimit(0)).rejects.toBeInstanceOf(StoreUnavailableError);
    expect([lost, keeper.leases()]).toEqual([[], [['f', [a.name, b.name]]]]);
    await back();
    expect([keeper.classOf(a.name), keeper.classOf(b.name)]).toEqual(['leased', 'leased']);
  });

  it('a new push is refused and no root is made where the disk was', async () => {
    await pinned();
    await fs.rename(join(dir, 'blocks'), join(dir, 'away'));
    const c = await block();
    await expect(take(c)).rejects.toBeInstanceOf(StoreUnavailableError);
    await expect(store.write(c.name, c.bytes)).rejects.toThrow(/root is gone/);
    await expect(fs.access(join(dir, 'blocks'))).rejects.toThrow();
  });

  it('a disk that goes between the push\'s check and the repair, or during it, leaves index and leases as they were', async () => {
    await pinned();
    const a = await block(3_000); await take(a);
    await keeper.lease('f', [a.name]);
    await fs.truncate(pathOf(a.name), 100);
    const present = vi.spyOn(store, 'present').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(take(a)).rejects.toBeInstanceOf(StoreUnavailableError);
    present.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    vi.spyOn(store, 'write').mockRejectedValueOnce(new Error('EIO'));
    await expect(take(a)).rejects.toBeInstanceOf(StoreUnavailableError);
    expect([lost, keeper.leases(), keeper.classOf(a.name)]).toEqual([[], [['f', [a.name]]], 'leased']);
  });

  it('a delete of a block on the disk but never indexed frees it and changes nothing else', async () => {
    await open();
    const a = await block(), stray = await block(700);
    await take(a);
    await store.write(stray.name, stray.bytes);
    expect(await keeper.remove(stray.name)).toBe(700);
    expect([await store.size(stray.name), keeper.classOf(a.name), keeper.state().charged]).toEqual([undefined, 'spare', 1000]);
  });

  it('blocks forgotten at start (gone from the disk while down) are told too', async () => {
    const gone: string[][] = [];
    await open();
    const a = await block(), b = await block(); await take(a); await take(b);
    await keeper.close(); await store.delete(a.name);
    await open({ onBlocksGone: n => gone.push(n) });
    expect(gone).toEqual([[a.name]]);
  });

  it('every block forgotten without the holder asking is told, spares included; a delete by the holder is not', async () => {
    const gone: string[][] = [];
    await open({ limitBytes: 3_000, onBlocksGone: n => gone.push(n) });
    const [a, b, c, d, e] = await Promise.all([block(), block(), block(), block(), block()]);
    for (const x of [a, b, c]) await take(x!);
    await keeper.remove(c!.name);
    await take(d!);
    expect(gone).toEqual([]);
    await take(e!);
    expect(gone).toEqual([[a!.name]]);
  });
});
