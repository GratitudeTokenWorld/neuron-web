import './test-data-dir.js';
import { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkMePayload } from '../src/engine/content/checker-draw.js';
import { signDayShelf, signResult, type CheckResult } from '../src/engine/content/day-check.js';
import { shelfLines, signLines } from '../src/engine/content/day-pay.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { shelfRootOf } from '../src/engine/content/shelf-root.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { postCheckResult } from '../src/network/account-resolver.js';
import { attendanceTick, clearAttendance, loadAttendance, noteHeard, ringOf, saveAttendance } from './attendance.js';
import { acceptResult, clearDayChecks, dayFailed, dayPassed, handleCheckResult, loadDayChecks, saveDayChecks } from './day-checks.js';
import { mayCloseYesterday, setStartedAt } from './day-over.js';
import { acceptLines, acceptShelf, clearDayPay, closeDayPay, handleDayPay, loadDayPay, setOwnKey, shownNow, type Archive } from './day-pay.js';
import { dayOverTick } from './day-pay-archive.js';
import { archiveEngineBlock, clearEngineBlocks, setOpenAdmissionPolicy } from './engine-blocks.js';
import { clearGives, type GivesDeps } from './gives.js';
import { testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { TestChain } from './test-chains.js';

const N = 'testnet', D = 20_010, DAY = STORAGE_EPOCH_MS, HOUR = DAY / 24, MINUTE = HOUR / 60, NEXT = (D + 1) * DAY, KEPT = 5_000_000, PART = 'aa'.repeat(4);
type Who = ReturnType<typeof generateKeyPair>;
const archive: Archive = { personOf: p => p, humanOf: p => p, reservedOf: () => 20 * 1024 ** 3, paysOn: () => true };
let me: Who, all: Who[], holder: Who, root: string;

const result = (by: Who, over: Partial<CheckResult> = {}) =>
  signResult({ network: N, day: D, holder: holder.pub, checker: by.pub, verdict: 'pass', shelf: root, ms: 30, bytes: KEPT, why: '', ...over }, p => sign(p, by.priv));
const attend = (now: number) => attendanceTick(N, { me, referees: [me.pub], persons: p => [p], ask: async () => [], now });
const drawn = () => ringOf(N, D)!.seatsOf(holder.pub, holder.pub).map(p => all.find(a => a.pub === p)!);
/** What the relay does each minute with the day that is over. */
async function minute(now: number, gives: Partial<GivesDeps> = {}): Promise<void> {
  await dayOverTick(N, { ...archive, me, referees: [me.pub], passed: (day, h, r) => dayPassed(N, day, h, r, all.length), failed: (day, h) => dayFailed(N, day, h), there: () => true, storers: () => [], small: () => [], ask: async () => [] },
    { offers: () => [{ person: holder.pub, bytes: 20 * 1024 ** 3, heard: true }], shown: () => ({ shown: new Map(), lied: new Set() }), full: () => undefined, ...gives }, now);
}
/** Whom this relay's signed statement of the day names, as the other relays are shown it; undefined: it has signed none. */
function stated(): string[] | undefined {
  let body = '';
  handleDayPay({ url: `/day-pay?network=${N}&from=${D}&closed=0`, headers: {}, socket: { remoteAddress: '127.0.0.1' } } as never, { writeHead: () => {}, end: (b: string) => { body = b; } } as never);
  return (JSON.parse(body) as { statements: Array<{ day: number; holders: Array<{ holder: string }> }> }).statements.find(s => s.day === D)?.holders.map(h => h.holder);
}
/** The process ends, and another begins on the same disk. */
async function restart(at: number): Promise<void> {
  await saveAttendance(); await saveDayChecks();
  clearAttendance(); clearDayChecks(); closeDayPay();
  await loadAttendance(); await loadDayChecks(); await loadDayPay();
  setStartedAt(at);
}

beforeEach(async () => {
  clearAttendance(); clearDayChecks(); clearEngineBlocks(); clearDayPay(); clearGives(); setStartedAt(0);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  me = generateKeyPair();
  setOwnKey(me.pub);
  setOpenAdmissionPolicy((network) => { const p = testIdentityPolicy(network); return { ...p, trustedAttesters: new Set([...p.trustedAttesters, me.pub]) }; });
  all = Array.from({ length: 20 }, () => { const c = new TestChain((D - 1) * DAY); archiveEngineBlock(encodeBlock(c.blocks[0]!), N); return c.kp; });
  for (const day of [D - 1, D]) {
    for (const p of all) { const sig = sign(checkMePayload(N, day + 1, p.pub), p.priv); for (let s = 0; s < 48; s++) noteHeard(N, p.pub, day * DAY + s * DAY / 48, sig, day * DAY + s * DAY / 48); }
    if (day < D) await attend(D * DAY + 1);
  }
  const owner = all[1]!, at = D * DAY + HOUR, salt = 'ab'.repeat(16), line = { owner: owner.pub, part: PART, person: owner.pub, number: at, filesRoot: 'cd'.repeat(32), bytes: KEPT };
  holder = all[0]!;
  expect(acceptLines(N, signLines({ network: N, owner: owner.pub, part: PART, number: at, lines: [{ holder: holder.pub, filesRoot: line.filesRoot, bytes: KEPT }] }, p => sign(p, owner.priv)), archive, at)).toBe('stored');
  const tree = shelfRootOf(shelfLines(N, holder.pub, salt, [line]));
  root = tree.hash;
  expect(acceptShelf(N, { shelf: signDayShelf({ network: N, day: D, holder: holder.pub, root: tree }, p => sign(p, holder.priv)), salt, lines: [[owner.pub, PART, at]] }, archive, at)).toBe('stored');
  await minute(D * DAY + 2 * HOUR);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); closeDayPay(); });

describe('when a relay may close yesterday', () => {
  it('an hour after midnight when it was up, an hour and a half after a start, and in any case before the next day', () => {
    const may = (started: number, hour: number, after = 0) => { setStartedAt(NEXT + started * HOUR); return mayCloseYesterday(NEXT + hour * HOUR, after); };
    expect([may(-9, 0), may(-9, 0.99), may(-9, 1), may(0.5, 1.99), may(0.5, 2), may(3, 4.49), may(3, 4.5), may(13, 14.49), may(13, 14.5)]).toEqual([false, false, true, false, true, false, true, false, true]);
    expect([may(22, 22.49), may(22, 22.5), may(23.9, 23.9)]).toEqual([false, true, true]);
    // An hour later than the others: never for the day before yesterday, in the first hour of a day.
    expect([may(-9, 0, HOUR), may(-9, 0.99, HOUR), may(-9, 1.99, HOUR), may(-9, 2, HOUR), may(3, 5.49, HOUR), may(3, 5.5, HOUR)]).toEqual([false, false, false, true, false, true]);
    // The clock was set back after the start: it waits, and not for ever.
    expect([may(30, 5), may(30, 22.5)]).toEqual([false, true]);
  });
});

describe('the signed statement of a day', () => {
  it('of a relay that did not restart comes an hour after midnight, as ever', async () => {
    for (const p of drawn().slice(0, 2)) expect(acceptResult(N, result(p), NEXT - HOUR)).toBe('stored');
    await minute(NEXT + HOUR - 1);
    expect(stated()).toBeUndefined();
    await minute(NEXT + HOUR);
    expect(stated()).toEqual([holder.pub]);
  });

  it.each([['at three', 3], ['after noon', 13]])('of one that came back %s waits for the results told again, and names the holder', async (_, h) => {
    const back = NEXT + h * HOUR, by = drawn();
    await restart(back);
    await attend(back + MINUTE);
    for (let m = 1; m < 60; m++) await minute(back + m * MINUTE);
    expect([stated(), shownNow(N, archive, back + HOUR).size]).toEqual([undefined, 0]);
    for (const p of by.slice(0, 2)) expect(acceptResult(N, result(p), back + HOUR)).toBe('stored');
    await minute(back + 1.5 * HOUR - 1);
    expect(stated()).toBeUndefined();
    await minute(back + 1.5 * HOUR);
    expect(stated()).toEqual([holder.pub]);
    expect(shownNow(N, archive, back + 2 * HOUR).get(holder.pub)).toBe(KEPT);     // and what the relay believes of its offer
  });

  it('of one that starts every hour comes before the day ends, with what was told in between', async () => {
    const [a, b] = drawn() as [Who, Who];
    for (let h = 0; h < 23; h++) {
      await restart(NEXT + h * HOUR);
      await attend(NEXT + h * HOUR + MINUTE);
      if (h === 5) expect(acceptResult(N, result(a), NEXT + h * HOUR + 2 * MINUTE)).toBe('stored');
      if (h === 20) expect(acceptResult(N, result(b), NEXT + h * HOUR + 2 * MINUTE)).toBe('stored');
      await minute(NEXT + h * HOUR + 29 * MINUTE);
      expect(stated()).toBeUndefined();
      await minute(NEXT + h * HOUR + 59 * MINUTE);
      expect(stated()).toEqual(h < 22 ? undefined : [holder.pub]);
    }
  });

  it('of one that starts just before midnight, and who gives enough, rest on the same passes though all is done in one minute', async () => {
    for (const p of drawn().slice(0, 2)) expect(acceptResult(N, result(p), NEXT - HOUR)).toBe('stored');
    const back = NEXT + 23.7 * HOUR, read: unknown[] = [];
    await restart(back);
    await minute(back + MINUTE, { shown: (day) => { const shown = shownNow(N, archive, back + MINUTE); read.push([day, [...shown]]); return { shown, lied: new Set() }; } });
    expect(read).toEqual([[D, [[holder.pub, KEPT]]]]);
    expect(stated()).toEqual([holder.pub]);
  });

  it('is not made to name anybody by who uses the wait: not the holder itself, not one friend alone, not a stranger; and nothing changes it later', async () => {
    const back = NEXT + 3 * HOUR, [a, b] = drawn() as [Who, Who], friend = all.find(p => p !== holder && !drawn().includes(p))!;
    await restart(back);
    await attend(back + MINUTE);
    await minute(back + 2 * MINUTE);
    const at = back + HOUR;
    expect([result(holder), result(friend), result(generateKeyPair()), result(a), result(a, { ms: 1 }), { ...result(b), checker: a.pub }].map(r => acceptResult(N, r, at))).toEqual(['not-drawn', 'not-drawn', 'not-drawn', 'stored', 'known', 'malformed']);
    await minute(back + 1.5 * HOUR);
    expect(stated()).toEqual([]);
    expect(acceptResult(N, result(b), back + 2 * HOUR)).toBe('another-day');
    await restart(back + 3 * HOUR);
    await attend(back + 3 * HOUR + MINUTE);
    expect(acceptResult(N, result(b), back + 4 * HOUR)).toBe('another-day');
    await minute(back + 5 * HOUR);
    expect(stated()).toEqual([]);
  });
});

describe('a result told before the relay knows again who was drawn', () => {
  /** `fetch` of a checker's app, to this relay's own handler. */
  function reachable(as = me.pub): number[] {
    const seen: number[] = [];
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      let status = 0, out = '';
      await handleCheckResult(Object.assign(Readable.from([init.body as string]), { headers: init.headers, socket: { remoteAddress: '198.51.100.7' } }) as never,
        { writeHead: (s: number) => { status = s; }, end: (b: string) => { out = b; } } as never, as);
      seen.push(status);
      return new Response(out, { status });
    });
    return seen;
  }

  it('is kept by the checker and told again; once the ring is there "not drawn" is final, and a counted day is over at once', async () => {
    const back = NEXT + 3 * HOUR, [a] = drawn() as [Who], not = all.find(p => p !== holder && !drawn().includes(p))!, seen = reachable(), tell = (r: CheckResult) => postCheckResult(['http://relay'], N, r);
    await restart(back);
    vi.useFakeTimers({ toFake: ['Date'], now: back + MINUTE });
    expect(ringOf(N, D)).toBeUndefined();
    expect([await tell(result(a)), await tell(result(not))]).toEqual([false, false]);
    expect(await tell({ ...result(a), ms: 1 })).toBe(true);                       // no signature of its own: refused for good, ring or not
    await attend(back + MINUTE);
    expect([await tell(result(a)), await tell(result(not))]).toEqual([true, true]);
    expect(seen).toEqual([503, 503, 400, 200, 403]);
    // A relay that lost the ring after it counted has no use for the result: the checker may forget it.
    await minute(back + 2 * HOUR);
    await restart(back + 3 * HOUR);
    vi.setSystemTime(back + 3 * HOUR + MINUTE);
    expect(ringOf(N, D)).toBeUndefined();
    expect(await tell(result(a))).toBe(true);
    expect(seen.at(-1)).toBe(400);
  });

  it('is refused for good where that never comes: by a relay that is no referee, all day long, and by one that was off when the day began', async () => {
    const [a] = drawn() as [Who], other = generateKeyPair(), at = (now: number, who = me.pub, day = D) => acceptResult(N, result(a, { day }), now, who);
    clearAttendance(); clearDayChecks();
    const noReferee = (now: number) => attendanceTick(N, { me: other, referees: [me.pub], persons: p => [p], ask: async () => [], now });
    for (const h of [3, 13, 23, 24.5]) { await noReferee(D * DAY + h * HOUR); expect(at(D * DAY + h * HOUR, other.pub)).toBe('not-drawn'); }
    const seen = reachable(other.pub);
    vi.useFakeTimers({ toFake: ['Date'], now: D * DAY + 3 * HOUR });
    expect(await postCheckResult(['http://relay'], N, result(a))).toBe(true);
    expect(seen).toEqual([403]);
    // A referee that starts today: today's ring is still to come, yesterday's never.
    expect([at(NEXT + HOUR), at(NEXT + HOUR, me.pub, D + 1)]).toEqual(['not-drawn', 'not-yet']);
  });
});
