import { describe, it, expect } from 'vitest';
import { PathWrites } from './path-writes';

/** smoke's write as it behaves: delete, add the record, then the bytes — racing when overlapped. */
function racyFs() {
  const records = new Map<string, Uint8Array>();
  let active = new Set<string>();
  const overlaps: string[] = [];
  const tick = () => new Promise(r => setTimeout(r, 1));
  return {
    records, overlaps,
    async write(path: string, data: Uint8Array) {
      if (active.has(path)) overlaps.push(path);
      active = new Set(active).add(path);
      records.delete(path);
      await tick();
      if (records.has(path)) { active.delete(path); throw new Error('ConstraintError: Key already exists in the object store.'); }
      records.set(path, data);
      await tick();
      active.delete(path);
    },
  };
}

describe('PathWrites — a pushed and a pulled copy of one block', () => {
  it('without it the two writes overlap and one fails (what T9 showed)', async () => {
    const fs = racyFs();
    const r = await Promise.allSettled([fs.write('/blocks/c', new Uint8Array([1])), fs.write('/blocks/c', new Uint8Array([1]))]);
    expect(fs.overlaps).toEqual(['/blocks/c']);
    expect(r.map(x => x.status)).toContain('rejected');
  });

  it('serialises writes of one path, both succeed, and the chain drains', async () => {
    const fs = racyFs();
    const w = new PathWrites(fs);
    const r = await Promise.allSettled([
      w.write('/blocks/c', new Uint8Array([1])), w.write('/blocks/c', new Uint8Array([1])), w.write('/cached/c', new Uint8Array(0)),
    ]);
    expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    expect(fs.overlaps).toEqual([]);
    expect([...fs.records.keys()].sort()).toEqual(['/blocks/c', '/cached/c']);
    await new Promise(r => setTimeout(r, 0));
    expect(w.pending).toBe(0);
  });

  it("a failed write is its caller's alone: the next one on that path still runs", async () => {
    let n = 0;
    const w = new PathWrites({ write: async () => { if (n++ === 0) throw new Error('quota'); } });
    await expect(w.write('/p', new Uint8Array())).rejects.toThrow('quota');
    await expect(w.write('/p', new Uint8Array())).resolves.toBeUndefined();
  });
});
