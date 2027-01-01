import { describe, expect, it } from 'vitest';
import { SLICE_LIST_PARTS } from '../smoke/slice-list';
import { cachePayload, sliceRefs, type CacheTerms } from './payloads';

const parts = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);

describe('a request for slices', () => {
  it('says of each slice which list it is in, and where', () => {
    const refs = sliceRefs(['root', 'l0', 'l1', ...parts(SLICE_LIST_PARTS + 1)], { lists: 2, number: 7 })!;
    expect(refs.size).toBe(SLICE_LIST_PARTS + 1);
    expect([refs.get('s0'), refs.get('s255'), refs.get('s256')]).toEqual([{ list: 'l0', part: 0, number: 7 }, { list: 'l0', part: 255, number: 7 }, { list: 'l1', part: 0, number: 7 }]);
    expect([refs.has('root'), refs.has('l0')]).toEqual([false, false]);
  });

  it('without the field it is one for whole copies, and what makes no file is refused', () => {
    expect(sliceRefs(['root', 'a'], undefined)?.size).toBe(0);
    const ok = ['root', 'l0', 's0'];
    for (const bad of [{ lists: 1, number: 70 }, { lists: 1, number: -1 }, { lists: 1, number: 1.5 }, { lists: 0, number: 1 }, { lists: 2, number: 1 }, { lists: 9, number: 1 }, { lists: '1', number: 1 }, { number: 1 }, 'x', 3]) expect(sliceRefs(ok, bad)).toBeUndefined();
    // One list for more parts than it can name, and two where one is enough.
    expect(sliceRefs(['root', 'l0', ...parts(SLICE_LIST_PARTS + 1)], { lists: 1, number: 1 })).toBeUndefined();
    expect(sliceRefs(['root', 'l0', 'l1', 's0'], { lists: 2, number: 1 })).toBeUndefined();
  });

  it('the number is signed', () => {
    const terms: CacheTerms = { cid: 'root', additionalCids: ['l0', 's0'], uploaderPub: 'o', timestamp: 1, targetProviders: ['p'] };
    const said = [undefined, { lists: 1, number: 1 }, { lists: 1, number: 2 }].map(slices => cachePayload('net', { ...terms, slices }));
    expect(new Set(said).size).toBe(3);
  });
});
