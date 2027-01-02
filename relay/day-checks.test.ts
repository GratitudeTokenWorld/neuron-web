import './test-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'stream';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { checkMePayload } from '../src/engine/content/checker-draw.js';
import { mySeatsPayload, parseSeat, signDayShelf, signResult, type CheckResult } from '../src/engine/content/day-check.js';
import { shelfLines, signLines } from '../src/engine/content/day-pay.js';
import { fillerShelf } from '../src/engine/content/filler.js';
import { shelfRootOf } from '../src/engine/content/shelf-root.js';
import { acceptLines, acceptShelf, clearDayPay, emptyShown, freeShelvesOn } from './day-pay.js';
import { attendanceTick, clearAttendance, noteHeard, ringOf } from './attendance.js';
import { acceptResult, clearDayChecks, countDay, dayChecksTick, dayFailed, dayPassed, handleCheckResult, handleSeats, loadDayChecks, lookAtLie, saveDayChecks, seatsFor } from './day-checks.js';
import { setStartedAt } from './day-over.js';
import { archiveEngineBlock, clearEngineBlocks } from './engine-blocks.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { TestChain } from './test-chains.js';

const N = 'testnet', D = 20_000, DAY = STORAGE_EPOCH_MS, SLOT = DAY / 48, NOON = D * DAY + DAY / 2;
const me = generateKeyPair();
type Who = ReturnType<typeof generateKeyPair>;
let said: string[];
beforeEach(() => {
  setStartedAt(0); clearAttendance(); clearDayChecks(); clearEngineBlocks(); said = [];
  vi.spyOn(console, 'log').mockImplementation((s: string) => { said.push(s); });
});
afterEach(() => { vi.restoreAllMocks(); });

/** People who were at home all day and keep files for others, and the day's number from this relay alone. */
async function people(n: number): Promise<Who[]> {
  const all = Array.from({ length: n }, () => { const c = new TestChain((D - 1) * DAY); archiveEngineBlock(encodeBlock(c.blocks[0]!), N); return c.kp; });
  for (const p of all) hear(p, D - 1);
  await attendanceTick(N, { me, referees: [me.pub], persons: p => [p], ask: async () => [], now: D * DAY + 1 });
  for (const p of all) hear(p, D);
  expect(ringOf(N, D)!.size).toBe(n);
  return all;
}
const hear = (p: Who, day: number) => { for (let s = 0; s < 48; s++) noteHeard(N, p.pub, day * DAY + s * SLOT, sign(checkMePayload(N, day + 1, p.pub), p.priv), day * DAY + s * SLOT); };
const result = (by: Who, holder: string, over: Partial<CheckResult> = {}) =>
  signResult({ network: N, day: D, holder, checker: by.pub, verdict: 'pass', shelf: 'ab'.repeat(32), ms: 30, bytes: 1_048_576, why: '', ...over }, p => sign(p, by.priv));

describe('the drawn checks at a relay', () => {
  it('tells each device the three holders\' seats that are its person\'s, never its own, and not again once it has reported', async () => {
    const all = await people(6), seats = all.map(p => seatsFor(N, p.pub, me, NOON));
    expect(seats.flat()).toHaveLength(18);
    for (const [i, own] of seats.entries()) for (const s of own) {
      expect(parseSeat(s, N, new Set([me.pub]))).toEqual(s);
      expect(s).toMatchObject({ day: D, checker: all[i]!.pub, person: all[i]!.pub });
      expect(s.holder).not.toBe(all[i]!.pub);
    }
    const i = seats.findIndex(s => s.length > 0), first = seats[i]![0]!.holder;
    expect(acceptResult(N, result(all[i]!, first), NOON)).toBe('stored');
    expect(seatsFor(N, all[i]!.pub, me, NOON).map(s => s.holder)).toEqual(seats[i]!.slice(1).map(s => s.holder));
    expect(seatsFor(N, generateKeyPair().pub, me, NOON)).toEqual([]);
    expect(seatsFor(N, all[0]!.pub, me, NOON + DAY)).toEqual([]);     // no number yet that day
  });

  it('a holder that went silent is nobody\'s to check', async () => {
    const all = await people(4);
    expect(seatsFor(N, all[0]!.pub, me, (D + 1) * DAY - 1)).not.toEqual([]);
    clearDayChecks();
    clearAttendance();
    for (const p of all) hear(p, D - 1);
    await attendanceTick(N, { me, referees: [me.pub], persons: p => [p], ask: async () => [], now: D * DAY + 1 });
    expect(all.flatMap(p => seatsFor(N, p.pub, me, D * DAY + 5))).toHaveLength(12);   // heard late yesterday
    expect(all.flatMap(p => seatsFor(N, p.pub, me, NOON))).toEqual([]);
  });

  it('takes one result of each drawn person, of today or yesterday, and none of anybody else', async () => {
    const all = await people(8), h = all[0]!, drawn = ringOf(N, D)!.seatsOf(h.pub, h.pub), by = (p: string) => all.find(a => a.pub === p)!;
    const [a, b] = [by(drawn[0]!), by(drawn[1]!)], not = all.find(p => p !== h && !drawn.includes(p.pub))!;
    expect(acceptResult(N, result(a, h.pub, { verdict: 'nothing', why: 'no answer' }), NOON)).toBe('stored');
    expect(acceptResult(N, result(a, h.pub), NOON)).toBe('known');                    // the first stands
    expect(acceptResult(N, result(b, h.pub), NOON + DAY)).toBe('stored');
    expect(acceptResult(N, result(not, h.pub), NOON)).toBe('not-drawn');
    expect(acceptResult(N, result(h, h.pub), NOON)).toBe('not-drawn');
    expect(acceptResult(N, result(a, generateKeyPair().pub), NOON)).toBe('not-drawn');
    expect(acceptResult(N, result(b, h.pub, { day: D - 2 }), NOON)).toBe('another-day');
    expect(acceptResult(N, { ...result(b, h.pub), ms: 1 }, NOON)).toBe('malformed');
    expect(countDay(N, D)).toContain('0 of 1 checked holder(s) would be paid, for 0.0 MB; 7 more');
  });

  it('counts a day once, an hour after it ended, by two passes over the same shelf; a restart keeps it; who passed over what stays while another relay may be away', async () => {
    const all = await people(8), by = (p: string) => all.find(a => a.pub === p)!;
    const [good, split] = all as [Who, Who], g = ringOf(N, D)!.seatsOf(good.pub, good.pub), s = ringOf(N, D)!.seatsOf(split.pub, split.pub);
    for (const p of g) acceptResult(N, result(by(p), good.pub), NOON);
    s.forEach((p, i) => acceptResult(N, result(by(p), split.pub, { shelf: `${i}`.repeat(64) }), NOON));
    await dayChecksTick(N, (D + 1) * DAY + 60_000);
    expect(said.filter(l => l.startsWith('[Checks]') && l.includes(`${D}:`))).toEqual([]);
    clearDayChecks();
    await loadDayChecks();
    const after = (D + 1) * DAY + DAY / 24;
    await dayChecksTick(N, after); await dayChecksTick(N, after + 60_000);
    const lines = said.filter(l => l.startsWith(`[Checks] ${N} ${D}:`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('1 of 2 checked holder(s) would be paid, for 1.0 MB; 6 more offered space and have no result (nothing on their shelf, or not reached); 6 result(s): 6 pass; passes took 30 ms');
    expect(acceptResult(N, result(by(g[0]!), split.pub), after)).not.toBe('stored');
    await dayChecksTick(N, after + DAY);
    await saveDayChecks();
    clearDayChecks();
    await loadDayChecks();
    expect(countDay(N, D)).toContain('0 result(s)');
    const passed = () => [dayPassed(N, D, good.pub, 'ab'.repeat(32), 20), dayPassed(N, D, good.pub, 'cd'.repeat(32), 20), dayPassed(N, D, split.pub, '0'.repeat(64), 20)];
    expect(passed()).toEqual([true, false, false]);
    await dayChecksTick(N, after + 6 * DAY);
    expect(passed()[0]).toBe(true);
    await dayChecksTick(N, after + 7 * DAY);
    expect(passed()[0]).toBe(false);
  });

  it('over HTTP: a question only from the device itself, now; a result from anybody who may', async () => {
    const all = await people(5), p = all.find(x => ringOf(N, D)!.seatsOf(all[0]!.pub, all[0]!.pub).includes(x.pub))!;
    vi.useFakeTimers({ toFake: ['Date'], now: NOON });
    try {
      const ask = (ts: number, by: Who, pub = p.pub) => {
        let status = 0, body = '';
        handleSeats({ url: `/seats?network=${N}&pub=${pub}&ts=${ts}&sig=${sign(mySeatsPayload(N, pub, ts), by.priv)}`, headers: {}, socket: { remoteAddress: '10.0.0.1' } } as never,
          { writeHead: (s: number) => { status = s; }, end: (b: string) => { body = b; } } as never, me);
        return { status, ...JSON.parse(body) as { seats?: unknown[] } };
      };
      expect(ask(NOON, p).seats!.length).toBeGreaterThan(0);
      expect(ask(NOON - DAY / 24, p).status).toBe(403);
      expect(ask(NOON, all.find(x => x !== p)!).status).toBe(403);
      expect(ask(NOON, p, 'zz').status).toBe(403);
      const post = async (body: unknown) => {
        let status = 0;
        await handleCheckResult(Object.assign(Readable.from([JSON.stringify(body)]), { headers: { 'x-network': N }, socket: { remoteAddress: '10.0.0.1' } }) as never,
          { writeHead: (s: number) => { status = s; }, end: () => {} } as never, me.pub);
        return status;
      };
      expect(await post(result(p, all[0]!.pub))).toBe(200);
      expect(await post({})).toBe(400);
      let last = 200;
      for (let i = 0; i < 40; i++) last = await post({});
      expect(last).toBe(429);
    } finally { vi.useRealTimers(); }
  });
});

describe('the shelf of files nobody pays for', () => {
  const PART = 'aa'.repeat(4), salt = 'ab'.repeat(16), free = { personOf: (p: string) => p, humanOf: (p: string) => p, reservedOf: () => 0, paysOn: () => false, freeDay: () => true as boolean | undefined };
  function signedFree(h: Who, owner: Who): string {
    const line = { owner: owner.pub, part: PART, person: owner.pub, number: NOON, filesRoot: 'cd'.repeat(32), bytes: 3 * 1_048_576 };
    acceptLines(N, signLines({ network: N, owner: owner.pub, part: PART, number: NOON, lines: [{ holder: h.pub, filesRoot: line.filesRoot, bytes: line.bytes }] }, p => sign(p, owner.priv)), free, NOON);
    const root = shelfRootOf(shelfLines(N, h.pub, salt, [line]));
    expect(acceptShelf(N, { shelf: signDayShelf({ network: N, day: D, holder: h.pub, root, kind: 'free' }, p => sign(p, h.priv)), salt, lines: [[owner.pub, PART, NOON]] }, free, NOON)).toBe('stored');
    return root.hash;
  }
  beforeEach(() => { clearDayPay(); });

  it('gives each drawn person a second seat that day; its results pay nobody and fail nobody, and are counted beside', async () => {
    const all = await people(8), [h, owner] = all as [Who, Who], by = (p: string) => all.find(a => a.pub === p)!, drawn = ringOf(N, D)!.seatsOf(h.pub, h.pub).map(by);
    const mine = () => seatsFor(N, drawn[0]!.pub, me, NOON).filter(s => s.holder === h.pub).map(s => s.kind);
    expect(mine()).toEqual([undefined]);
    const shelf = signedFree(h, owner);
    expect(mine()).toEqual([undefined, 'free']);
    for (const p of drawn) expect(acceptResult(N, result(p, h.pub, { shelf, kind: 'free' }), NOON)).toBe('stored');
    expect(mine()).toEqual([undefined]);
    expect(dayPassed(N, D, h.pub, shelf, 20)).toBe(false);
    expect(countDay(N, D)).toContain('0 of 0 checked holder(s)');
    expect(acceptResult(N, result(drawn[0]!, h.pub), NOON)).toBe('stored');         // the paid one is another seat
    await dayChecksTick(N, (D + 1) * DAY + DAY / 24);
    expect(said.filter(l => l.includes('free files'))).toEqual([`[Checks] ${N} ${D}: free files of 1 of 1 holder(s) shown, 3.0 of 3.0 MB for other people; the longest shelf had 1 line(s)`]);
    expect(freeShelvesOn(N, D)).toMatchObject([[h.pub, { kept: 3 * 1_048_576, lines: 1, passed: true }]]);
    expect(dayPassed(N, D, h.pub, shelf, 20)).toBe(false);
  });

  it('answered wrong before two people, is not a wrong answer of the day; one person\'s word shows nothing', async () => {
    const all = await people(8), [h, owner] = all as [Who, Who], drawn = ringOf(N, D)!.seatsOf(h.pub, h.pub).map(p => all.find(a => a.pub === p)!);
    const shelf = signedFree(h, owner);
    for (const p of drawn.slice(0, 2)) acceptResult(N, result(p, h.pub, { shelf, kind: 'free', verdict: 'fail', why: 'a piece' }), NOON);
    acceptResult(N, result(drawn[2]!, h.pub, { shelf, kind: 'free' }), NOON);
    expect(dayFailed(N, D, h.pub)).toBe(false);
    await dayChecksTick(N, (D + 1) * DAY + DAY / 24);
    expect(dayFailed(N, D, h.pub)).toBe(false);
    expect(freeShelvesOn(N, D)).toMatchObject([[h.pub, { passed: false }]]);
  });
});

describe('the shelf of empty space', () => {
  const BLOCK = 8 * 1024 ** 2, a = { personOf: (p: string) => p, humanOf: (p: string) => p, reservedOf: () => 0, paysOn: () => false };
  /** `root` over blocks of nothing at all, which no device would make. */
  const ofNothing = (h: Who, n: number) => fillerShelf(h.pub, Array.from({ length: n }, () => '11'.repeat(32)));
  function signedFiller(h: Who, n: number) {
    const shelf = ofNothing(h, n), signed = signDayShelf({ network: N, day: D, holder: h.pub, root: shelf.root, kind: 'filler' }, p => sign(p, h.priv));
    expect(acceptShelf(N, { shelf: signed, salt: 'ab'.repeat(16), lines: [] }, a, NOON)).toBe('stored');
    return shelf;
  }
  const lieOf = async (h: Who, n: number) => {
    const shelf = ofNothing(h, n), place = shelf.place(1, new Uint8Array(32)), [step] = await shelf.prove([{ place, piece: new Uint8Array(1024) }], async () => []);
    const { piece: _, path: __, ...proof } = step!;
    return proof;
  };
  beforeEach(() => { clearDayPay(); });

  it('has a seat of its own each day, fails nobody as a holder of files, and two people\'s word shows it', async () => {
    const all = await people(8), [h] = all as [Who], drawn = ringOf(N, D)!.seatsOf(h.pub, h.pub).map(p => all.find(x => x.pub === p)!), shelf = signedFiller(h, 1_280).root.hash;
    expect(seatsFor(N, drawn[0]!.pub, me, NOON).filter(s => s.holder === h.pub).map(s => s.kind)).toEqual([undefined, 'filler']);
    for (const p of drawn.slice(0, 2)) expect(acceptResult(N, result(p, h.pub, { shelf, kind: 'filler' }), NOON)).toBe('stored');
    expect(dayPassed(N, D, h.pub, shelf, 20)).toBe(false);
    expect(emptyShown(N, a, D).shown.size).toBe(0);
    await dayChecksTick(N, (D + 1) * DAY + DAY / 24);
    expect(said.filter(l => l.includes('empty space'))).toEqual([`[Checks] ${N} ${D}: empty space of 1 of 1 holder(s) shown, 10.0 of 10.0 GB`]);
    expect([D, D + 1, D + 2].map(d => emptyShown(N, a, d).shown.get(h.pub))).toEqual([1_280 * BLOCK, undefined, undefined]);   // or one disk would do for two people in turn
    expect(dayFailed(N, D, h.pub)).toBe(false);
  });

  it('a lie is believed only with its proof, from whoever brings it; the word of two people alone is none', async () => {
    const all = await people(8), [h, honest] = all as [Who, Who], drawn = ringOf(N, D)!.seatsOf(h.pub, h.pub).map(p => all.find(x => x.pub === p)!), shelf = signedFiller(h, 3).root.hash, lied = () => [...emptyShown(N, a, D).lied];
    signedFiller(honest, 3);
    const told = (p: Who, over: Partial<CheckResult> = {}) => result(p, h.pub, { shelf, kind: 'filler', verdict: 'fail', why: 'filler', ...over }), lie = await lieOf(h, 3);
    await lookAtLie(N, told(drawn[0]!), undefined);
    await lookAtLie(N, told(drawn[0]!), { ...lie, block: 'filler000001.' + '22'.repeat(32) });
    await lookAtLie(N, told(drawn[2]!), 'x');
    await lookAtLie(N, told(drawn[0]!, { kind: undefined }), lie);
    await lookAtLie(N, { ...told(drawn[0]!), holder: honest.pub }, lie);
    expect(lied()).toEqual([]);
    await lookAtLie(N, told(drawn[0]!), lie);      // one look for each who tells
    expect(lied()).toEqual([]);
    await lookAtLie(N, told(drawn[1]!), JSON.parse(JSON.stringify(lie)));
    expect(lied()).toEqual([h.pub]);
    expect([emptyShown(N, a, D + 29).lied.size, emptyShown(N, a, D + 30).lied.size]).toEqual([1, 0]);
    // The device is cut off: the lie stays its person's.
    expect([...emptyShown(N, { personOf: () => undefined, humanOf: p => p }, D).lied]).toEqual([h.pub]);
  });

  it('too many lies to look at at once: the result is not taken either, so that it is told again; a second telling is looked at only after a restart', async () => {
    const all = await people(30), ring = ringOf(N, D)!, shelves = new Map(all.map(h => [h.pub, signedFiller(h, 3).root.hash]));
    vi.useFakeTimers({ toFake: ['Date'], now: NOON });
    try {
      const post = async (body: unknown, i: number) => {
        let status = 0;
        await handleCheckResult(Object.assign(Readable.from([JSON.stringify(body)]), { headers: { 'x-network': N }, socket: { remoteAddress: `10.1.0.${i}` } }) as never, { writeHead: (s: number) => { status = s; }, end: () => {} } as never, me.pub);
        return status;
      };
      // A proof that proves nothing costs next to nothing, and waits its turn all the same.
      const tell = (h: Who) => ({ ...result(all.find(x => x.pub === ring.seatsOf(h.pub, h.pub)[0])!, h.pub, { shelf: shelves.get(h.pub)!, kind: 'filler', verdict: 'fail', why: 'filler' }), lie: { no: 1 } });
      const got = await Promise.all(all.slice(0, 25).map((h, i) => post(tell(h), i)));
      expect([got.filter(s => s === 200).length, got.filter(s => s === 503).length]).toEqual([20, 5]);
      await new Promise(done => { setTimeout(done, 50); });
      const late = all[got.indexOf(503)]!, lie = await lieOf(late, 3), again = { ...tell(late), lie };
      expect(await post(again, 40)).toBe(200);
      await vi.waitFor(() => { expect([...emptyShown(N, a, D).lied]).toEqual([late.pub]); }, 10_000);
      expect(await post(again, 41)).toBe(200);
    } finally { vi.useRealTimers(); }
  });

  it('is not taken in the last three hours of a day', () => {
    const h = generateKeyPair(), late = (D + 1) * DAY - DAY / 8 + 1, signed = signDayShelf({ network: N, day: D, holder: h.pub, root: ofNothing(h, 3).root, kind: 'filler' }, p => sign(p, h.priv));
    const post = { shelf: signed, salt: 'ab'.repeat(16), lines: [] };
    expect([acceptShelf(N, post, a, late), acceptShelf(N, post, a, late - 1)]).toEqual(['not-now', 'stored']);
  });
});
