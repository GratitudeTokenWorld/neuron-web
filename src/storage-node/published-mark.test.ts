import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({ statError: null as null | string }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    statSync: ((...a: Parameters<typeof real.statSync>) => {
      if (h.statError) throw Object.assign(new Error(h.statError), { code: h.statError });
      return real.statSync(...a);
    }) as typeof real.statSync,
  };
});

import { checkMarkDir, hasPublished, markPublished } from './published-mark';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), 'neuron-marks-')); h.statError = null; });
afterEach(async () => { h.statError = null; await fs.rm(root, { recursive: true, force: true }); });

describe('published mark', () => {
  it('an unreadable mark throws: it is not an absent one', () => {
    const marks = join(root, 'marks');
    checkMarkDir(marks, join(root, 'data'), true);
    for (const code of ['EACCES', 'EIO']) {
      h.statError = code;
      expect(() => hasPublished(marks, 'testnet', 'ab')).toThrow(code);
    }
  });

  it('an empty directory is not a mark directory without init; init marks it, and a mark then reads back', async () => {
    const marks = join(root, 'marks');
    await fs.mkdir(marks);
    expect(() => checkMarkDir(marks, join(root, 'data'), false)).toThrow('is not a mark directory');
    checkMarkDir(marks, join(root, 'data'), true);
    expect(() => checkMarkDir(marks, join(root, 'data'), false)).not.toThrow();
    expect(hasPublished(marks, 'testnet', 'ab')).toBe(false);
    markPublished(marks, 'testnet', 'ab');
    expect(hasPublished(marks, 'testnet', 'ab')).toBe(true);
  });
});
