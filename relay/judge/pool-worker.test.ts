import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { JudgePool } from './pool.js';

const jpeg = createRequire(import.meta.url)('jpeg-js') as { encode(i: { width: number; height: number; data: Uint8Array }, q: number): { data: Uint8Array } };

/** The REAL worker under its permission flags: a file it imports but may not read stops every face check on a relay. */
describe('the detector worker process', () => {
  it('starts, and answers in both looks; an empty room has no face in any of them', async () => {
    const pool = await JudgePool.start(1, () => {});
    try {
      const data = Uint8Array.from({ length: 640 * 480 * 4 }, (_, i) => (i % 4 === 3 ? 255 : 90 + ((i >> 2) % 640) / 8));
      const bytes = new Uint8Array(jpeg.encode({ width: 640, height: 480, data }, 85).data);
      for (const look of ['plain', 'contrast'] as const) {
        expect(await pool.analyze(bytes, 320, false, look), look).toMatchObject({ count: 0, width: 640, height: 480 });
      }
      expect(await pool.analyze(new Uint8Array([1, 2, 3]), 320, false)).toBeNull();
    } finally {
      await pool.close();
    }
  }, 60_000);
});
