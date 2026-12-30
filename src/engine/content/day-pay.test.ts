import { describe, expect, it } from 'vitest';
import { generateKeyPair, sign } from '../core/keys.js';
import { hashHex, utf8ToBytes } from '../core/hash.js';
import { COLLECT_PERIODS, RATE_FROM, RATE_TO } from './escrow.js';
import { signDayShelf } from './day-check.js';
import { shelfRootOf } from './shelf-root.js';
import {
  addDay, agreedFull, agreedStorers, closedPayload, FULL_FROM_PEOPLE, fullOf, closeMonth, isShelfOf, MAX_LINES, parseLines, parseShelfPost, parseStatement, paySoFar, readyPay, shelfLines, signLines, signStatement, statementToWire,
  type DayStatement, type Devices, type HeldLine, type Month, type MyPay, type PaidHolder, type Storer,
} from './day-pay.js';

const N = 'testnet', keys = Array.from({ length: 8 }, generateKeyPair).sort((a, b) => (a.pub < b.pub ? -1 : 1));
type Key = ReturnType<typeof generateKeyPair>;
const [A, B, H1, H2, H3, R1, R2] = keys as [Key, Key, Key, Key, Key, Key, Key];
const root = (s: string) => hashHex(utf8ToBytes(s)), by = (k: { priv: string }) => (p: string) => sign(p, k.priv);
const holder = (k: { pub: string }, r = root('r'), person = k.pub): PaidHolder => ({ holder: k.pub, person, root: r });
const storer = (k: { pub: string }, fee: bigint, reserved = 100, person = k.pub): Storer => ({ owner: k.pub, person, fee, reserved });
const both = (one: [PaidHolder[], Storer[]], two = one, failed: [string[], string[]] = [[], []]): DayStatement[] => [[R1, one], [R2, two]].map(([r, s], i) => {
  const [holders, storers] = s as typeof one;
  return signStatement({ network: N, day: 5, holders, storers, failed: failed[i]!, full: RATE_TO }, r as Key);   // the highest rate: a day costs all the lock paid for it
});

describe('lines', () => {
  const post = () => signLines({ network: N, owner: A.pub, part: 'aa'.repeat(4), number: 7, lines: [H2, H1].map(h => ({ holder: h.pub, filesRoot: root('f'), bytes: 10 })) }, by(A));
  it('are the owner\'s, for this network, each holder once', () => {
    expect(parseLines(JSON.parse(JSON.stringify(post())), N)).toEqual(post());
    const p = post(), bad: unknown[] = [null, {}, { ...p, number: 8 }, { ...p, owner: B.pub }, { ...p, part: 'bb'.repeat(4) }, { ...p, part: 'a b' }, { ...p, lines: [] }, { ...p, lines: [p.lines[1], p.lines[0]] }, { ...p, lines: [p.lines[0], p.lines[0]] },
      { ...p, lines: [{ ...p.lines[0], bytes: 11 }, p.lines[1]] }, { ...p, sig: p.sig.slice(2) }, { ...p, lines: Array(MAX_LINES + 1).fill(p.lines[0]) }, { ...p, lines: [null] }];
    for (const x of bad) expect(parseLines(x, N)).toBeNull();
    expect(parseLines(p, 'mainnet')).toBeNull();
    expect(parseLines(signLines({ ...p, lines: [{ holder: H1.pub, filesRoot: root('f'), bytes: -1 }] }, by(A)), N)).toBeNull();
  });
});

describe('a shelf', () => {
  const lines: HeldLine[] = [A, B].map((o, i) => ({ owner: o.pub, part: 'aa'.repeat(4), person: o.pub, number: i, filesRoot: root(`f${i}`), bytes: 100 + i }));
  const salt = 'ab'.repeat(16);
  const post = () => ({ shelf: signDayShelf({ network: N, day: 5, holder: H1.pub, root: shelfRootOf(shelfLines(N, H1.pub, salt, lines)) }, by(H1)), salt, lines: lines.map(l => [l.owner, l.part, l.number]) });
  it('has the root a referee makes from its own lines, and from no others', () => {
    const p = parseShelfPost(JSON.parse(JSON.stringify(post())), N, 5)!;
    expect(isShelfOf(p, lines)).toBe(true);
    expect(isShelfOf(p, [...lines].reverse())).toBe(true);
    for (const other of [[], [lines[0]!], [{ ...lines[0]!, bytes: 101 }, lines[1]!], [{ ...lines[0]!, number: 9 }, lines[1]!], [{ ...lines[0]!, filesRoot: root('x') }, lines[1]!],
      [{ ...lines[0]!, person: B.pub }, lines[1]!]]) expect(isShelfOf(p, other)).toBe(false);
  });
  it('shows a checker neither owner nor person, and other names the next day', () => {
    const text = JSON.stringify(shelfLines(N, H1.pub, salt, lines));
    for (const k of [A, B]) expect(text).not.toContain(k.pub);
    expect(shelfLines(N, H1.pub, 'cd'.repeat(16), lines).map(l => l.owner)).not.toEqual(shelfLines(N, H1.pub, salt, lines).map(l => l.owner));
  });
  it('of another day, another signer, or out of order is none', () => {
    const p = post();
    expect(parseShelfPost(p, N, 6)).toBeNull();
    for (const x of [null, { ...p, salt: 'x' }, { ...p, lines: [...p.lines].reverse() }, { ...p, lines: [] }, { ...p, shelf: { ...p.shelf, holder: H2.pub } }]) expect(parseShelfPost(x, N, 5)).toBeNull();
  });
});

describe('a day', () => {
  const lines = (of: Record<string, Array<[string, number]>>) => (h: string) => (of[h] ?? []).map(([owner, bytes]) => ({ owner, bytes }));
  const total = (m: Month) => [...m.values()].reduce((s, x) => s + x.gross + x.back, 0n);

  it('pays each holder for its bytes of ten copies, gives the rest back, and loses nothing', () => {
    const m: Month = new Map();
    addDay(m, both([[holder(H1), holder(H2)], [storer(A, 1000n)]]), lines({ [H1.pub]: [[A.pub, 100]], [H2.pub]: [[A.pub, 50]] }));
    expect([m.get(H1.pub)!.gross, m.get(H2.pub)!.gross, m.get(A.pub)]).toEqual([100n, 50n, { gross: 0n, spent: 150n, back: 850n }]);
    expect(total(m)).toBe(1000n);
  });

  it('pays only whom all referees name with the same person and shelf, and a storer by the least fee', () => {
    const of = lines({ [H1.pub]: [[A.pub, 100]], [H2.pub]: [[A.pub, 100]], [H3.pub]: [[A.pub, 100]] }), m: Month = new Map();
    addDay(m, both([[holder(H1), holder(H2), holder(H3)], [storer(A, 1000n), storer(B, 70n)]], [[holder(H1), holder(H2, root('other')), holder(H3, root('r'), A.pub)], [storer(A, 600n, 200)]]), of);
    expect([...m.keys()].sort()).toEqual([A.pub, H1.pub].sort());
    expect([m.get(H1.pub)!.gross, m.get(A.pub)!.back]).toEqual([30n, 570n]);            // 600 × 100 / (10 × 200)
    expect(agreedStorers(both([[], [storer(A, 5n)]], [[], [storer(A, 5n, 100, B.pub)]]))).toEqual([]);
  });

  it('pays nothing for one\'s own files, on whichever of one\'s devices, nor for an owner with no lock', () => {
    const m: Month = new Map();
    addDay(m, both([[holder(H1, root('r'), A.pub), holder(H2)], [storer(A, 1000n)]]), lines({ [H1.pub]: [[A.pub, 100]], [H2.pub]: [[B.pub, 100]] }));
    expect([...m]).toEqual([[A.pub, { gross: 0n, spent: 0n, back: 1000n }]]);
  });

  it('shares the fee when old and new lines together are more than ten copies: never more than there is', () => {
    const m: Month = new Map(), all = [H1, H2, H3];
    addDay(m, both([all.map(h => holder(h)), [storer(A, 999n)]]), lines(Object.fromEntries(all.map(h => [h.pub, [[A.pub, 1000]]]))));
    expect(all.map(h => m.get(h.pub)!.gross)).toEqual([333n, 333n, 333n]);
    expect(total(m)).toBe(999n);
  });

  it('comes to rows: a tenth burned of what was earned beyond what one\'s own storing paid', () => {
    const m: Month = new Map([[A.pub, { gross: 1000n, spent: 400n, back: 5n }], [B.pub, { gross: 100n, spent: 400n, back: 0n }], [H1.pub, { gross: 0n, spent: 9n, back: 0n }]]);
    const { rows, burned } = closeMonth(m);
    expect([...rows]).toEqual([[A.pub, { earned: 940n, back: 5n }], [B.pub, { earned: 100n, back: 0n }]]);
    expect(burned).toBe(60n);
    expect(closedPayload(N, 3, rows)).not.toBe(closedPayload(N, 3, new Map([...rows].slice(1))));
    expect(closedPayload(N, 3, rows)).not.toBe(closedPayload(N, 4, rows));
  });
});

describe('how full the network is', () => {
  const GiB = 1024 ** 3, people = (n: number, kept: number, offered: number, from = 0) => Array.from({ length: n }, (_, i) => ({ person: `p${from + i}`, kept: kept * GiB, offered: offered * GiB }));
  it('is how full the person in the middle is; below twenty people nobody can say', () => {
    expect([fullOf([]), fullOf(people(FULL_FROM_PEOPLE - 1, 9, 10)), fullOf(people(FULL_FROM_PEOPLE, 9, 10))]).toEqual([undefined, undefined, 90]);
    expect([fullOf([...people(21, 5, 10), ...people(10, 10, 10, 21)]), fullOf([...people(19, 5, 10), ...people(10, 10, 10, 21)])]).toEqual([50, 100]);   // by what each keeps
    expect(fullOf(people(20, 12, 10))).toBe(100);
  });
  it('is not moved by offers of space nobody has, by many devices of one person, or by a person who keeps very much', () => {
    const honest = people(40, 9, 10);
    expect(fullOf([...honest, ...people(10, 1, 1e6, 40)])).toBe(90);
    expect(fullOf([...honest, ...Array.from({ length: 500 }, () => ({ person: 'x', kept: 9 * GiB, offered: 1e4 * GiB }))])).toBe(90);
    expect(fullOf(Array.from({ length: 500 }, () => ({ person: 'x', kept: GiB, offered: GiB })))).toBeUndefined();
    expect(fullOf([...honest, ...people(1, 1e5, 1e6, 40)])).toBe(90);
  });
  it('counts nobody who keeps nothing, offers nothing or names no number', () => {
    const bad = [[0, 10], [10, 0], [NaN, 10], [10, NaN], [Infinity, 10], [10, Infinity], [-1, 10]].map(([kept, offered], i) => ({ person: `b${i}`, kept: kept!, offered: offered! }));
    expect(fullOf([...people(19, 9, 10), ...bad])).toBeUndefined();
    expect(fullOf([...people(20, 9, 10), ...bad])).toBe(90);
  });
  it('is the least the referees state: one alone keeps the fee down and never raises it', () => {
    const say = (...full: Array<number | undefined>) => agreedFull(full.map(f => ({ ...both([[], []])[0]!, full: f })));
    expect([say(90, 70), say(70, 100, 90), say(90, undefined), say()]).toEqual([70, 70, undefined, undefined]);
  });
  it('is under the referee\'s signature, and a number of hundredths', () => {
    const wire = statementToWire(both([[], []])[0]!) as DayStatement;
    expect(parseStatement(wire, N, [R1.pub])?.full).toBe(RATE_TO);
    for (const full of [undefined, 0, 89, 101, -1, 1.5, '90', null]) expect(parseStatement({ ...wire, full: full as never }, N, [R1.pub])).toBeNull();
    const none = signStatement({ network: N, day: 5, holders: [], storers: [], failed: [] }, R1);
    expect(parseStatement(JSON.parse(JSON.stringify(statementToWire(none))), N, [R1.pub])).toEqual(none);
    expect(parseStatement({ ...statementToWire(none) as DayStatement, full: 90 }, N, [R1.pub])).toBeNull();
  });
  it('sets what a day costs; what the lock paid on top goes back, to the last thousandth', () => {
    for (const [full, cost] of [[undefined, 500n], [RATE_FROM, 500n], [75, 750n], [RATE_TO, 999n], [100, 999n]] as const) {
      const m: Month = new Map(), day = both([[holder(H1)], [storer(A, 999n)]]).map(s => ({ ...s, full }));
      addDay(m, day, () => [{ owner: A.pub, bytes: 100 }]);
      const paid = m.get(H1.pub)!.gross;
      expect(paid).toBe(cost / 10n);
      expect(m.get(A.pub)).toEqual({ gross: 0n, spent: paid, back: 999n - paid });
    }
  });
});

describe('a device shown not to have what it signed for', () => {
  const lines = () => [{ owner: A.pub, bytes: 100 }];
  /** H1 and H2 are one person's; H1 passes some days, and fails on `n`, as both or only one of the referees saw. */
  const month = (n: number, seenBy = 2) => {
    const m: Month = new Map(), d: Devices = new Map();
    for (let i = 0; i < 10; i++) addDay(m, both([[holder(H1, root('r'), B.pub), holder(H2, root('r'), B.pub)], [storer(A, 1000n)]]), lines, d);
    for (let i = 0; i < n; i++) addDay(m, both([[holder(H2, root('r'), B.pub)], [storer(A, 1000n)]], undefined, [[H1.pub], seenBy === 2 ? [H1.pub] : []]), lines, d);
    return closeMonth(m, d);
  };
  it('on seven days of a period loses what that device earned in it: burned, not given back', () => {
    const [six, seven] = [month(6), month(7)];
    expect([six.rows.get(B.pub)!.earned, seven.rows.get(B.pub)!.earned]).toEqual([(2600n * 9n) / 10n, (1700n * 9n) / 10n]);
    expect(seven.rows.get(A.pub)!.back).toBe(six.rows.get(A.pub)!.back + 900n);          // the seventh day's fee, and no more
    expect(seven.burned).toBe(1000n + 170n);
  });
  it('to one referee alone loses nothing, nor does one that all of them would pay that day', () => {
    expect(month(9, 1).rows.get(B.pub)!.earned).toBe((2900n * 9n) / 10n);
    const m: Month = new Map(), d: Devices = new Map();
    for (let i = 0; i < 8; i++) addDay(m, both([[holder(H1)], [storer(A, 1000n)]], undefined, [[H1.pub], [H1.pub]]), lines, d);
    expect(closeMonth(m, d).rows.get(H1.pub)!.earned).toBe(720n);
  });
  it('is under the referee\'s signature, each once and in order', () => {
    const [s] = both([[], []], undefined, [[H2.pub, H1.pub], []]), wire = statementToWire(s!) as DayStatement;
    expect(parseStatement(wire, N, [R1.pub])).toEqual(s);
    for (const failed of [undefined, [], [H1.pub], [H2.pub, H1.pub], [H1.pub, H1.pub], ['x']]) expect(parseStatement({ ...wire, failed }, N, [R1.pub])).toBeNull();
  });
});

describe('what a person can collect', () => {
  type Pay = NonNullable<MyPay['pay']>;
  const said = (closed: Pay['closed'], open: Pay['open'] = []): MyPay => ({ held: [], given: [], pay: { closed, open } });
  it('is what the referee that knows least has, after what was collected, not expired, and nothing past a period still open', () => {
    const rows: Pay['closed'] = [[100 - COLLECT_PERIODS - 1, '1', '0'], [88, '10', '1'], [90, '100', '0'], [98, '1000', '0']];
    expect(readyPay([said(rows), said(rows)], 0, 100)).toEqual({ amount: 1111n, oldest: 88 });
    expect(readyPay([said(rows)], 88, 100)).toEqual({ amount: 1100n, oldest: 90 });
    expect(readyPay([said(rows), said(rows.slice(0, 3))], 88, 100)).toEqual({ amount: 100n, oldest: 90 });
    expect(readyPay([said(rows, [[97, 29, '5', '0', '0'], [100, 3, '5', '0', '0']])], 88, 100)).toEqual({ amount: 100n, oldest: 90 });
    expect(readyPay([said(rows), said([])], 0, 100)).toBeUndefined();
    expect(readyPay([said(rows), { held: [], given: [] }], 0, 100)).toBeUndefined();
    expect([readyPay([said(rows)], 98, 100), readyPay([], 0, 100)]).toEqual([undefined, undefined]);
  });
  it('and so far: as if every open period ended now, its burn taken off', () => {
    const a = said([], [[99, 30, '1000', '0', '0'], [100, 3, '1000', '400', '7']]), b = said([], [[100, 2, '1000', '400', '7']]);
    expect(paySoFar([a], 100)).toEqual({ days: 3, amount: 900n + 947n });
    expect(paySoFar([a, b], 100)).toEqual({ days: 2, amount: 947n });
    expect([paySoFar([], 100), paySoFar([said([])], 100)]).toEqual([undefined, { days: 0, amount: 0n }]);
  });
});

describe('a statement', () => {
  it('is a referee\'s own, in one form', () => {
    const [s] = both([[holder(H1), holder(H2)], [storer(A, 10n ** 20n)]]) as [DayStatement], wire = () => JSON.parse(JSON.stringify(statementToWire(s))) as Record<string, unknown>, refs = [R1.pub, R2.pub];
    expect(parseStatement(wire(), N, refs)).toEqual(s);
    for (const over of [{ day: 6 }, { referee: R2.pub }, { referee: H1.pub }, { holders: [] }, { holders: [...s.holders].reverse() }, { storers: [{ ...storer(A, 1n), fee: '1' }] }, { storers: [{ ...storer(A, 1n), fee: '01' }] }, { storers: null }]) {
      expect(parseStatement({ ...wire(), ...over }, N, refs)).toBeNull();
    }
    expect(parseStatement(wire(), 'mainnet', refs)).toBeNull();
    expect(parseStatement(null, N, refs)).toBeNull();
  });
});
