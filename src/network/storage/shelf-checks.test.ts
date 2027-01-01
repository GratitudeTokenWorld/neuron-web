import { describe, expect, it, vi } from 'vitest';
import { askOf, GONE, SHELF_LINES, SHELF_ROOTS, shelfWordOf, UNSURE } from '../smoke/shelf';
import { PART_SWEEPS, runShelfChecks, SETTLE_FETCHES, ShelfMemory, shelfBlocks, type ShelfCheckDeps } from './shelf-checks';
import type { TrackedCid } from './types';

const truth = (cid: string) => new TextEncoder().encode(`the bytes of ${cid}`);
const junk = (cid: string) => new TextEncoder().encode(`not the bytes of ${cid}`);
type Has = (block: string) => Uint8Array | null | 'unsure';
interface Holder { has: Has; /** What it sends when a block is fetched whole; default what it has. */ sends?: Has; silent?: boolean; paused?: boolean }

/** `files`: cid → its holders. `own`: what this device has itself; none by default, as after it gave its copies up. */
function setup(holders: Record<string, Holder>, files: Record<string, string[]>, own: Has = () => null, parts: Record<string, string[]> = {}) {
  const trackedCids = new Map<string, TrackedCid>(Object.entries(files).map(([cid, at]) =>
    [cid, { ownerPub: 'me', confirmedProviders: new Set(at), additionalCids: parts[cid] ?? [], lastDistributed: 5 }]));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const doubted = new Map<string, string[]>();
  const lost: string[] = [], fetched: string[] = [], pages: Array<{ pub: string; blocks: string[] }> = [];
  const word = (ask: string, block: string, b: ReturnType<Has>) => b === null ? GONE : b === 'unsure' ? UNSURE : shelfWordOf(ask, block, b);
  let seed = 11;
  const deps: ShelfCheckDeps = {
    ledger: { providerLedger: { get: ((pub: string) => ({ pub, smokeAddr: pub })) as never } },
    store: {
      isStarted: () => true, localRange: async () => null,
      askShelf: async (pub, q) => {
        pages.push({ pub, blocks: q.blocks });
        if (holders[pub]!.silent) throw new Error('timeout');
        return q.blocks.map(b => word(askOf(q.owner, q.nonce), b, holders[pub]!.has(b)));
      },
      localShelfWord: async (ask, block) => word(ask, block, own(block)),
      getBlock: async block => { const b = own(block); return b === 'unsure' ? null : b; },
      fetchBlockFromProvider: async (pub, block) => {
        fetched.push(pub);
        const b = (holders[pub]!.sends ?? holders[pub]!.has)(block);
        if (!(b instanceof Uint8Array)) throw new Error('404');
        return b;
      },
      verifyBlockIntegrity: async (block, b) => String(b) === String(truth(block)),
    },
    trackedCids,
    pauseStandingOf: pub => holders[pub]!.paused ? 'paused' as never : 'serving',
    memory: new ShelfMemory(),
    isMine: owner => owner !== 'elsewhere',
    sign: q => ({ ...q, sig: 'me' }),
    doubt: (pub, cids) => { doubted.set(pub, cids); },
    lost: (cid, pub) => { if (trackedCids.get(cid)?.confirmedProviders.delete(pub)) lost.push(`${cid}@${pub}`); },
    random: () => (seed = (seed * 48271) % 2147483647) / 2147483647,
  };
  return { deps, lost, doubted, fetched, pages, trackedCids, run: () => runShelfChecks(deps) };
}
const names = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);
const at = (n: number, holders: string[]) => Object.fromEntries(names(n).map(f => [f, holders]));

describe('every file of every holder, each sweep', () => {
  it('two accounts of this device have a part in common: its two words are not held against anybody', async () => {
    const t = setup({ a: { has: truth }, b: { has: truth } }, { f1: ['a', 'b'], f2: ['a', 'b'] }, truth, { f1: ['p'], f2: ['p'] });
    t.trackedCids.get('f2')!.ownerPub = 'me-too';
    await t.run();
    expect([t.lost, t.fetched]).toEqual([[], []]);
  });

  it('one lost file among 5,000 is noticed in the first sweep, without a byte fetched', async () => {
    const t = setup({ a: { has: truth }, b: { has: c => c === 'f4321' ? null : truth(c) } }, at(5000, ['a', 'b']));
    await t.run();
    expect(t.lost).toEqual(['f4321@b']);
    expect(t.fetched).toEqual([]);
    expect(t.pages.length).toBe(2 * Math.ceil((5000 - SHELF_ROOTS) / (SHELF_LINES - SHELF_ROOTS)));
    expect([...t.doubted]).toEqual([]);
  });

  it('silence, "busy", a disk that did not answer and a pause cost nobody anything', async () => {
    const t = setup({ a: { has: truth }, off: { has: () => null, silent: true }, sick: { has: () => 'unsure' }, paused: { has: () => null, paused: true } },
      at(20, ['a', 'off', 'sick', 'paused']));
    await t.run();
    expect(t.lost).toEqual([]);
    expect(t.pages.some(p => p.pub === 'paused')).toBe(false);
    // But the two that said nothing twice running are asked for the files themselves (if they are there: storage-manager.ts).
    expect([...t.doubted]).toEqual([]);
    await t.run();
    expect(t.lost).toEqual([]);
    expect([...t.doubted].map(([p, c]) => [p, c.length]).sort()).toEqual([['off', 20], ['sick', 20]]);
  });

  it('a holder that stops answering is not asked the rest', async () => {
    const t = setup({ off: { has: truth, silent: true } }, at(SHELF_LINES * 5, ['off']));
    await t.run();
    expect(t.pages).toHaveLength(1);
  });

  it('nobody answers at all: this device is offline, and nobody is doubted for it', async () => {
    const t = setup({ a: { has: truth, silent: true }, b: { has: truth, silent: true } }, at(5, ['a', 'b']));
    for (let i = 0; i < 3; i++) await t.run();
    expect([...t.doubted, ...t.lost]).toEqual([]);
  });

  it('a file whose owner is not signed in here is not asked about', async () => {
    const t = setup({ a: { has: () => null } }, at(2, ['a']));
    t.trackedCids.get('f1')!.ownerPub = 'elsewhere';
    await t.run();
    expect(t.pages.map(p => p.blocks)).toEqual([['f0']]);
    expect(t.lost).toEqual(['f0@a']);
  });

  it('two provider accounts on one device are asked with one question, and each is judged for its own files', async () => {
    const t = setup({ a: { has: truth }, a2: { has: truth }, b: { has: truth } }, { f0: ['a', 'b'], f1: ['a2', 'b'] });
    t.deps.ledger.providerLedger.get = ((pub: string) => ({ pub, smokeAddr: pub === 'a2' ? 'a' : pub })) as never;
    const ask = t.deps.store.askShelf;
    t.deps.store.askShelf = async (addr, q) => { const w = await ask(addr, q); return addr === 'a' ? w.map((x, i) => q.blocks[i] === 'f1' ? GONE : x) : w; };
    await t.run();
    expect(t.pages.map(p => p.pub).sort()).toEqual(['a', 'b']);
    expect(t.lost).toEqual(['f1@a2']);
  });

  it('all holders gone: every one is told of', async () => {
    const t = setup({ a: { has: () => null }, b: { has: () => null } }, at(1, ['a', 'b']));
    await t.run();
    expect(t.lost.sort()).toEqual(['f0@a', 'f0@b']);
  });
});

describe('answers that are wrong', () => {
  it('against this device\'s own copy: out at once, nothing fetched', async () => {
    const t = setup({ a: { has: truth }, bad: { has: junk } }, at(3, ['a', 'bad']), truth);
    await t.run();
    expect(t.lost.sort()).toEqual(['f0@bad', 'f1@bad', 'f2@bad']);
    expect(t.fetched).toEqual([]);
  });

  it('this device\'s own copy is damaged: nobody is blamed for it', async () => {
    const t = setup({ a: { has: truth }, b: { has: truth } }, at(3, ['a', 'b']), junk);
    await t.run();
    expect(t.lost).toEqual([]);
  });

  it('without an own copy one fetch settles it, also when the wrong ones are the majority', async () => {
    for (let i = 0; i < 20; i++) {
      const t = setup({ a: { has: truth }, x: { has: junk }, y: { has: junk }, z: { has: junk } }, at(1, ['a', 'x', 'y', 'z']));
      for (let k = 0; k < i; k++) t.deps.random!();
      await t.run();
      expect(t.lost.sort()).toEqual(['f0@x', 'f0@y', 'f0@z']);
      expect(t.fetched.length).toBeLessThanOrEqual(SETTLE_FETCHES);
    }
  });

  it('a liar that answers wrong about everything costs a few fetches, and is asked for the rest itself', async () => {
    const t = setup({ a: { has: truth }, b: { has: truth }, liar: { has: junk, sends: truth } }, at(300, ['a', 'b', 'liar']));
    await t.run();
    expect(t.lost).toHaveLength(SETTLE_FETCHES);
    expect(t.lost.every(l => l.endsWith('@liar'))).toBe(true);
    expect(t.fetched).toHaveLength(SETTLE_FETCHES);
    expect([...t.doubted].map(([p, c]) => [p, c.length])).toEqual([['liar', 300 - SETTLE_FETCHES]]);
  });

  it('nobody loses a place on others\' word: not after it was wrong once, not when its own fetch fails', async () => {
    // Review 2026-12-28: `h` really has one damaged file; the liar then answered against it for the files they share alone.
    for (let i = 0; i < 20; i++) {
      const t = setup({ h: { has: c => c === 'f0' ? junk(c) : truth(c) }, a: { has: truth }, liar: { has: junk, sends: () => null } },
        { f0: ['h', 'a'], f1: ['h', 'liar'], f2: ['h', 'liar'] });
      for (let k = 0; k < i; k++) t.deps.random!();
      await t.run(); await t.run();
      expect(t.lost.filter(l => l.endsWith('@h'))).toEqual(['f0@h']);
    }
    const t = setup({ h: { has: truth, sends: () => null }, liar: { has: junk, sends: () => null } }, at(1, ['h', 'liar']));
    for (let i = 0; i < 5; i++) await t.run();
    expect(t.lost).toEqual([]);   // nobody can show the block: nothing is decided
  });

  it('one that was wrong about one file keeps the files it answers right for', async () => {
    const t = setup({ a: { has: truth }, b: { has: c => c === 'f7' ? junk(c) : truth(c) } }, at(50, ['a', 'b']));
    await t.run();
    expect(t.lost).toEqual(['f7@b']);
  });

  it('one that answers but never sends the block is tried once a sweep, and asked for it by the other checks', async () => {
    const t = setup({ a: { has: truth }, liar: { has: junk, sends: () => 'unsure' } }, at(40, ['a', 'liar']));
    await t.run();
    expect(t.fetched.filter(p => p === 'liar').length).toBeLessThanOrEqual(1);
    expect(t.lost.length).toBeGreaterThanOrEqual(SETTLE_FETCHES - 1);
    expect(t.lost.some(l => l.endsWith('@a'))).toBe(false);
    expect([...t.doubted.keys()]).toEqual(['liar']);
  });

  it('never fetches more than the sweep may, and settles the rest in the next ones', async () => {
    const holders: Record<string, Holder> = { a: { has: truth } }, files: Record<string, string[]> = {};
    for (let i = 0; i < 12; i++) { holders[`x${i}`] = { has: junk }; files[`f${i}`] = ['a', `x${i}`]; }
    const t = setup(holders, files);
    await t.run();
    expect(t.fetched).toHaveLength(SETTLE_FETCHES);
    for (let i = 0; i < 12; i++) await t.run();
    expect(t.lost).toHaveLength(12);
    expect(t.lost.some(l => l.endsWith('@a'))).toBe(false);
  });

  it('holders that all give the same wrong answer pass here: the spot check, which fetches, is what finds them', async () => {
    const t = setup({ x: { has: junk }, y: { has: junk } }, at(1, ['x', 'y']));
    await t.run();
    expect(t.lost).toEqual([]);
  });
});

describe('large files', () => {
  const PARTS = Array.from({ length: 100 }, (_, i) => `p${i}`);

  it('asks for the root each time and for every part within about a day', () => {
    const seen = new Set<string>();
    for (let i = 0; i < PART_SWEEPS * 5; i++) {
      const b = shelfBlocks('root', PARTS, Math.random);
      expect(b).toHaveLength(1 + Math.ceil(100 / PART_SWEEPS));
      expect(b[0]).toBe('root');
      expect(new Set(b).size).toBe(b.length);
      b.forEach(x => seen.add(x));
    }
    expect(seen.size).toBeGreaterThan(95);
    expect(shelfBlocks('root', [], Math.random)).toEqual(['root']);
  });

  it('a holder that kept the root and dropped the parts is out in the first sweep', async () => {
    const t = setup({ a: { has: truth }, cheat: { has: c => c === 'root' ? truth(c) : null } }, { root: ['a', 'cheat'] }, () => null, { root: PARTS });
    await t.run();
    expect(t.lost).toEqual(['root@cheat']);
    const [first, second] = t.pages.map(p => [...p.blocks].sort());
    expect(t.pages[0]!.blocks[0]).toBe('root');   // what the holder finds the owner by (shelf-gate.ts)
    expect(first).toEqual(second);   // the same parts at every holder, or nothing could be compared
  });
});

it('a file withdrawn while the holders were asked is left alone', async () => {
  const t = setup({ a: { has: () => null } }, at(1, ['a']));
  const ask = t.deps.store.askShelf;
  t.deps.store.askShelf = async (...args) => { t.trackedCids.delete('f0'); return ask(...args); };
  await expect(t.run()).resolves.toBeUndefined();
  expect(t.lost).toEqual([]);
});

it('a store that is not started asks nobody', async () => {
  const t = setup({ a: { has: truth } }, at(1, ['a']));
  t.deps.store.isStarted = () => false;
  const spy = vi.spyOn(t.deps.store, 'askShelf');
  await t.run();
  expect(spy).not.toHaveBeenCalled();
});
