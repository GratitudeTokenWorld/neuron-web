import { TEST_DATA_DIR } from './test-data-dir.js';
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { atomicWrite, durableSaver } from './persist.js';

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

describe('durableSaver — what a referee awaits before its signature leaves', () => {
  it('a second save during the first one\'s write resolves only once the file holds its change too', async () => {
    const f = join(TEST_DATA_DIR, 'durable.json');
    let v = 1;
    const s = durableSaver(f, () => String(v));
    s.mark();
    const first = s.save();
    v = 2; s.mark();
    const second = s.save(), third = s.save();
    await third;                                  // nothing newly marked, and still after the write it depends on
    expect(readFileSync(f, 'utf8')).toBe('2');
    await Promise.all([first, second]);
  });

  it('rejects when the disk refuses, and keeps what it could not write for the next save', async () => {
    const s = durableSaver(join(TEST_DATA_DIR, 'no-such-dir', 'x.json'), () => 'kept');
    s.mark();
    await expect(s.save()).rejects.toThrow();
    const f = join(TEST_DATA_DIR, 'later.json');
    await s.save(f);
    expect(readFileSync(f, 'utf8')).toBe('kept');
  });
});
