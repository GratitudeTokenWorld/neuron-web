import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaimSet } from './claims';
import { FULL_FOR_MS, Room, type RoomDeps } from './room';

const GB = 1024 ** 3, ME = 'me', D = 1_000;

/** Files here: root → its owner and its blocks. */
function device(offeredGB = 100, server = false) {
  const files = new Map<string, { owner: string; blocks: Map<string, number> }>(), notes = new Map<string, Uint8Array>(), spare = new Set<string>(), dropped: string[] = [];
  const at = { day: D, kept: 100 };
  const all = () => new Map([...files.values()].flatMap(f => [...f.blocks]));
  const store = {
    isStarted: () => true, dropsSpares: server,
    listCached: async () => [...all().keys()],
    partsOf: async (r: string) => [...files.get(r)?.blocks.keys() ?? []].filter(b => b !== r),
    listedByAnotherRoot: async (c: string, r: string) => [...files].some(([root, f]) => root !== r && f.blocks.has(c)),
    readClaims: async (c: string): Promise<ClaimSet | null> => { const f = [...files.values()].find(x => x.blocks.has(c)); return f ? { claims: [{ uploaderPub: f.owner, publishedAt: 0 }] } : null; },
    blockSize: async (c: string) => all().get(c),
    storageUsedBytes: async () => [...all().values()].reduce((n, b) => n + b, 0),
    deleteBlock: async (r: string) => { files.delete(r); },
    noteLease: async (r: string) => { spare.delete(r); return []; },
    noteSpare: async (r: string) => { spare.add(r); },
    notes: { list: async () => [...notes.keys()], read: async (_: string, n: string) => notes.get(n), write: async (_: string, n: string, d: Uint8Array) => { notes.set(n, d); }, drop: async (_: string, n: string) => { notes.delete(n); } },
  };
  const deps = { store, offered: () => offeredGB * GB, isMine: (o: string) => o === ME, linesKeptDays: () => at.kept, today: () => at.day, dropped: (r: string[]) => dropped.push(...r) } as unknown as RoomDeps;
  let room = new Room(deps);
  return {
    files, spare, dropped, at, notes,
    get room() { return room; }, restart: () => { room = new Room(deps); },
    put: (root: string, gb: number, owner = 'somebody') => { files.set(root, { owner, blocks: new Map([[root, 1000], [`${root}-1`, gb * GB]]) }); },
    async days(n: number, listed: string[] = [], each: () => void = () => {}, doubtful: string[] = []) { for (let i = 0; i < n; i++) { at.day++; each(); await room.round(new Set(listed), new Set(doubtful), at.day); } },
    used: async () => Math.round(await room.usedBytes() / GB),
  };
}
beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });

describe('files on no line of their owner\'s', () => {
  it('do not count after three days, and count again once they are on one', async () => {
    const d = device(100, true);
    d.put('a', 10); d.put('b', 20); d.put('mine', 5, ME);
    await d.days(3, ['a']);
    expect([await d.used(), [...d.spare]]).toEqual([35, []]);
    await d.days(1, ['a']);
    expect([await d.used(), [...d.spare]]).toEqual([15, ['b']]);
    d.restart();
    expect(await d.used()).toBe(15);                                   // it is written down
    await d.days(1, ['a', 'b']);
    expect([await d.used(), [...d.spare], d.files.size]).toEqual([35, [], 3]);
    d.restart();
    expect(await d.used()).toBe(35);
    await d.days(20, ['a', 'b']);
    expect(d.notes.size).toBe(0);                                      // forgotten in time
  });

  it('a day on a line now and then does not keep a file that is on none for the rest', async () => {
    const d = device(100, true);
    d.put('b', 20);
    for (let i = 0; i < 4; i++) { await d.days(2); await d.days(1, ['b']); }
    await d.days(1);
    expect(await d.used()).toBe(0);
  });

  it('one taken over for an absent owner keeps its place for a month; once on a line it is like any other', async () => {
    const d = device(100, true);
    d.put('b', 20);
    await d.room.tookOver('b');
    await d.days(20);
    d.restart();
    await d.days(9);
    expect(await d.used()).toBe(20);
    await d.days(1);
    expect([await d.used(), [...d.spare]]).toEqual([0, ['b']]);
    await d.days(20, ['b']);
    await d.days(4);
    expect(await d.used()).toBe(0);
  });

  it('asked for twice in a day it is a day older once', async () => {
    const d = device(100, true);
    d.put('b', 20);
    await d.days(1);
    for (let i = 0; i < 9; i++) await d.room.round(new Set(), new Set(), d.at.day);
    expect(await d.used()).toBe(20);
  });

  it('one that only some relays show ages ten times slower: a relay may be leaving it out, or its owner may', async () => {
    const d = device(100, true);
    d.put('b', 20); d.put('c', 20);
    await d.days(30, [], () => {}, ['b']);
    expect([await d.used(), [...d.spare]]).toEqual([20, ['c']]);       // c is on no line anywhere
    await d.days(1, [], () => {}, ['b']);
    expect(await d.used()).toBe(0);
    expect(d.dropped).toEqual(['c']);                                  // past the tenth, after a month
    await d.days(200, [], () => {}, ['b']);
    expect(d.files.has('b')).toBe(true);
    // One day in ten on a line of all does not reset it.
    const e = device(100, true);
    e.put('b', 20);
    for (let i = 0; i < 5; i++) { await e.days(9, [], () => {}, ['b']); await e.days(1, ['b']); }
    await e.days(1, [], () => {}, ['b']);
    expect(await e.used()).toBe(0);
  });

  it('make room for a file that needs it, least read first; the ones that count do not', async () => {
    const d = device(100);
    for (const [r, gb] of [['a', 40], ['b', 30], ['c', 20], ['e', 15]] as const) d.put(r, gb);
    await d.days(2, ['a']);
    d.room.read('b-1');
    await d.days(3, ['a'], () => {});
    expect(d.dropped).toEqual(['c']);                                  // more than is offered: the first round they are spares
    d.put('f', 20);
    expect(await d.room.hasRoom()).toBe(true);
    expect(d.dropped).toEqual(['c', 'e']);
    d.put('g', 90);
    expect([await d.room.hasRoom(), d.files.has('a'), d.files.has('b')]).toEqual([false, true, true]);
  });

  it('a file larger than what is left is not taken in, and spares go for the whole of it', async () => {
    const d = device(100);
    for (const [r, gb] of [['a', 50], ['b', 20], ['c', 20]] as const) d.put(r, gb);
    expect([await d.room.hasRoom(9 * GB), await d.room.hasRoom(11 * GB), d.dropped]).toEqual([true, false, []]);
    await d.days(4, ['a']);                                            // b and c are spares now
    expect(await d.room.hasRoom(51 * GB)).toBe(false);
    expect(d.dropped).toEqual([]);                                     // nothing goes for a file that does not fit anyway
    expect(await d.room.hasRoom(25 * GB)).toBe(true);
    expect(d.dropped).toHaveLength(1);
    expect(await d.room.hasRoom(45 * GB)).toBe(true);
    expect([...d.files.keys()]).toEqual(['a']);
  });

  it('take a tenth of what is offered after a month, and those somebody reads stay', async () => {
    const d = device(100);
    d.put('a', 30); d.put('b', 6); d.put('c', 6); d.put('e', 3);
    await d.days(30, ['a'], () => { d.room.read('c'); });
    expect(d.dropped).toEqual([]);
    await d.days(1, ['a'], () => { d.room.read('c'); });
    expect(d.dropped).toEqual(['b']);
    expect([...d.files.keys()]).toEqual(['a', 'c', 'e']);
    const small = device(2);
    small.put('x', 0.9);
    await small.days(40);
    expect(small.dropped).toEqual([]);                                 // a gigabyte on the smallest
  });

  it('are none while a relay has kept lines for less than a month: one that lost its disk would empty every device', async () => {
    const d = device(20);
    d.put('a', 15); d.at.kept = 29;
    await d.days(60);
    expect([await d.used(), d.notes.size, d.dropped]).toEqual([15, 0, []]);
  });

  it('a block a listed file has too is counted there, and stays', async () => {
    const d = device(100);
    d.put('a', 10);
    d.files.set('b', { owner: 'somebody', blocks: new Map([['b', 1000], ['a-1', 10 * GB], ['b-1', 5 * GB]]) });
    await d.days(5, ['a']);
    expect(await d.used()).toBe(10);
  });
});

describe('a device that has less than it offered', () => {
  it('takes in nothing past what it held when a write failed, drops spares for it, and tries again a day later', async () => {
    vi.useFakeTimers();
    try {
      const d = device(100);
      d.put('a', 30); d.put('b', 10);
      expect(await d.room.hasRoom()).toBe(true);
      await d.room.diskFull();
      expect(d.room.fullAt()! / GB).toBeCloseTo(40, 3);
      expect(await d.room.hasRoom()).toBe(false);
      await d.days(4, ['a']);                                          // `b` is a spare by now
      expect([await d.room.hasRoom(5 * GB), d.files.has('b')]).toEqual([true, false]);
      expect(await d.room.hasRoom(15 * GB)).toBe(false);
      vi.setSystemTime(Date.now() + FULL_FOR_MS);
      expect([d.room.fullAt(), await d.room.hasRoom(15 * GB)]).toEqual([undefined, true]);
    } finally { vi.useRealTimers(); }
  });
});
