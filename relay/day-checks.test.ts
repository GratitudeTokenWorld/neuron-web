import './test-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'stream';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { checkMePayload } from '../src/engine/content/checker-draw.js';
import { mySeatsPayload, parseSeat, signResult, type CheckResult } from '../src/engine/content/day-check.js';
import { attendanceTick, clearAttendance, noteHeard, ringOf } from './attendance.js';
import { acceptResult, clearDayChecks, countDay, dayChecksTick, dayPassed, handleCheckResult, handleSeats, loadDayChecks, saveDayChecks, seatsFor } from './day-checks.js';
import { archiveEngineBlock, clearEngineBlocks } from './engine-blocks.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { TestChain } from './test-chains.js';

const N = 'testnet', D = 20_000, DAY = STORAGE_EPOCH_MS, SLOT = DAY / 48, NOON = D * DAY + DAY / 2;
const me = generateKeyPair();
type Who = ReturnType<typeof generateKeyPair>;
let said: string[];
beforeEach(() => {
  clearAttendance(); clearDayChecks(); clearEngineBlocks(); said = [];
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
          { writeHead: (s: number) => { status = s; }, end: () => {} } as never);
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
