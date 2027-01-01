import { describe, expect, it } from 'vitest';
import { gotPayload } from '../../engine/content/intake';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { generateKeyPair, sign, type KeyPair } from '../../engine/core/keys';
import { Intakes } from './intakes';

const GB = 1024 ** 3, WEEK = 7 * STORAGE_EPOCH_MS, N = 'testnet';
const r1 = generateKeyPair(), r2 = generateKeyPair(), stranger = generateKeyPair();
const intakes = () => new Intakes({ network: () => N, referees: () => new Set([r1.pub, r2.pub]) });
const says = (r: KeyPair, asked: string[], of: Array<[string, number]>, ts = 0, network = N, out: string[] = [], kept: Array<[string, number]> = [], steady: { people: number; of: string[] } | null = null) => {
  const said = { ts, of, out, kept, steady };
  return { by: r.pub, ...said, sig: sign(gotPayload(network, asked, said), r.priv) };
};
const read = (i: Intakes, pubs: string[], now = 0) => pubs.map(p => i.of(p, now) / GB);

describe('Intakes', () => {
  it('takes the least the referees counted: one of them cannot send anybody to the back', () => {
    const i = intakes(), asked = ['a', 'b', 'c'];
    i.heard(says(r1, asked, [['a', 2 * GB], ['b', GB]]), asked, 0);
    expect(read(i, asked)).toEqual([2, 1, 0]);                       // the other is away
    i.heard(says(r2, asked, [['a', GB], ['b', 900 * GB], ['c', 900 * GB]]), asked, 0);
    expect(read(i, asked)).toEqual([1, 1, 0]);
    i.heard(says(r2, asked, []), asked, 0);
    expect(read(i, asked)).toEqual([0, 0, 0]);
  });

  it('listens to referees only, about what it asked, now, in this network, and as they signed it', () => {
    const i = intakes(), asked = ['a', 'b'], good = says(r1, asked, [['a', GB]]);
    for (const bad of [undefined, null, 'x', {}, [['a', GB]], { ...good, of: [['a', 2 * GB]] }, { ...good, of: 7 }, { ...good, out: ['b'] }, { ...good, out: undefined }, { ...good, kept: undefined }, { ...good, kept: [['a', GB]] }, { ...good, steady: undefined }, { ...good, steady: { people: 90, of: ['a'] } }, { ...good, steady: { people: -1, of: [] } }, { ...good, sig: 'zz' }, { ...good, by: r2.pub }, says(stranger, asked, [['a', GB]]),
      says(r1, ['a'], [['a', GB]]), says(r1, asked, [['a', GB]], 11 * 60_000), says(r1, asked, [['a', GB]], 0, 'mainnet')]) i.heard(bad, asked, 0);
    expect(read(i, asked)).toEqual([0, 0]);
    i.heard(good, asked, 0);
    expect(read(i, asked)).toEqual([1, 0]);
    i.heard(good, asked, 11 * 60_000);                               // the same again, later
    expect(i.of('a', WEEK) / GB).toBeCloseTo(0.5);
  });

  it('turns away only whom every referee turns away, and for a day at most', () => {
    const i = intakes(), asked = ['a', 'b'], out = (now = 0) => asked.map(p => i.isOut(p, now));
    i.heard(says(r1, asked, [], 0, N, ['a', 'b']), asked, 0);
    expect(out()).toEqual([false, false]);
    i.heard(says(r2, asked, [], 0, N, ['a']), asked, 0);
    expect(out()).toEqual([true, false]);
    expect(out(STORAGE_EPOCH_MS)).toEqual([false, false]);
    i.heard(says(r1, asked, [], 1), asked, 1);
    expect(out(1)).toEqual([false, false]);
  });

  it('what one was shown to keep is the middle of what the referees say; one that is silent knows of none', () => {
    const r3 = generateKeyPair(), i = new Intakes({ network: () => N, referees: () => new Set([r1.pub, r2.pub, r3.pub]) }), asked = ['a', 'b'];
    const say = (r: KeyPair, a: number, b: number) => i.heard(says(r, asked, [], 0, N, [], [['a', a * GB], ['b', b * GB]].filter(([, n]) => n !== 0) as Array<[string, number]>), asked, 0), shown = (now = 0) => asked.map(p => i.shown(p, now) / GB);
    say(r1, 900, 5);
    expect(shown()).toEqual([0, 0]);                                 // one alone makes nobody believed
    say(r2, 2, 5); say(r3, 3, 0);
    expect(shown()).toEqual([3, 5]);                                 // nor takes it from anybody
    expect([shown(3 * STORAGE_EPOCH_MS - 1), shown(3 * STORAGE_EPOCH_MS)]).toEqual([[3, 5], [0, 0]]);   // nobody has said it since
    say(r2, 0, 0);
    expect(shown()).toEqual([3, 0]);
    i.sweep(p => p !== 'a', 0);
    expect(shown()).toEqual([0, 0]);
    const two = intakes();
    two.heard(says(r1, asked, [], 0, N, [], [['a', 9 * GB]]), asked, 0); two.heard(says(r2, asked, [], 0, N, [], [['a', 4 * GB]]), asked, 0);
    expect(two.shown('a', 0) / GB).toBe(4);                             // of two the lower
  });

  it('how many people are steady, and which devices: the middle of what the referees say; one that has not watched long enough knows of none', () => {
    const r3 = generateKeyPair(), i = new Intakes({ network: () => N, referees: () => new Set([r1.pub, r2.pub, r3.pub]) }), asked = ['a', 'b'];
    const say = (r: KeyPair, steady: { people: number; of: string[] } | null) => i.heard(says(r, asked, [], 0, N, [], [], steady), asked, 0), now = (at = 0) => [i.steadyPeople(at), i.isSteady('a', at), i.isSteady('b', at)];
    say(r1, { people: 9_000, of: ['a', 'b'] });
    expect(now()).toEqual([0, false, false]);
    say(r2, { people: 90, of: ['a'] });
    expect(now()).toEqual([90, true, false]);
    say(r3, null);
    expect(now()).toEqual([90, true, false]);
    expect(now(3 * STORAGE_EPOCH_MS)).toEqual([0, false, false]);
    say(r2, { people: 90, of: [] });
    expect(now()).toEqual([90, false, false]);
  });

  it('nonsense a referee signed is nothing, and a boast is forgotten in the end', () => {
    const i = intakes(), asked = ['a', 'b'];
    i.heard(says(r1, asked, [['a', -5 * GB], ['z', GB]]), asked, 0);
    expect(read(i, ['a', 'z'])).toEqual([0, 0]);
    i.heard(says(r1, asked, [['b', 1e300]]), asked, 0);
    expect([i.of('b', 0), i.of('b', 31 * WEEK)]).toEqual([1024 ** 5, 0]);
  });

  it('counts what this owner gave on top, and forgets who is not known or got nothing lately', () => {
    const i = intakes();
    i.heard(says(r1, ['a'], [['a', GB]]), ['a'], 0);
    i.gave(['a', 'b', 'gone'], GB, 0);
    i.gave(['c'], 0, 0);
    expect(read(i, ['a', 'b', 'c'])).toEqual([2, 1, 0]);
    i.heard(says(r1, ['a', 'b'], []), ['a', 'b'], 0);                // it does not know of it yet
    expect(read(i, ['a', 'b'])).toEqual([1, 1]);
    i.sweep(p => p !== 'gone', 0);
    expect(read(i, ['b', 'gone'])).toEqual([1, 0]);
    i.sweep(() => true, 20 * WEEK);
    const { given, counted } = i as unknown as { given: Map<string, unknown>; counted: Map<string, unknown> };
    expect([given.size, counted.size]).toEqual([0, 0]);
  });
});
