import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { addToContentLibrary, loadContentLibrary, removeFromContentLibrary, saveContentLibrary, type ContentRecord } from './content-library.js';

/** A minimal Storage; `failWrites` simulates a full or blocked localStorage. */
function memoryStorage() {
  const m = new Map<string, string>();
  return {
    failWrites: false,
    getItem: (k: string) => m.get(k) ?? null,
    setItem(k: string, v: string) { if (this.failWrites) throw new Error('QuotaExceededError'); m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
    raw: m,
  };
}
let store: ReturnType<typeof memoryStorage>;
beforeEach(() => { store = memoryStorage(); vi.stubGlobal('localStorage', store); });
afterEach(() => { vi.unstubAllGlobals(); });

const rec = (cid: string, over: Partial<ContentRecord> = {}): ContentRecord => ({
  cid, name: cid, contentType: 'other', mimeType: 'application/octet-stream', sizeBytes: 1,
  timestamp: 0, ownerPub: 'p', encrypted: false, ...over,
});

describe('content library (localStorage)', () => {
  it('starts empty, and treats corrupt JSON as empty rather than throwing', () => {
    expect(loadContentLibrary()).toEqual([]);
    store.raw.set('neuronchain_content_library', '{not json');
    expect(loadContentLibrary()).toEqual([]);
  });

  it('adds newest first', () => {
    addToContentLibrary(rec('a'));
    addToContentLibrary(rec('b'));
    expect(loadContentLibrary().map(r => r.cid)).toEqual(['b', 'a']);
  });

  it('adding a CID already present is a no-op — it neither duplicates nor overwrites (visibility kept)', () => {
    addToContentLibrary(rec('a', { encrypted: true, name: 'first' }));
    addToContentLibrary(rec('a', { encrypted: false, name: 'second' }));
    const all = loadContentLibrary();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ encrypted: true, name: 'first' });
  });

  it('is bounded at 200 records, dropping the OLDEST (nothing here may grow without a remover)', () => {
    for (let i = 0; i < 205; i++) addToContentLibrary(rec(`c${i}`));
    const all = loadContentLibrary();
    expect(all).toHaveLength(200);
    expect(all[0]!.cid).toBe('c204');
    expect(all.some(r => r.cid === 'c0')).toBe(false);
    expect(all.some(r => r.cid === 'c5')).toBe(true);
  });

  it('remove drops exactly that CID and tolerates an unknown one', () => {
    addToContentLibrary(rec('a')); addToContentLibrary(rec('b'));
    removeFromContentLibrary('a');
    removeFromContentLibrary('zzz');
    expect(loadContentLibrary().map(r => r.cid)).toEqual(['b']);
  });

  it('replace = remove old + add new keeps the record’s visibility and owner', () => {
    addToContentLibrary(rec('old', { encrypted: true, ownerPub: 'me' }));
    const old = loadContentLibrary()[0]!;
    removeFromContentLibrary('old');
    addToContentLibrary({ ...old, cid: 'new', timestamp: 5 });
    expect(loadContentLibrary()).toEqual([{ ...old, cid: 'new', timestamp: 5 }]);
  });

  it('a failing write (quota, private mode) is swallowed, and the library is unchanged', () => {
    addToContentLibrary(rec('a'));
    store.failWrites = true;
    expect(() => addToContentLibrary(rec('b'))).not.toThrow();
    expect(() => saveContentLibrary([])).not.toThrow();
    expect(loadContentLibrary().map(r => r.cid)).toEqual(['a']);
  });
});
