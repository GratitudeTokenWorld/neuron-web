import { describe, expect, it } from 'vitest';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { Intakes } from './intakes';

const GB = 1024 ** 3, WEEK = 7 * STORAGE_EPOCH_MS;

describe('Intakes', () => {
  it('takes the most any relay counted, about the accounts it was asked for', () => {
    const i = new Intakes();
    i.heard([['a', 2 * GB], ['b', GB]], ['a', 'b'], 0);
    i.heard([['a', GB], ['c', GB]], ['a', 'b'], 0);
    expect(['a', 'b', 'c'].map(p => i.of(p, 0) / GB)).toEqual([2, 1, 0]);
  });

  it('nonsense from a relay is nothing, more entries than accounts are not read, and a boast is forgotten in the end', () => {
    const i = new Intakes(), asked = ['a', 'b'];
    for (const raw of [undefined, 'x', {}, [null, 5], [['a', '9e9'], ['a', NaN]], [['a', -5 * GB], [7, GB]], [['z', 1], ['z', 1], ['a', GB]]]) i.heard(raw, asked, 0);
    expect(i.of('a', 0)).toBe(0);
    i.heard([['a', Infinity], ['b', 1e300]], asked, 0);
    expect([i.of('a', 0), i.of('b', 31 * WEEK)]).toEqual([1024 ** 5, 0]);
  });

  it('counts what this owner gave on top, and forgets who is not known or got nothing lately', () => {
    const i = new Intakes();
    i.heard([['a', GB]], ['a'], 0);
    i.gave(['a', 'b', 'gone'], GB, 0);
    i.gave(['c'], 0, 0);
    expect(['a', 'b', 'c'].map(p => i.of(p, 0) / GB)).toEqual([2, 1, 0]);
    i.sweep(p => p !== 'gone', 0);
    expect([i.of('b', 0), i.of('gone', 0)]).toEqual([GB, 0]);
    i.sweep(() => true, 20 * WEEK);
    expect((i as unknown as { by: Map<string, unknown> }).by.size).toBe(0);
  });
});
