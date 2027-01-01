import { describe, expect, it } from 'vitest';
import { generateKeyPair, sign } from '../core/keys.js';
import { STORAGE_EPOCH_MS } from './provider-ledger.js';
import { attendantError, checkMePayload, CheckerRing, DAY_SLOTS, dayInput, dayNumber, dayOf, dayValue, isFreeDay, parseAttendance, signAttendance, slotOf, type Attendance, type Attendant } from './checker-draw.js';

const N = 'testnet', D = 20_000, refs = [generateKeyPair(), generateKeyPair()], pubs = refs.map(r => r.pub);
const device = (person?: string): Attendant => { const k = generateKeyPair(); return { pub: k.pub, person: person ?? k.pub, sig: sign(checkMePayload(N, D, k.pub), k.priv) }; };
const fake = (i: number): Attendant => { const pub = '02' + i.toString(16).padStart(64, '0'); return { pub, person: pub, sig: '0'.repeat(128) }; };
const listsOf = (...ls: Attendance[]) => new Map(ls.map(l => [l.referee, l]));

describe('the list of who was there', () => {
  it('is read back only as its referee signed it, sorted, for this network and day', () => {
    const l = signAttendance(N, D, refs[0]!, [device(), device(), device()]), wire = JSON.parse(JSON.stringify(l)) as Attendance;
    expect(parseAttendance(wire, N, D, pubs)).toEqual(l);
    expect(l.here.map(h => attendantError(N, D, h))).toEqual([false, false, false]);
    expect(attendantError(N, D + 1, l.here[0]!)).toBe(true);
    for (const bad of [null, {}, { ...wire, here: [...wire.here].reverse() }, { ...wire, here: wire.here.slice(1) }, { ...wire, here: [wire.here[0], wire.here[0]] }, { ...wire, referee: pubs[1] },
      { ...wire, here: [null] }, { ...wire, here: 5 }, { ...wire, signature: 'x' }]) expect(parseAttendance(bad, N, D, pubs)).toBeUndefined();
    expect(parseAttendance(wire, 'mainnet', D, pubs)).toBeUndefined();
    expect(parseAttendance(wire, N, D + 1, pubs)).toBeUndefined();
    expect(parseAttendance(wire, N, D, [pubs[1]!])).toBeUndefined();
  });

  it('a day has its parts, on the storage clock', () => {
    expect([dayOf(D * STORAGE_EPOCH_MS), dayOf((D + 1) * STORAGE_EPOCH_MS - 1)]).toEqual([D, D]);
    expect([slotOf(D * STORAGE_EPOCH_MS), slotOf((D + 1) * STORAGE_EPOCH_MS - 1)]).toEqual([0, DAY_SLOTS - 1]);
  });
});

describe('the number of the day', () => {
  const a = signAttendance(N, D, refs[0]!, [device()]), b = signAttendance(N, D, refs[1]!, [device()]), input = dayInput(listsOf(a, b), N, D, pubs)!;
  const values = new Map(refs.map(r => [r.pub, dayValue(r.priv, input)]));

  it('needs every list and every value, and is the same whatever the order', () => {
    const number = dayNumber(input, values, pubs);
    expect(number).toMatch(/^[0-9a-f]{64}$/);
    expect(dayInput(listsOf(b, a), N, D, [...pubs].reverse())).toBe(input);
    expect(dayNumber(input, new Map([...values].reverse()), [...pubs].reverse())).toBe(number);
    expect(dayInput(listsOf(a), N, D, pubs)).toBeUndefined();
    expect(dayInput(listsOf(a, b), N, D + 1, pubs)).toBeUndefined();
    expect(dayInput(new Map(), N, D, [])).toBeUndefined();
    expect(dayNumber(input, new Map([[pubs[0]!, values.get(pubs[0]!)!]]), pubs)).toBeUndefined();
    expect(dayNumber(input, new Map(), [])).toBeUndefined();
  });

  it('no referee can give another value, nor another\'s; another list asks for other values', () => {
    expect(dayValue(refs[0]!.priv, input)).toBe(values.get(pubs[0]!));
    expect(dayNumber(input, new Map([[pubs[0]!, values.get(pubs[1]!)!], [pubs[1]!, values.get(pubs[1]!)!]]), pubs)).toBeUndefined();
    expect(dayNumber(input, new Map([...values, [pubs[0]!, 'zz']]), pubs)).toBeUndefined();
    const other = dayInput(listsOf(signAttendance(N, D, refs[0]!, []), b), N, D, pubs)!;
    expect(other).not.toBe(input);
    expect(dayNumber(other, values, pubs)).toBeUndefined();
  });
});

describe('who checks a holder', () => {
  const list = (from: number, n: number) => ({ network: N, day: D, referee: pubs[0]!, here: Array.from({ length: n }, (_, i) => fake(from + i)), signature: '' });

  it('three different people, never the holder\'s own, the same for everybody who works it out', () => {
    const lists = [list(0, 60), list(30, 60)], ring = new CheckerRing('ab', lists), again = new CheckerRing('ab', [...lists].reverse());
    expect(ring.size).toBe(90);                                       // on one list is enough, and counts once
    for (let i = 0; i < 90; i++) {
      const me = fake(i).pub, seats = ring.seatsOf(me, me);
      expect(new Set(seats).size).toBe(3);
      expect(seats).not.toContain(me);
      expect(again.seatsOf(me, me)).toEqual(seats);
    }
    expect(new CheckerRing('cd', lists).seatsOf('h', 'p')).not.toEqual(ring.seatsOf('h', 'p'));
  });

  it('falls on everybody about as often, and one person\'s servers not on the same three', () => {
    const ring = new CheckerRing('ab', [list(0, 100)]), n = new Map<string, number>();
    for (let i = 0; i < 20_000; i++) for (const s of ring.seatsOf(`server${i}`, 'nobody')) n.set(s, (n.get(s) ?? 0) + 1);
    expect(n.size).toBe(100);
    expect(Math.max(...n.values())).toBeLessThan(20_000 * 3 * 0.06);   // even shares would be 1 %; a ring's gaps differ
  });

  it('one person\'s many devices are one seat, and few people give fewer seats', () => {
    const three = { ...list(0, 0), here: [device('p'), device('p'), device('q')] };
    expect(new CheckerRing('ab', [three]).seatsOf('h', 'q')).toEqual(['p']);
    expect(new CheckerRing('ab', []).seatsOf('h', 'q')).toEqual([]);
  });
});

describe('the day of a holder\'s free files', () => {
  it('comes once a week in the middle, for every holder on days of its own, and follows from the day\'s number alone', () => {
    const number = (d: number) => d.toString(16).padStart(64, '0'), days = (h: string) => Array.from({ length: 700 }, (_, d) => d).filter(d => isFreeDay(number(d), h));
    const a = days(`02${'ab'.repeat(32)}`), b = days(`02${'cd'.repeat(32)}`);
    for (const x of [a, b]) { expect(x.length).toBeGreaterThan(60); expect(x.length).toBeLessThan(145); }
    expect(a).not.toEqual(b);
    expect(new Set(a.map(d => d % 7)).size).toBe(7);
  });
});
