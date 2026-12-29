import { describe, expect, it } from 'vitest';
import { ReadCache, READS_KEPT_MS } from './read-cache';

const DAY = 24 * 3_600_000;

function cache(max = 100) {
  const notes = new Map<string, Uint8Array>(), disk = new Set<string>(), needed = new Set<string>(), gate: { wait?: Promise<void> } = {};
  const deps = {
    notes: {
      list: async () => [...notes.keys()], read: async (_: 'reads', c: string) => notes.get(c),
      write: async (_: 'reads', c: string, d: Uint8Array) => { notes.set(c, d); }, drop: async (_: 'reads', c: string) => { notes.delete(c); },
    },
    needed: async (c: string) => needed.has(c),
    remove: async (c: string) => { await gate.wait; disk.delete(c); },
  };
  const open = () => new ReadCache(deps, max);
  const c = open();
  const read = async (cid: string, bytes: number, at: number, of = c) => { const kept = await of.keep(cid, bytes, at); if (kept) disk.add(cid); return kept; };
  return { c, open, read, notes, disk, needed, gate };
}

describe('what is kept of files that were only opened', () => {
  it('never comes to more than its limit: the longest unused goes first', async () => {
    const w = cache();
    await w.read('a', 40, 1); await w.read('b', 40, 2);
    w.c.used('a', 3);
    await w.read('c', 40, 4);
    expect([[...w.disk], [...w.notes.keys()], await w.c.bytes()]).toEqual([['a', 'c'], ['a', 'c'], 80]);
  });

  it('a thousand files later it is no larger, in bytes or in notes', async () => {
    const w = cache();
    for (let i = 0; i < 1_000; i++) await w.read(`f${i}`, 10, i);
    expect([w.disk.size, w.notes.size, await w.c.bytes()]).toEqual([10, 10, 100]);
  });

  it('nothing stays that was not opened for a month, room or not', async () => {
    const w = cache();
    await w.read('old', 10, 0); await w.read('again', 10, 0);
    w.c.used('again', 20 * DAY);
    await w.read('new', 10, READS_KEPT_MS);
    expect([...w.disk]).toEqual(['again', 'new']);
  });

  it('larger than all of it: not kept, and nothing goes for it', async () => {
    const w = cache();
    await w.read('a', 40, 1);
    expect([await w.read('huge', 101, 2), [...w.disk]]).toEqual([false, ['a']]);
  });

  it('what somebody needs since is left where it is, and is no longer this cache\'s', async () => {
    const w = cache();
    await w.read('held', 60, 1);
    w.needed.add('held');
    await w.read('b', 60, 2);
    expect([[...w.disk], [...w.notes.keys()], await w.c.bytes()]).toEqual([['held', 'b'], ['b'], 60]);
  });

  it('whoever takes a block over waits for a removal under way, and so sees that it is gone', async () => {
    const w = cache();
    await w.read('a', 60, 1);
    let go!: () => void;
    w.gate.wait = new Promise<void>((r) => { go = r; });
    const reading = w.read('b', 60, 2), taking = w.c.forget('a').then(() => w.disk.has('a'));
    go();
    expect(await taking).toBe(false);
    await reading;
  });

  it('the order and the sizes outlive a restart; a note that cannot be read goes first', async () => {
    const w = cache();
    await w.read('b', 30, 1); await w.read('a', 30, 2);
    w.notes.set('torn', new TextEncoder().encode('{"at"')); w.disk.add('torn');
    const again = w.open();
    expect(await again.bytes()).toBe(60);
    await w.read('c', 60, 3, again);
    expect([...w.disk]).toEqual(['a', 'c']);
  });

  it('makes the room asked for, says when there was none to make, and can be emptied', async () => {
    const w = cache();
    expect(await w.c.free(10)).toBe(false);
    const now = Date.now();
    await w.read('a', 30, now); await w.read('b', 30, now + 1);
    expect([await w.c.free(10), [...w.disk]]).toEqual([true, ['b']]);
    expect([await w.c.clear(), w.disk.size, w.notes.size, await w.c.bytes()]).toEqual([30, 0, 0, 0]);
  });
});
