import { TEST_DATA_DIR } from './test-data-dir.js';
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { atomicWrite } from './persist.js';

describe('atomicWrite', () => {
  it('writes the file, keeps the previous copy as .bak, and leaves no .tmp behind', async () => {
    const f = join(TEST_DATA_DIR, 'store.json');
    await atomicWrite(f, '{"v":1}');
    expect(readFileSync(f, 'utf8')).toBe('{"v":1}');
    expect(existsSync(`${f}.bak`)).toBe(false);   // first write: nothing to roll back to
    await atomicWrite(f, '{"v":2}');
    expect(readFileSync(f, 'utf8')).toBe('{"v":2}');
    expect(readFileSync(`${f}.bak`, 'utf8')).toBe('{"v":1}');
    expect(existsSync(`${f}.tmp`)).toBe(false);
  });

  it('logs and swallows a failure rather than throwing into a timer', async () => {
    const f = join(TEST_DATA_DIR, 'no-such-dir', 'x.json');
    await expect(atomicWrite(f, '{}')).resolves.toBeUndefined();
    expect(existsSync(f)).toBe(false);
  });
});
