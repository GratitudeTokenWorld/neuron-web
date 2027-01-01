import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2';
import { generateKeyPair, sign } from '../../engine/core/keys';
import { dayOf } from '../../engine/content/checker-draw';
import { giveNumber, parseDayShelf, signSeat } from '../../engine/content/day-check';
import { parseShelfPost, type ShelfPost } from '../../engine/content/day-pay';
import { FILLER_BYTES, FILLER_MOST, fillerShelf } from '../../engine/content/filler';
import { pieceGroups, rootOfGroups } from '../../engine/content/shelf-root';
import { FillerKeeper, fillerRoom, type FillerKeeperDeps, type FillerRoom } from './filler-keeper';
import type { FillerFiles } from './filler-files';
import { dayAskPayload } from './signed-shelf';

const DAY = 24 * 3_600_000, NOON = 20_000 * DAY + DAY / 2, GB = 1024 ** 3, N = 'testnet';
const holder = generateKeyPair(), referee = generateKeyPair(), checker = generateKeyPair();

/** What stands in for the half second of work; what filler really is: engine/content/filler.test.ts. */
const block = (holderPub: string, i: number): Uint8Array => {
  const b = new Uint8Array(FILLER_BYTES), h = sha256(new TextEncoder().encode(`${holderPub} ${i}`));
  for (let at = 0; at < b.length; at += 65_536) b.set(h, at);
  return b;
};

function disk() {
  const blocks = new Map<string, Uint8Array>(), notes = new Map<string, Uint8Array>(), state = { left: Infinity, tight: false };
  const files: FillerFiles = {
    list: async () => [...blocks.keys()],
    read: async (n, a, b) => blocks.get(n)?.slice(a, b) ?? null,
    write: async (n, b) => { if (state.left <= 0) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); state.left--; blocks.set(n, b); },
    drop: async n => { if (blocks.delete(n)) state.left++; },
    tight: () => state.tight,
  };
  const store = {
    isStarted: () => true, getSmokeHostname: async () => 'here', besideChecks: { quiet: async () => {}, alone: async <T>(run: () => T | Promise<T>) => run() },
    notes: {
      list: async (d: string) => [...notes.keys()].filter(k => k.startsWith(`${d}/`)).map(k => k.slice(d.length + 1)), read: async (d: string, n: string) => notes.get(`${d}/${n}`),
      write: async (d: string, n: string, b: Uint8Array) => { notes.set(`${d}/${n}`, b); }, drop: async (d: string, n: string) => { notes.delete(`${d}/${n}`); },
    },
  } as unknown as FillerKeeperDeps['store'];
  return { blocks, notes, files, store, state };
}
function device(d = disk(), room: FillerRoom | undefined = { aim: 3, most: 10 }) {
  const w = { ...d, room: room as FillerRoom | undefined, me: holder.pub as string | undefined, posted: [] as ShelfPost[], say: 'stored' as string | undefined, made: [] as number[] };
  const keeper = new FillerKeeper({
    store: d.store, files: d.files, network: () => N, me: () => w.me, sign: p => sign(p, holder.priv), referees: () => new Set([referee.pub]), room: async () => w.room,
    post: async p => { w.posted.push(p); return [['r', w.say]]; },
    make: async ({ holder: h, index }) => { w.made.push(index); const b = block(h, index); return { block: b, groups: pieceGroups(b) }; },
  });
  return Object.assign(w, { keeper });
}
const numbers = (w: { blocks: Map<string, Uint8Array> }): number[] => [...w.blocks.keys()].map(n => Number(n.slice(-6))).sort((a, b) => a - b);

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOON }); for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('how much is filled', () => {
  it('nine tenths of what one gives for the free gigabyte, less what is kept for others, and never what files need', () => {
    const blocks = (gb: number): number => Math.floor(gb * GB / FILLER_BYTES);
    expect(fillerRoom(12.5 * GB, 0, 0)).toEqual({ aim: blocks(11.25), most: FILLER_MOST });
    expect(fillerRoom(1_000 * GB, 300 * GB, 4 * GB)).toEqual({ aim: blocks(7.25), most: FILLER_MOST });
    expect(fillerRoom(1_000 * GB, 300 * GB, 40 * GB).aim).toBe(0);
    expect(fillerRoom(2 * GB, 0, 0).aim).toBe(blocks(1.8));
    // Spares count for nobody, and still take room.
    expect(fillerRoom(12.5 * GB, 5 * GB, 0)).toEqual({ aim: blocks(6.875), most: blocks(7.5) });
    expect(fillerRoom(12.5 * GB, 13 * GB, 0)).toEqual({ aim: 0, most: 0 });
  });
});

describe('filler on a device', () => {
  it('is made, signed for once a day, and handed to a relay until it has it', async () => {
    const w = device();
    await w.keeper.round();
    expect(w.posted).toEqual([]);                                // nothing to show yet
    expect(await w.keeper.fill()).toBe(false);
    expect([w.made, numbers(w), w.keeper.bytes()]).toEqual([[0, 1, 2], [0, 1, 2], 3 * FILLER_BYTES]);
    w.say = undefined;
    await w.keeper.round();
    const day = dayOf(NOON), signed = w.keeper.signedOn(day)!;
    expect(signed.root).toEqual(fillerShelf(holder.pub, [0, 1, 2].map(i => rootOfGroups(pieceGroups(block(holder.pub, i))))).root);
    expect(parseDayShelf(signed, N, day, holder.pub)).toEqual(signed);
    expect(parseShelfPost(w.posted[0], N, day)).toEqual(w.posted[0]);
    w.room = { aim: 5, most: 10 };
    await w.keeper.fill();
    w.say = 'stored';
    await w.keeper.round();
    expect(w.posted.map(p => p.shelf.sig)).toEqual([signed.sig, signed.sig]);      // the two made since are tomorrow's
    vi.setSystemTime(NOON + DAY);
    await w.keeper.round();
    expect(w.keeper.signedOn(day + 1)!.root.bytes).toBe(5 * FILLER_BYTES);
  });

  it('a restart signs no second shelf that day: the same one, or none when a block of it is gone', async () => {
    const w = device(), day = dayOf(NOON);
    await w.keeper.fill(); await w.keeper.round();
    const again = device(w);
    await again.keeper.round();
    expect(again.keeper.signedOn(day)).toEqual(w.keeper.signedOn(day));
    await w.files.drop([...w.blocks.keys()][1]!);
    const third = device(w);
    await third.keeper.round();
    expect(third.keeper.signedOn(day)).toBeUndefined();
    await third.keeper.fill();
    await third.keeper.round();
    expect([third.made, third.keeper.signedOn(day)]).toEqual([[1], undefined]);
    vi.setSystemTime(NOON + DAY);
    await third.keeper.round();
    expect(third.keeper.signedOn(day + 1)!.root.bytes).toBe(3 * FILLER_BYTES);
  });

  it('a file\'s room is made at once when there is none, and else when the next day is signed for', async () => {
    const w = device();
    await w.keeper.fill(); await w.keeper.round();
    w.room = { aim: 1, most: 3 };
    await w.keeper.fill();
    expect(numbers(w)).toEqual([0, 1, 2]);                       // today's shelf can still be walked
    vi.setSystemTime(NOON + DAY);
    await w.keeper.round();
    expect([numbers(w), w.keeper.signedOn(dayOf(NOON) + 1)!.root.bytes]).toEqual([[0], FILLER_BYTES]);
    w.room = { aim: 3, most: 10 };
    await w.keeper.fill();
    w.room = { aim: 1, most: 2 };
    await w.keeper.fill();
    expect(numbers(w)).toEqual([0, 1]);
  });

  it('goes when the device offers nothing any more, and stays while that cannot be told', async () => {
    const w = device();
    await w.keeper.fill();
    w.me = undefined; w.room = undefined;
    await w.keeper.fill();
    expect(numbers(w)).toEqual([0, 1, 2]);
    w.room = { aim: 0, most: 0 };
    await w.keeper.fill();
    expect([numbers(w), [...w.notes.keys()].filter(k => k.startsWith('filler/')), w.keeper.bytes()]).toEqual([[], [], 0]);
  });

  it('another account\'s is no use, and a block without its hashes neither', async () => {
    const w = device();
    await w.keeper.fill();
    w.notes.delete([...w.notes.keys()].find(k => k.endsWith('000001'))!);
    const again = device(w);
    await again.keeper.fill();
    expect([again.made, numbers(again)]).toEqual([[1], [0, 1, 2]]);
    const other = device(w);
    other.me = checker.pub;
    await other.keeper.fill();
    expect([other.made, numbers(other)]).toEqual([[0, 1, 2], [0, 1, 2]]);
  });

  it('on a full disk it stops, lets some go, and does not try again that day', async () => {
    const d = disk();
    d.state.left = 20;
    const w = device(d, { aim: 40, most: 1_000 });
    expect(await w.keeper.fill()).toBe(false);
    expect(numbers(w)).toEqual([0, 1, 2, 3]);
    await w.keeper.fill();
    expect(numbers(w)).toHaveLength(4);
    expect([await w.keeper.giveWay(), await w.keeper.giveWay()]).toEqual([true, false]);
    vi.setSystemTime(NOON + DAY);
    d.state.left = 100;
    await w.keeper.fill();
    expect(numbers(w)).toHaveLength(40);
    // A server's disk: what gives way is looked at again, until there is room.
    w.files.tight = () => w.blocks.size > 10;
    await w.keeper.relieve();
    expect(numbers(w)).toHaveLength(8);
    await w.keeper.fill();
    expect(numbers(w)).toHaveLength(8);
  });

  it('just after a start what is on the disk gives way too, and goes with the last account', async () => {
    const w = device();
    await w.keeper.fill();
    const again = device(w);
    expect([await again.keeper.giveWay(), numbers(w)]).toEqual([true, []]);
    vi.setSystemTime(NOON + DAY);
    await again.keeper.fill();
    expect(numbers(w)).toEqual([0, 1, 2]);
    again.me = undefined; again.room = undefined;
    await again.keeper.forget();
    expect([numbers(w), [...w.notes.keys()].filter(k => k.startsWith('filler/'))]).toEqual([[], []]);
  });

  it('no block is laid that was being made when a file needed the room, or when the app was closed', async () => {
    const w = device(), { deps } = w.keeper as unknown as { deps: FillerKeeperDeps }, make = deps.make!;
    deps.make = async job => { const got = await make(job); if (job.index === 2) await w.keeper.giveWay(); return got; };
    expect(await w.keeper.fill()).toBe(false);
    expect(numbers(w)).toEqual([]);
    vi.setSystemTime(NOON + DAY);
    deps.make = async job => (job.index === 1 ? undefined : make(job));
    expect(await w.keeper.fill()).toBe(false);
    expect(numbers(w)).toEqual([0]);
  });

  it('is not signed for in the last three hours of a day: nobody would check it', async () => {
    const w = device(), day = dayOf(NOON);
    await w.keeper.fill();
    vi.setSystemTime((day + 1) * DAY - DAY / 8 + 1);
    await w.keeper.round();
    expect([w.posted, w.keeper.signedOn(day)]).toEqual([[], undefined]);
    vi.setSystemTime((day + 1) * DAY);
    await w.keeper.round();
    expect(w.keeper.signedOn(day + 1)).toBeDefined();
  });
});

describe('a drawn person walks it', () => {
  const seat = (kind?: 'filler' | 'free') => signSeat({ network: N, day: dayOf(NOON), holder: holder.pub, checker: checker.pub, person: checker.pub, ...(kind ? { kind } : {}) }, referee);
  const ask = (s: ReturnType<typeof seat>) => { const q = { seat: s, to: 'here', ts: Date.now() }; return { ...q, sig: sign(dayAskPayload(q), checker.priv) }; };

  it('with a seat for it alone, once; a damaged block fails the walk, and is made again', async () => {
    const w = device();
    await w.keeper.fill(); await w.keeper.round();
    for (const k of [undefined, 'free'] as const) expect(await w.keeper.admit(ask(seat(k)))).toBeUndefined();
    const got = (await w.keeper.admit(ask(seat('filler'))))!, pi = giveNumber(got.tell, checker.priv), nothing = async () => null;   // it is not among the blocks
    for (const b of w.blocks.values()) b.fill(1, 0, 4 * 1024 ** 2);
    const walked = (await got.walk(pi, nothing, () => false))!;
    await expect(Promise.resolve(walked.proof())).rejects.toThrow(/made again/);
    expect(await got.walk(pi, nothing, () => false)).toBeUndefined();
    expect(numbers(w).length).toBeLessThan(3);
    await w.keeper.fill();
    expect(numbers(w)).toEqual([0, 1, 2]);
  });
});
