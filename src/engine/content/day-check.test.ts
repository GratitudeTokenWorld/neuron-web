import { describe, expect, it } from 'vitest';
import { generateKeyPair, sign } from '../core/keys.js';
import { answerError, decodeWalk, encodeWalk, giveNumber, MAX_WALK_BYTES, numberOfWalk, ownAskPayload, parseDayShelf, parseResult, parseSeat, signAnswer, signDayShelf, signResult, signSeat } from './day-check.js';
import { filesTree, PIECE, piecePath, piecesRoot, Shelf, walkError, WALK_STEPS } from './shelf-root.js';

const N = 'testnet', holder = generateKeyPair(), checker = generateKeyPair(), referee = generateKeyPair(), DAY = 20_000;
const by = (k: { priv: string }) => (p: string) => sign(p, k.priv);
const bytes = new Uint8Array(30 * PIECE + 77).map((_, i) => (i * 13 + (i >> 9)) & 255);
const blocks = [{ cid: 'a1', size: bytes.length, pieces: piecesRoot(bytes) }];
const shelf = new Shelf([{ person: 'p1', owner: 'o1', commit: '0'.repeat(64), blocks }]);
const signed = signDayShelf({ network: N, day: DAY, holder: holder.pub, root: shelf.root }, by(holder));

describe('what is signed for a drawn check', () => {
  it('a seat is good only as its referee signed it', () => {
    const s = signSeat({ network: N, day: DAY, holder: holder.pub, checker: checker.pub, person: checker.pub }, referee), refs = new Set([referee.pub]);
    expect(parseSeat({ ...s, extra: 1 }, N, refs)).toEqual(s);
    for (const bad of [null, 5, {}, { ...s, day: DAY + 1 }, { ...s, day: 1.5 }, { ...s, holder: checker.pub }, { ...s, checker: holder.pub }, { ...s, person: holder.pub }, { ...s, network: 'mainnet' }, { ...s, sig: 5 }]) {
      expect(parseSeat(bad, N, refs)).toBeNull();
    }
    expect(parseSeat(s, N, new Set([holder.pub]))).toBeNull();
    expect(parseSeat(s, 'mainnet', refs)).toBeNull();
  });

  it('a shelf likewise, of the holder and day asked for', () => {
    expect(parseDayShelf(structuredClone(signed), N, DAY, holder.pub)).toEqual(signed);
    expect(parseDayShelf(signed, N, DAY + 1, holder.pub)).toBeNull();
    expect(parseDayShelf(signed, N, DAY, checker.pub)).toBeNull();
    for (const root of [undefined, { ...signed.root, bytes: 1 }, { ...signed.root, people: 0 }, { ...signed.root, hash: 'x' }]) expect(parseDayShelf({ ...signed, root }, N, DAY, holder.pub)).toBeNull();
  });

  it('there is one number for a shelf and checker, nobody else can make it, and another shelf has another', () => {
    const pi = giveNumber(signed, checker.priv), number = numberOfWalk(signed, checker.pub, pi);
    expect(number).toMatch(/^[0-9a-f]{64,}$/);
    expect(giveNumber(signed, checker.priv)).toBe(pi);
    expect(numberOfWalk(signed, holder.pub, pi)).toBeNull();
    for (const bad of [undefined, 5, '', 'zz', 'a'.repeat(1000), pi.slice(2)]) expect(numberOfWalk(signed, checker.pub, bad)).toBeNull();
    const next = signDayShelf({ network: N, day: DAY + 1, holder: holder.pub, root: shelf.root }, by(holder));
    expect(numberOfWalk(next, checker.pub, pi)).toBeNull();
  });

  it('a result: only the checker\'s own words, and only plain ones', () => {
    const r = signResult({ network: N, day: DAY, holder: holder.pub, checker: checker.pub, verdict: 'pass', shelf: shelf.root.hash, ms: 40, bytes: 5, why: '' }, by(checker));
    expect(parseResult({ ...r, more: 'x' }, N)).toEqual(r);
    for (const bad of [null, { ...r, verdict: 'fail' }, { ...r, verdict: 'x' }, { ...r, ms: -1 }, { ...r, ms: 41 }, { ...r, holder: checker.pub }]) expect(parseResult(bad, N)).toBeNull();
    expect(parseResult(signResult({ ...r, why: 'a line\nof its own' }, by(checker)), N)).toBeNull();
  });
});

describe('a walk on the wire', () => {
  it('comes out as it went in and proves itself; bent anywhere it does not', async () => {
    const number = numberOfWalk(signed, checker.pub, giveNumber(signed, checker.priv))!;
    const walked = (await shelf.walk(number, async (_, a, b) => bytes.slice(a, b)))!;
    const sig = signAnswer(signed, number, walked.hash, by(holder));
    expect(answerError(signed, number, walked.hash, sig)).toBe(false);
    for (const [n, h, s] of [[number, 'ab'.repeat(32), sig], ['ab', walked.hash, sig], [number, walked.hash, 'ab'.repeat(64)], [number, 5, sig]] as const) expect(answerError(signed, n, h, s)).toBe(true);

    const wire = encodeWalk(await shelf.prove(walked.read, async (_, i) => piecePath(bytes, i)));
    expect(wire.length).toBeLessThan(MAX_WALK_BYTES);
    expect(walkError(shelf.root, number, walked.hash, decodeWalk(wire)!)).toBeNull();
    const bent = wire.slice(); bent[wire.length - 5]! ^= 1;
    expect(walkError(shelf.root, number, walked.hash, decodeWalk(bent)!)).toMatch(/step/);
    for (const cut of [new Uint8Array(3), wire.slice(0, 200), wire.slice(0, -1), new Uint8Array([...wire, 0]), new Uint8Array(MAX_WALK_BYTES + 1)]) expect(decodeWalk(cut)).toBeNull();
    const text = (x: unknown) => { const t = new TextEncoder().encode(JSON.stringify(x)), out = new Uint8Array(4 + t.length); new DataView(out.buffer).setUint32(0, t.length); out.set(t, 4); return out; };
    for (const x of [null, 5, [], Array(WALK_STEPS).fill(null), Array(WALK_STEPS).fill({ piece: -1 }), Array(WALK_STEPS).fill({ piece: 1e9 })]) expect(decodeWalk(text(x))).toBeNull();
    expect(walkError(shelf.root, number, walked.hash, decodeWalk(text(Array(WALK_STEPS).fill({ piece: 0 })))!)).toMatch(/malformed/);
    expect(filesTree(blocks).root.sum).toBe(bytes.length);
  });
});

describe('the shelf of files nobody pays for', () => {
  const holder = generateKeyPair(), referee = generateKeyPair(), checker = generateKeyPair(), root = { hash: 'ab'.repeat(32), people: 2, bytes: 5_000 };
  const made = (kind?: 'free' | 'filler') => signDayShelf({ network: 'testnet', day: 7, holder: holder.pub, root, ...(kind ? { kind } : {}) }, p => sign(p, holder.priv));

  it('cannot pass for the paid one, nor the paid one for it: a seat, a shelf, its number, a result', () => {
    const paid = made(), free = made('free'), parse = (s: unknown) => parseDayShelf(s, 'testnet', 7, holder.pub);
    expect([parse(paid), parse(free)]).toEqual([paid, free]);
    expect([parse({ ...free, kind: undefined }), parse({ ...paid, kind: 'free' }), parse({ ...free, kind: 'yes' }), parse({ ...free, kind: 'filler' })]).toEqual([null, null, null, null]);
    expect(numberOfWalk(free, checker.pub, giveNumber(paid, checker.priv))).toBeNull();

    const seat = signSeat({ network: 'testnet', day: 7, holder: holder.pub, checker: checker.pub, person: checker.pub, kind: 'free' }, referee), known = new Set([referee.pub]);
    expect(parseSeat(seat, 'testnet', known)).toEqual(seat);
    expect(parseSeat({ ...seat, kind: undefined }, 'testnet', known)).toBeNull();

    const result = signResult({ network: 'testnet', day: 7, holder: holder.pub, checker: checker.pub, verdict: 'pass', shelf: root.hash, ms: 1, bytes: 5, why: '', kind: 'free' }, p => sign(p, checker.priv));
    expect(parseResult(result, 'testnet')).toEqual(result);
    expect(parseResult({ ...result, kind: undefined }, 'testnet')).toBeNull();
    expect(ownAskPayload('testnet', referee.pub, holder.pub, 1, 'free')).not.toBe(ownAskPayload('testnet', referee.pub, holder.pub, 1));
  });
});
