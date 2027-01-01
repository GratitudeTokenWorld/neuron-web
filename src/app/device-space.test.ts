import { afterEach, describe, expect, it, vi } from 'vitest';
import { askToKeep, readDeviceSpace, suggestOfferGB } from './device-space';

const GB = 1024 ** 3;
const browser = (storage: unknown) => vi.stubGlobal('navigator', { storage });
afterEach(() => vi.unstubAllGlobals());

describe('what the browser does with what is stored here', () => {
  it('suggests what a gigabyte of one\'s own takes, more where there is plenty, less where there is little, nothing where there is none', () => {
    // 10: Chromium's fixed answer, which says nothing of the disk.
    expect([null, 10, 52, 120, 4000, 8, 3, 1.9, 0].map(suggestOfferGB)).toEqual([13, 13, 13, 30, 50, 4, 1, 0, 0]);
  });

  it('reads what it says', async () => {
    browser({ persisted: async () => false, estimate: async () => ({ quota: 130 * GB, usage: 10 * GB }) });
    expect(await readDeviceSpace(2 * GB)).toEqual({ kept: false, leftGB: 120, fullAtGB: 2, suggestedGB: 30 });
  });

  it('a browser that says nothing, throws or is none at all leaves the figures unknown, never zero', async () => {
    const unknown = { kept: null, leftGB: null, fullAtGB: null, suggestedGB: 13 };
    const no = async () => { throw new Error('SecurityError'); };
    for (const storage of [undefined, {}, { persisted: no, estimate: no }, { estimate: async () => ({}) }]) {
      browser(storage);
      expect(await readDeviceSpace(undefined)).toEqual(unknown);
      expect(await askToKeep()).toBe(false);
    }
    vi.stubGlobal('navigator', undefined);
    expect(await readDeviceSpace(undefined)).toEqual(unknown);
  });

  it('asks it to keep them', async () => {
    const persist = vi.fn(async () => true);
    browser({ persist });
    expect(await askToKeep()).toBe(true);
    expect(persist).toHaveBeenCalledOnce();
  });
});
