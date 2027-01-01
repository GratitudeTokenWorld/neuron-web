import { describe, expect, it, vi } from 'vitest';
import { createBlockHandler } from './block-server';
import {
  askOf, GONE, localShelfWord, parseShelfQuestion, SHELF_KEYS_WAITING, SHELF_BODY_MAX, SHELF_BYTES, SHELF_LINES, SHELF_WAITING, shelfAnswerer, shelfRange, shelfWordOf, shelfWords, UNSURE, type ShelfQuestion,
} from './shelf';

const NONCE = 'ab'.repeat(16), ASKED = askOf('o', NONCE);
const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 251);
const disk = (held: Record<string, Uint8Array>) => ({
  size: async (c: string) => held[c]?.byteLength,
  read: vi.fn(async (c: string, s = 0, e?: number) => held[c]?.slice(s, e) ?? null),
});

const Q = { owner: 'alice', to: 'peer', ts: 5, nonce: NONCE, sig: 'ab' };

describe('one question about many blocks', () => {
  it('two devices with the same bytes answer the same; a changed byte in the place read, or a cut-off copy, answers differently', async () => {
    for (const n of [0, 1, SHELF_BYTES, 1_000_000]) {
      const a = await localShelfWord(disk({ b: bytes(n) }), NONCE, 'b');
      expect(a).toBe(shelfWordOf(NONCE, 'b', bytes(n)));
      expect([GONE, UNSURE]).not.toContain(a);
    }
    const [start] = shelfRange(NONCE, 'b', 1_000_000), rotten = bytes(1_000_000);
    rotten[start]! ^= 1;
    expect(shelfWordOf(NONCE, 'b', rotten)).not.toBe(shelfWordOf(NONCE, 'b', bytes(1_000_000)));
    expect(shelfWordOf(NONCE, 'b', bytes(999_999))).not.toBe(shelfWordOf(NONCE, 'b', bytes(1_000_000)));
  });

  it('reads one page of a block, at a place that moves with the nonce', async () => {
    const d = disk({ b: bytes(1_000_000) });
    const starts = new Set<number>();
    for (let i = 0; i < 20; i++) {
      await localShelfWord(d, i.toString(16).padStart(32, '0'), 'b');
      const [, s, e] = d.read.mock.calls[i]!;
      expect(e! - s!).toBe(SHELF_BYTES);
      expect(s! >= 0 && e! <= 1_000_000).toBe(true);
      starts.add(s!);
    }
    expect(starts.size).toBeGreaterThan(15);
  });

  it('not held is GONE; a disk that fails, or gives too little, is UNSURE and never GONE', async () => {
    expect(await localShelfWord(disk({}), NONCE, 'b')).toBe(GONE);
    expect(await localShelfWord({ size: async () => { throw new Error('disk'); }, read: async () => null }, NONCE, 'b')).toBe(UNSURE);
    expect(await localShelfWord({ size: async () => 9000, read: async () => { throw new Error('disk'); } }, NONCE, 'b')).toBe(UNSURE);
    expect(await localShelfWord({ size: async () => 9000, read: async () => new Uint8Array(3) }, NONCE, 'b')).toBe(UNSURE);
  });

  it('takes only a well-formed question', () => {
    const ok = { ...Q, blocks: ['b1'] };
    expect(parseShelfQuestion(JSON.stringify(ok))).toEqual(ok);
    for (const bad of [null, [], { ...ok, nonce: 'x' }, { ...ok, nonce: NONCE.toUpperCase() }, { ...ok, blocks: [] }, { ...ok, blocks: ['../cached/x'] }, { ...ok, blocks: [1] },
      { ...ok, blocks: 'b1' }, { ...ok, owner: 'a|b' }, { ...ok, to: 'a|b' }, { ...ok, ts: 1.5 }, { ...ok, sig: 1 }, { ...ok, sig: 'a'.repeat(600) }, { ...ok, blocks: Array(SHELF_LINES + 1).fill('b') }]) expect(parseShelfQuestion(JSON.stringify(bad))).toBeNull();
    expect(parseShelfQuestion('{')).toBeNull();
    // A full page of real names fits the body limit.
    expect(JSON.stringify({ ...Q, sig: 'a'.repeat(512), blocks: Array(SHELF_LINES).fill('b'.repeat(59)) }).length).toBeLessThan(SHELF_BODY_MAX);
  });

  it('answers one question at a time, one an owner, and turns the rest away', async () => {
    let go = () => {}, running = 0, most = 0;
    const gate = new Promise<void>(r => { go = r; });
    const answer = shelfAnswerer({ size: async () => { most = Math.max(most, ++running); await gate; running--; return undefined; }, read: async () => null });
    const asks = Array.from({ length: SHELF_WAITING + 3 }, (_, i) => answer({ owner: `o${i}`, nonce: NONCE, blocks: ['b'] }, true));
    const twice = answer({ owner: 'o0', nonce: NONCE, blocks: ['b'] }, true);
    go();
    const got = await Promise.all(asks);
    expect([most, got.filter(a => a === undefined).length, await twice]).toEqual([1, 3, undefined]);
    expect(await answer({ owner: 'o0', nonce: NONCE, blocks: ['b'] }, true)).toEqual(new Uint8Array(8));
  });

  it('stops working for an asker that has given up, and goes on with the next', async () => {
    let t = 0, reads = 0;
    const answer = shelfAnswerer({ size: async () => { reads++; t += 1000; return undefined; }, read: async () => null }, () => t);
    const slow = answer({ owner: 'a', nonce: NONCE, blocks: Array(500).fill('b') }, true), next = answer({ owner: 'b', nonce: NONCE, blocks: ['b'] }, true);
    expect(await slow).toBeUndefined();
    expect(reads).toBeLessThan(25);
    expect(await next).toEqual(new Uint8Array(8));
    const late = [1, 2, 3].map(i => answer({ owner: `c${i}`, nonce: NONCE, blocks: Array(500).fill('b') }, true));
    expect(await Promise.all(late)).toEqual([undefined, undefined, undefined]);
    expect(reads).toBeLessThan(60);
  });

  it('people first: any number of free keys take a few places, and wait behind everybody shown to be a person', async () => {
    let go = () => {};
    const gate = new Promise<void>(r => { go = r; }), order: string[] = [];
    const answer = shelfAnswerer({ size: async (c) => { await gate; order.push(c); return undefined; }, read: async () => null });
    const one = (owner: string, human: boolean) => answer({ owner, nonce: NONCE, blocks: [owner] }, human);
    const keys = Array.from({ length: 40 }, (_, i) => one(`k${i}`, false)), people = [one('alice', true), one('bob', true)];
    go();
    expect((await Promise.all(people)).every(Boolean)).toBe(true);
    expect((await Promise.all(keys)).filter(Boolean)).toHaveLength(1 + SHELF_KEYS_WAITING);
    expect(order.slice(0, 3)).toEqual(['k0', 'alice', 'bob']);   // the one being answered is finished
  });

  it('of a block held for somebody else it says what it says of one it has not; of one it cannot look up, that it cannot', async () => {
    const answer = shelfAnswerer(disk({ mine: bytes(100), theirs: bytes(100) }));
    const got = await answer({ owner: 'o', nonce: NONCE, blocks: ['mine', 'theirs', 'none', 'broken'] }, true, async (cid) => {
      if (cid === 'broken') throw new Error('disk');
      return cid === 'mine';
    });
    expect(shelfWords(got!, 4)).toEqual([shelfWordOf(ASKED, 'mine', bytes(100)), GONE, GONE, UNSURE]);
  });

  it('over the block server: one word a block; busy is 503; a malformed or oversized question is 400', async () => {
    const held = { b1: bytes(10_000), b2: bytes(20) };
    const answerer = shelfAnswerer(disk(held));
    const handler = (shelf: (q: ShelfQuestion) => Promise<Uint8Array | undefined> = q => answerer(q, true)) => createBlockHandler({
      fs: {} as never, opfs: {} as never, shelf, onBlockPush: () => undefined,
    });
    const ask = (body: string, h = handler()) => h(new Request('http://peer:5891/shelf', { method: 'POST', body }));
    const q = { ...Q, blocks: ['b1', 'none', 'b2'] };
    const res = await ask(JSON.stringify(q));
    expect(shelfWords(new Uint8Array(await res.arrayBuffer()), 3)).toEqual([shelfWordOf(askOf('alice', NONCE), 'b1', held.b1), GONE, shelfWordOf(askOf('alice', NONCE), 'b2', held.b2)]);
    // To the same question of somebody else it says something else: an answer cannot be passed on.
    const other = await ask(JSON.stringify({ ...q, owner: 'bob' }));
    expect(shelfWords(new Uint8Array(await other.arrayBuffer()), 3)![0]).not.toBe(shelfWordOf(askOf('alice', NONCE), 'b1', held.b1));
    expect((await ask(JSON.stringify(q), handler(async () => undefined))).status).toBe(503);
    expect((await ask('{')).status).toBe(400);
    expect((await ask(JSON.stringify({ ...q, pad: 'x'.repeat(SHELF_BODY_MAX) }))).status).toBe(400);
    expect(shelfWords(new Uint8Array(23), 3)).toBeNull();
  });
});
