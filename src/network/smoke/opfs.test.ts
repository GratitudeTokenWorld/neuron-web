import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpfsBlocks } from './opfs';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('OpfsBlocks.read', () => {
  it('null only for a file that is not there; any other failure throws', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let fails = 'NotFoundError';
    const dir = { getFileHandle: async () => { throw Object.assign(new Error('x'), { name: fails }); } };
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } });
    const o = new OpfsBlocks();
    expect(o.available).toBe(false);
    await o.open();
    expect(o.available).toBe(true);
    expect(await o.read('c')).toBeNull();
    fails = 'NotReadableError';
    await expect(o.read('c')).rejects.toThrow();
  });
});
