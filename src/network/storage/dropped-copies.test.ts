import { expect, it } from 'vitest';
import { DROPPED_MS, DroppedCopies } from './dropped-copies';

it('remembers who lost a file for a day, per file, and then nothing at all', () => {
  const d = new DroppedCopies();
  d.note('f', 'a', 0); d.note('f', 'b', 10); d.note('g', 'a', 10);
  expect([...d.of('f', 20)]).toEqual(['a', 'b']);
  expect([...d.of('f', DROPPED_MS)]).toEqual(['b']);
  expect([...d.of('other', 20)]).toEqual([]);
  d.sweep(DROPPED_MS + 10);
  expect((d as unknown as { at: Map<string, unknown> }).at.size).toBe(0);
});
