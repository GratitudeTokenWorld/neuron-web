import './test-data-dir.js';
import './test-peer.js';
import { randomBytes } from 'crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { encodeWalk, numberOfWalk, ownAskPayload, signAnswer, signDayShelf } from '../src/engine/content/day-check.js';
import { lineOnShelf, onShelf, signLines, type HeldLine } from '../src/engine/content/day-pay.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { fillerShelf } from '../src/engine/content/filler.js';
import { pathInGroups, pieceGroups, rootOfGroups, Shelf, type WalkStep } from '../src/engine/content/shelf-root.js';
import { acceptLines, acceptShelf, clearDayPay } from './day-pay.js';
import { answerOwn, askOwn, clearOwnChecks, LATE_DAYS, loadOwnChecks, ownFailed, ownPassed, proveOwn } from './own-checks.js';
import { dayFailed, dayPassed } from './day-checks.js';

/** A holder with one real block, checked by a relay as in a network of fewer than 20 people. */
const PART = 'aa'.repeat(4), N = 'testnet', DAY = STORAGE_EPOCH_MS, D = 20_000, NOON = D * DAY + DAY / 2;
const relay = generateKeyPair(), owner = generateKeyPair(), h = generateKeyPair(), archive = { personOf: (p: string) => p, humanOf: (p: string) => p, reservedOf: () => 1e9, paysOn: () => true };
const block = new Uint8Array(randomBytes(300_000)), groups = pieceGroups(block), salt = 'ab'.repeat(16);
let shelf: Shelf, signed: ReturnType<typeof signDayShelf>, random: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  clearDayPay(); clearOwnChecks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  random = vi.spyOn(Date, 'now').mockReturnValue(NOON);
  const blocks = [{ cid: 'realname', name: 'hidden', size: block.length, pieces: rootOfGroups(groups) }];
  const line = { person: onShelf(salt, owner.pub), ...lineOnShelf(N, h.pub, salt, { owner: owner.pub, part: PART, number: NOON }), blocks };
  shelf = new Shelf([line]);
  const held: HeldLine = { owner: owner.pub, part: PART, person: owner.pub, number: NOON, filesRoot: shelf.lines[0]!.filesRoot, bytes: block.length };
  expect(acceptLines(N, signLines({ network: N, owner: owner.pub, part: PART, number: NOON, lines: [{ holder: h.pub, filesRoot: held.filesRoot, bytes: held.bytes }] }, p => sign(p, owner.priv)), archive, NOON)).toBe('stored');
  signed = signDayShelf({ network: N, day: D, holder: h.pub, root: shelf.root }, p => sign(p, h.priv));
  expect(acceptShelf(N, { shelf: signed, salt, lines: [[owner.pub, PART, NOON]] }, archive, NOON)).toBe('stored');
});
afterEach(() => { random.mockRestore(); vi.restoreAllMocks(); });

const ask = (now: number, by = h, few = true) => askOwn(N, { holder: h.pub, ts: now, sig: sign(ownAskPayload(N, relay.pub, h.pub, now), by.priv) }, relay, few, now);
/** Asks through the day until the number comes. */
async function number(): Promise<{ pi: string; at: number }> {
  for (let at = NOON; ; at += DAY / 48) { const a = await ask(at); if ('pi' in a) return { pi: a.pi, at }; expect(a).toEqual({ wait: true }); }
}
const read = async (_: string, start: number, end: number) => block.slice(start, end);
async function walk(pi: string, from = read) {
  const number = numberOfWalk(signed, relay.pub, pi)!, w = (await shelf.walk(number, from))!;
  const steps = await shelf.prove(w.read, async (_, i) => pathInGroups(groups, i, block.slice(Math.floor(i / 64) * 65536, Math.floor(i / 64) * 65536 + 65536)));
  return { hash: w.hash, answer: { holder: h.pub, hash: w.hash, sig: signAnswer(signed, number, w.hash, p => sign(p, h.priv)) }, steps };
}

describe('the relay checks by itself while there are few people', () => {
  it('the number comes at a moment of the day it does not tell, once; the hash and the proof make the pass', async () => {
    const { pi, at } = await number(), w = await walk(pi);
    expect(await ask(at + 1)).toEqual({ over: true });
    const got = answerOwn(N, w.answer, NOON + 2_400);        // sent at `Date.now()`, which stands at noon here
    if (dayOf(at) === D && 'token' in got) {
      expect(answerOwn(N, w.answer, NOON + 2_400)).toEqual({ refused: 'no number is out' });
      expect(await proveOwn(N, h.pub, 'x', encodeWalk(w.steps), NOON + 3_000)).toEqual({ refused: 'no walk to prove' });
      expect(await proveOwn(N, h.pub, got.token, encodeWalk(w.steps), NOON + 3_000)).toEqual({ passed: true });
    } else throw new Error('no token');
    expect(ownPassed(N, D, h.pub)).toBe(shelf.root.hash);
    expect([dayPassed(N, D, h.pub, shelf.root.hash, 19), dayPassed(N, D, h.pub, 'cd'.repeat(32), 19), dayPassed(N, D, h.pub, shelf.root.hash, 20), dayPassed(N, D + 1, h.pub, shelf.root.hash, 19)]).toEqual([true, false, true, false]);   // the twentieth person of the evening takes nobody's pass
  });

  it('late, or over other bytes, or with another\'s signature, is no pass; and there is no second try', async () => {
    const { pi, at } = await number(), w = await walk(pi);
    expect(answerOwn(N, { ...w.answer, sig: '00'.repeat(64) }, NOON + 100)).toEqual({ refused: 'malformed' });
    expect(answerOwn(N, w.answer, NOON + 2_501)).toEqual({ refused: 'too late' });
    expect(answerOwn(N, w.answer, NOON + 100)).toEqual({ refused: 'no number is out' });
    expect(await ask(at + 1)).toEqual({ over: true });
    expect(ownPassed(N, D, h.pub)).toBeUndefined();
  });

  it('what a holder signed for one relay is no question to another, and a pass is there for as long as a link may be down', async () => {
    const other = generateKeyPair();
    expect(await askOwn(N, { holder: h.pub, ts: NOON, sig: sign(ownAskPayload(N, other.pub, h.pub, NOON), h.priv) }, relay, true, NOON)).toEqual({ refused: 'malformed' });
    const { pi } = await number(), w = await walk(pi), got = answerOwn(N, w.answer, NOON + 100) as { token: string };
    await proveOwn(N, h.pub, got.token, encodeWalk(w.steps), NOON + 200);
    for (const [later, there] of [[LATE_DAYS, true], [LATE_DAYS + 1, false]] as const) {
      const at = NOON + later * DAY, next = signDayShelf({ network: N, day: D + later, holder: h.pub, root: shelf.root }, p => sign(p, h.priv));
      expect(acceptShelf(N, { shelf: next, salt, lines: [[owner.pub, PART, NOON]] }, archive, at)).toBe('stored');
      expect(await ask(at)).toEqual({ wait: true });
      expect(ownPassed(N, D, h.pub) === shelf.root.hash).toBe(there);
    }
  });

  it('a holder that lacks the bytes can answer, but not prove', async () => {
    const { pi } = await number(), w = await walk(pi, async (_, s, e) => new Uint8Array(e - s)), got = answerOwn(N, w.answer, NOON + 100) as { token: string };
    expect(await proveOwn(N, h.pub, got.token, encodeWalk(w.steps), NOON + 200)).toEqual({ passed: false });
    expect(await proveOwn(N, h.pub, got.token, encodeWalk(w.steps as WalkStep[]), NOON + 300)).toEqual({ refused: 'no walk to prove' });
    expect(ownPassed(N, D, h.pub)).toBeUndefined();
  });

  it('a restart gives no second number', async () => {
    const { at } = await number();
    vi.resetModules();
    const again = await import('./own-checks.js'), pay = await import('./day-pay.js');
    await again.loadOwnChecks(); pay.acceptLines(N, null, archive);
    clearOwnChecks(); await loadOwnChecks();
    expect(await ask(at + 1)).toEqual({ over: true });
  });

  it('only the holder itself is answered, only while there are few, and only with a shelf', async () => {
    expect(await ask(NOON, owner)).toEqual({ refused: 'malformed' });
    expect(await ask(NOON, h, false)).toEqual({ refused: 'people are drawn' });
    clearDayPay();
    expect(await ask(NOON)).toEqual({ refused: 'no shelf of today' });
    expect(await askOwn(N, null, relay, true, NOON)).toEqual({ refused: 'malformed' });
  });
});
const dayOf = (t: number) => Math.floor(t / DAY);

describe('the shelf of empty space', () => {
  const lay = (by = h): void => {
    const signed = signDayShelf({ network: N, day: D, holder: by.pub, root: fillerShelf(by.pub, ['11'.repeat(32)]).root, kind: 'filler' }, p => sign(p, by.priv));
    expect(acceptShelf(N, { shelf: signed, salt, lines: [] }, archive, NOON)).toBe('stored');
  };
  const askFiller = (now: number, by = h) => askOwn(N, { holder: by.pub, ts: now, kind: 'filler', sig: sign(ownAskPayload(N, relay.pub, by.pub, now, 'filler'), by.priv) }, relay, true, now);

  it('is checked when the relay says: who first asks at the end of the day is not checked at all', async () => {
    lay();
    expect(await askFiller((D + 1) * DAY - DAY / 8 + 1)).toEqual({ over: true });
    expect(await askFiller((D + 1) * DAY - DAY / 8)).toEqual({ wait: true });
  });

  it('who stays away at the moment drawn has missed the day; for files others pay for, they may still come', async () => {
    const all = Array.from({ length: 20 }, () => generateKeyPair()), late = (D + 1) * DAY - 1_000, got: string[] = [];
    for (const by of all) { lay(by); await askFiller(NOON, by); }
    await ask(NOON);
    for (const by of all) got.push(Object.keys(await askFiller(late, by))[0]!);
    // Drawn from eleven hours; only who was drawn for the last twelve minutes of them is still in time.
    expect(got.filter(k => k === 'over').length).toBeGreaterThan(10);
    expect(await ask(late)).toMatchObject({ checker: relay.pub });
    // And who asks every half hour always gets it.
    clearOwnChecks();
    for (const by of all.slice(0, 5)) {
      let last: object = {};
      for (let at = NOON; at < (D + 1) * DAY && !('pi' in last); at += DAY / 48) { last = await askFiller(at, by); expect(last).not.toHaveProperty('over'); }
      expect(last).toHaveProperty('pi');
    }
  });
});

describe('the shelf of files nobody pays for', () => {
  it('has a walk of its own, on its own day, beside the paid one; passing it is no pass of the day, and failing it costs nothing', async () => {
    const other = generateKeyPair(), unpaid = { ...archive, paysOn: (o: string) => o === owner.pub, freeDay: () => true };
    const blocks = [{ cid: 'realname', name: 'hidden', size: block.length, pieces: rootOfGroups(groups) }];
    const mine = new Shelf([{ person: onShelf(salt, other.pub), ...lineOnShelf(N, h.pub, salt, { owner: other.pub, part: PART, number: NOON }), blocks }]);
    expect(acceptLines(N, signLines({ network: N, owner: other.pub, part: PART, number: NOON, lines: [{ holder: h.pub, filesRoot: mine.lines[0]!.filesRoot, bytes: block.length }] }, p => sign(p, other.priv)), unpaid, NOON)).toBe('stored');
    const free = signDayShelf({ network: N, day: D, holder: h.pub, root: mine.root, kind: 'free' }, p => sign(p, h.priv));
    expect(acceptShelf(N, { shelf: free, salt, lines: [[other.pub, PART, NOON]] }, unpaid, NOON)).toBe('stored');

    const askFree = (now: number, signed: 'free' | 'paid' = 'free') => askOwn(N, { holder: h.pub, ts: now, kind: 'free', sig: sign(ownAskPayload(N, relay.pub, h.pub, now, signed === 'free' ? signed : undefined), h.priv) }, relay, true, now);
    expect(await askFree(NOON, 'paid')).toEqual({ refused: 'malformed' });
    const given = async (from: (at: number) => ReturnType<typeof askFree>) => { for (let at = NOON; at < (D + 1) * DAY; at += DAY / 48) { const a = await from(at); if ('pi' in a) return a.pi; } throw new Error('no number'); };
    const pi = await given(askFree);
    const number = numberOfWalk(free, relay.pub, pi)!, w = (await mine.walk(number, read))!;
    const steps = await mine.prove(w.read, async (_, i) => pathInGroups(groups, i, block.slice(Math.floor(i / 64) * 65536, Math.floor(i / 64) * 65536 + 65536)));
    const answer = { holder: h.pub, hash: w.hash, sig: signAnswer(free, number, w.hash, p => sign(p, h.priv)) };
    expect(answerOwn(N, answer, NOON + 100)).toEqual({ refused: 'no number is out' });       // for the paid one
    const got = answerOwn(N, { ...answer, kind: 'free' }, NOON + 100) as { token: string };
    expect(await proveOwn(N, h.pub, got.token, encodeWalk(steps), NOON + 200)).toEqual({ passed: true });
    expect([ownPassed(N, D, h.pub, 'free'), ownPassed(N, D, h.pub)]).toEqual([mine.root.hash, undefined]);
    expect(dayPassed(N, D, h.pub, mine.root.hash, 5)).toBe(false);

    // The paid one is still open, and is walked as ever.
    const paid = await given(ask), p = await walk(paid), t = answerOwn(N, p.answer, NOON + 100) as { token: string };
    expect(await proveOwn(N, h.pub, t.token, encodeWalk(steps), NOON + 200)).toEqual({ passed: false });
    expect([ownFailed(N, D, h.pub), ownPassed(N, D, h.pub, 'free')]).toEqual([true, mine.root.hash]);
  });

  it('answered wrong, it is no wrong answer of the day', async () => {
    const unpaid = { ...archive, paysOn: () => false, freeDay: () => true };
    const free = signDayShelf({ network: N, day: D, holder: h.pub, root: shelf.root, kind: 'free' }, p => sign(p, h.priv));
    expect(acceptShelf(N, { shelf: free, salt, lines: [[owner.pub, PART, NOON]] }, unpaid, NOON)).toBe('stored');
    let pi = '';
    for (let at = NOON; !pi; at += DAY / 48) { const a = await askOwn(N, { holder: h.pub, ts: at, kind: 'free', sig: sign(ownAskPayload(N, relay.pub, h.pub, at, 'free'), h.priv) }, relay, true, at); if ('pi' in a) pi = a.pi; }
    const number = numberOfWalk(free, relay.pub, pi)!, w = (await shelf.walk(number, async (_, a, b) => new Uint8Array(b - a)))!;
    const steps = await shelf.prove(w.read, async (_, i) => pathInGroups(groups, i, block.slice(Math.floor(i / 64) * 65536, Math.floor(i / 64) * 65536 + 65536)));
    const got = answerOwn(N, { holder: h.pub, kind: 'free', hash: w.hash, sig: signAnswer(free, number, w.hash, p => sign(p, h.priv)) }, NOON + 100) as { token: string };
    expect(await proveOwn(N, h.pub, got.token, encodeWalk(steps), NOON + 200)).toEqual({ passed: false });
    expect([ownPassed(N, D, h.pub, 'free'), ownFailed(N, D, h.pub), dayFailed(N, D, h.pub)]).toEqual([undefined, false, false]);
  });
});
