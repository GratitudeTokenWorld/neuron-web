import { describe, it, expect } from 'vitest';
import { ListedHolders, pickAcrossLists, MAX_LISTED_ROOTS } from './listed-holders';
import { MAX_LISTED_HOLDERS } from '../../engine/content/holder-list';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';

const names = (n: number, p: string) => Array.from({ length: n }, (_, i) => `${p}${i}`);

describe('ListedHolders', () => {
  it('is bounded in files (least recently used goes) and in addresses per file', () => {
    const l = new ListedHolders();
    l.set('kept', names(99, 'a'), 0);
    expect(l.addrsFor('kept', 0)).toHaveLength(MAX_LISTED_HOLDERS);
    for (let i = 0; i < MAX_LISTED_ROOTS * 2; i++) { l.set(`r${i}`, ['x'], 0); l.addrsFor('kept', 0); }
    expect(l.size).toBe(MAX_LISTED_ROOTS);
    expect(l.addrsFor('kept', 0)).not.toEqual([]);
    expect(l.addrsFor('r0', 0)).toEqual([]);
  });

  it('forgets a file after one lease, and when nothing is known for it', () => {
    const l = new ListedHolders();
    l.set('r', ['a'], 0);
    expect(l.addrsFor('r', MAX_OFFLINE_MS)).toEqual(['a']);
    expect(l.addrsFor('r', MAX_OFFLINE_MS + 1)).toEqual([]);
    expect(l.size).toBe(0);
    l.set('r', ['a'], 0);
    l.set('r', [], 1);
    expect(l.size).toBe(0);
  });

  it('a failure drops the address for that file only', () => {
    const l = new ListedHolders();
    l.set('r', ['a', 'b', 'a']); l.set('s', ['a']);
    l.failed('r', 'a');
    expect(l.addrsFor('r')).toEqual(['b']);
    expect(l.addrsFor('s')).toEqual(['a']);
    l.failed('r', 'b');
    expect(l.addrsFor('r')).toEqual([]);
    expect(l.size).toBe(1);
  });
});

describe('ListedHolders — who served the last block', () => {
  it('is kept only for a file a list led to, survives a new lookup, and goes when it fails', () => {
    const l = new ListedHolders();
    l.served('r', 'x');
    expect(l.size).toBe(0);
    l.set('r', ['a']);
    l.served('r', 'x');
    l.set('r', ['b']);
    expect(l.sourcesFor('r')).toEqual({ addrs: ['b'], served: 'x' });
    l.failed('r', 'b');
    expect(l.sourcesFor('r')).toEqual({ addrs: [], served: 'x' });
    l.failed('r', 'x');
    expect(l.size).toBe(0);
  });
});

describe('pickAcrossLists', () => {
  it('a full hostile list cannot crowd out an honest one', () => {
    const got = pickAcrossLists([{ holders: names(30, 'evil') }, { holders: names(10, 'good') }], () => false);
    expect(got).toHaveLength(MAX_LISTED_HOLDERS);
    expect(got.filter(p => p.startsWith('good'))).toHaveLength(10);
  });

  it('skips own keys, repeats nobody, and shuffles', () => {
    const lists = [{ holders: names(30, 'h') }, { holders: names(30, 'h') }];
    const got = pickAcrossLists(lists, p => p === 'h3');
    expect(new Set(got).size).toBe(got.length);
    expect([...got].sort()).toEqual(names(30, 'h').filter(p => p !== 'h3').sort());
    expect(new Set(Array.from({ length: 40 }, () => pickAcrossLists(lists, () => false)[0])).size).toBeGreaterThan(5);
  });
});
