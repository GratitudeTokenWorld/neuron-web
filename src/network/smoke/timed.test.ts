import { describe, expect, it } from 'vitest';
import { answerTimed, parseReady, parseTimedQuestion, TIMED_LIMIT_MS, TIMED_LINES, TIMED_PIECE, TIMED_STEPS, TIMED_WORK_MS, TimedHolder, type Walk, TimedShelf, type TimedQuestion } from './timed';
import { shelfAnswerer } from './shelf';

const data = (n: number, seed: number) => new Uint8Array(n).map((_, i) => (i * 31 + seed * 97 + (i >> 8)) & 255);
const blocks = new Map([['big', data(300_000, 1)], ['small', data(500, 2)], ['mid', data(100_000, 3)]]);
const disk = {
  reads: 0,
  size: async (c: string) => blocks.get(c)?.byteLength,
  read: async (c: string, a = 0, b?: number) => { disk.reads++; return blocks.get(c)?.slice(a, b) ?? null; },
};
const NONCE = 'ab'.repeat(16);
const ask = (names = ['big', 'small', 'mid'], owner = 'alice'): TimedQuestion => ({ owner, to: 'me', ts: 1, blocks: names, sig: 's' });
const all = async () => true;
const ok = (r: Awaited<ReturnType<TimedHolder['ready']>>) => { if (!r || r === 'busy') throw new Error(`not ready: ${r}`); return r; };
const shelf = () => new TimedShelf(['big', 'small', 'mid'], [300_000, 500, 100_000]);

describe('the walk', () => {
  it('can be walked again from its pieces, and only from those', async () => {
    const got = (await shelf().walk(NONCE, disk.read))!;
    const places = shelf().retrace(NONCE, got.hash, got.pieces)!;
    expect(places).toHaveLength(TIMED_STEPS);
    for (const p of places) expect(p.bytes).toEqual(blocks.get(p.cid)!.slice(p.start, p.end));
    expect(new Set(places.map(p => `${p.cid} ${p.start}`)).size).toBeGreaterThan(90);
    const bent = got.pieces.slice(); bent[50_000]! ^= 1;
    expect(shelf().retrace(NONCE, got.hash, bent)).toBeUndefined();
    expect(shelf().retrace(NONCE, got.hash, got.pieces.slice(0, -1))).toBeUndefined();
    expect(shelf().retrace(NONCE, got.hash, new Uint8Array([...got.pieces, 0]))).toBeUndefined();
    expect(shelf().retrace('cd'.repeat(16), got.hash, got.pieces)).toBeUndefined();
    expect(new TimedShelf(['big', 'small', 'mid'], [299_999, 501, 100_000]).retrace(NONCE, got.hash, got.pieces)).toBeUndefined();   // sizes are part of it
  });

  it('reads each block as often as its size says, inside its bounds, and never one that is not there', () => {
    const s = new TimedShelf(['a', 'gone', 'b', 'c'], [700_000, 0, 100, 299_900]), n = new Map<string, number>();
    for (let i = 0; i < 20_000; i++) {
      const h = s.first(i.toString(16)), { cid, start, end } = s.at(h), size = s.sizes[s.blocks.indexOf(cid)]!;
      expect(start >= 0 && end <= size && end - start === Math.min(size, TIMED_PIECE)).toBe(true);
      n.set(cid, (n.get(cid) ?? 0) + 1);
    }
    expect(n.has('gone')).toBe(false);
    expect(n.get('a')! / 20_000).toBeCloseTo(0.7, 1);
    expect(n.get('b') ?? 0).toBeLessThan(20);
  });

  it('stops at a block that cannot be read whole', async () => {
    expect(await shelf().walk(NONCE, async () => null)).toBeUndefined();
    expect(await shelf().walk(NONCE, async (_, a, b) => new Uint8Array(b - a - 1))).toBeUndefined();
  });
});

describe('the holder', () => {
  it('goes through ready, ping, go and proof once, and reads nothing before it has the number', async () => {
    const h = new TimedHolder(disk), before = disk.reads, r = ok(await h.ready(ask(), true, all));
    expect(r.sizes).toEqual([300_000, 500, 100_000]);
    expect(h.ping(r.id)).toBe(true);
    expect(h.ping('00'.repeat(16))).toBe(false);
    expect(await h.proof(r.id)).toBeUndefined();
    expect(disk.reads).toBe(before);
    const hash = (await h.go(r.id, NONCE))!;
    expect(await h.go(r.id, NONCE)).toBeUndefined();        // no second number
    expect(shelf().retrace(NONCE, hash, (await h.proof(r.id))!)).toHaveLength(TIMED_STEPS);
    expect(await h.proof(r.id)).toBeUndefined();
  });

  it('takes one check at a time, frees itself from an asker that went silent, and rests between two of one owner', async () => {
    let now = 0;
    const h = new TimedHolder(disk, () => now), first = ok(await h.ready(ask(), true, all));
    expect(await h.ready(ask(undefined, 'bob'), true, all)).toBe('busy');
    now = 15_000;
    expect(await h.go(first.id, NONCE)).toBeUndefined();
    const bob = ok(await h.ready(ask(undefined, 'bob'), true, all));
    await h.go(bob.id, NONCE);
    ok(await h.ready(ask(undefined, 'carol'), true, all));      // bob's pieces, not fetched yet, hold nobody up
    now += 60_000;
    expect(await h.proof(bob.id)).toBeUndefined();
    expect(await h.ready(ask(), true, all)).toBe('busy');
    now = 600_000;
    ok(await h.ready(ask(), true, all));
  });

  it('keys not shown to be a person\'s take it once in ten minutes, all of them together', async () => {
    let now = 0, keys = 0, people = 0;
    const h = new TimedHolder(disk, () => now);
    for (let i = 0; now < 3_600_000; i++, now += 5_000) {
      if (await h.ready(ask(undefined, `key${i}`), false, all) !== 'busy') keys++;
      if (await h.ready(ask(undefined, `person${i}`), true, all) !== 'busy') people++;
    }
    expect(keys).toBeLessThanOrEqual(6);
    expect(people).toBeGreaterThan(200);
  });

  it('other questions wait for a walk under way, and never longer than the limit', async () => {
    let now = 0, go = () => {};
    const stuck = new Promise<void>(r => { go = r; });
    const h = new TimedHolder({ size: disk.size, read: async (c, a, b) => { await stuck; return disk.read(c, a, b); } }, () => now);
    await h.quiet();                                            // nothing under way
    const r = ok(await h.ready(ask(), true, all));
    await h.quiet();
    const walk = h.go(r.id, NONCE);
    let word: Uint8Array | undefined;
    const said = shelfAnswerer(disk, () => now, () => h.quiet())({ owner: 'x', nonce: NONCE, blocks: ['big'] }, true).then(w => { word = w; });
    await new Promise(f => setTimeout(f, 20));
    expect(word).toBeUndefined();
    go();
    await said;
    expect([word?.byteLength, (await walk)?.byteLength]).toEqual([8, 32]);
    const hung = new TimedHolder({ size: disk.size, read: () => new Promise(() => {}) }, () => now);
    void hung.go(ok(await hung.ready(ask(), true, all)).id, NONCE);
    now += TIMED_LIMIT_MS;
    await hung.quiet();
  });

  it('gives up a walk nobody waits for any more, and is free again after a disk that failed', async () => {
    let now = 0;
    const slow = new TimedHolder({ size: disk.size, read: async (c, a, b) => { now += TIMED_WORK_MS / 10; return disk.read(c, a, b); } }, () => now);
    expect(await slow.go(ok(await slow.ready(ask(), true, all)).id, NONCE)).toBeUndefined();
    ok(await slow.ready(ask(undefined, 'bob'), true, all));
    const broken = new TimedHolder({ size: disk.size, read: async () => { throw new Error('disk'); } });
    expect(await broken.go(ok(await broken.ready(ask(), true, all)).id, NONCE)).toBeUndefined();
    ok(await broken.ready(ask(undefined, 'bob'), true, all));
    const unknown = new TimedHolder({ size: async () => { throw new Error('disk'); }, read: disk.read });
    await expect(unknown.ready(ask(), true, all)).rejects.toThrow('disk');
    await expect(unknown.ready(ask(undefined, 'bob'), true, all)).rejects.toThrow('disk');   // not "busy" for ever
  });

  it('heavy work waits for the check that has the place, and none begins before it is done', async () => {
    const h = new TimedHolder({ size: async () => 10, read: async () => new Uint8Array(1) }), order: string[] = [];
    let end = () => {};
    const slow: Walk = async () => { await new Promise<void>(r => { end = r; }); order.push('walked'); return { answer: new Uint8Array(1), heavy: true, proof: () => { order.push('proved'); return new Uint8Array(2); } }; };
    const first = await h.take('a', async () => ({ tell: 0, walk: slow })) as { id: string }, go = h.go(first.id, 'n');
    const work = h.alone(() => { order.push('worked'); });
    await new Promise(r => setTimeout(r, 20));
    expect(await h.take('b', async () => ({ tell: 0, walk: slow }))).toBe('busy');
    end();
    await go; await work;
    const second = await h.take('b', async () => ({ tell: 0, walk: slow })) as { id: string }, proof = h.proof(first.id), next = h.go(second.id, 'n');
    await new Promise(r => setTimeout(r, 20));
    end();
    expect((await proof)!.length).toBe(2);
    await next;
    expect(order).toEqual(['walked', 'worked', 'walked', 'proved']);
    expect(await h.take('c', async () => ({ tell: 0, walk: slow }))).not.toBe('busy');
  });

  it('counts a block not held for that owner as not there', async () => {
    const h = new TimedHolder(disk);
    expect(ok(await h.ready(ask(['big', 'mid', 'none']), true, async c => c !== 'big')).sizes).toEqual([0, 100_000, 0]);
    expect(await new TimedHolder(disk).ready(ask(), true, async () => false)).toBeUndefined();
  });
});

describe('what is taken off the wire', () => {
  it('a question: up to so many names, each once, of letters and digits', () => {
    expect(parseTimedQuestion(ask())).toEqual(ask());
    for (const bad of [null, 1, {}, { ...ask(), blocks: [] }, { ...ask(), blocks: ['a', 'a'] }, { ...ask(), blocks: ['../x'] }, { ...ask(), ts: 0.5 },
      { ...ask(), to: 'a|b' }, { ...ask(), sig: 1 }, { ...ask(), blocks: Array.from({ length: TIMED_LINES + 1 }, (_, i) => `b${i}`) }]) {
      expect(parseTimedQuestion(bad)).toBeNull();
    }
  });

  it('what a holder says it has: a size for each, and something at all', () => {
    const id = 'ab'.repeat(16);
    expect(parseReady({ id, sizes: [5, 0] }, ['a', 'b'])?.shelf.total).toBe(5);
    for (const bad of [null, {}, { id, sizes: [5] }, { id, sizes: [0, 0] }, { id, sizes: [-1, 5] }, { id, sizes: [1e300, 5] }, { id: 'x', sizes: [5, 5] }]) {
      expect(parseReady(bad, ['a', 'b'])).toBeNull();
    }
  });

  it('steps that make no sense are refused', async () => {
    const h = new TimedHolder(disk), may = async () => ({ human: true, mine: all }), say = (step: string, body: unknown) => answerTimed(step, typeof body === 'string' ? body : JSON.stringify(body), h, may);
    for (const [step, body] of [['ready', '{'], ['ready', {}], ['ready', 'null'], ['go', 'null'], ['go', { id: 'x' }], ['ping', {}]] as const) expect((await say(step, body)).status).toBe(400);
    expect((await say('other', { id: NONCE })).status).toBe(404);
    expect((await say('go', { id: NONCE, nonce: NONCE })).status).toBe(404);
    expect((await answerTimed('ready', JSON.stringify(ask()), h, async () => undefined)).status).toBe(404);
    expect((await say('ready', ask())).status).toBe(200);
    expect((await say('ready', ask(undefined, 'bob'))).status).toBe(503);     // the only one worth asking again soon
  });
});
