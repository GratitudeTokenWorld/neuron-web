import { describe, it, expect } from 'vitest';
import { QuorumWriteGate, gated, FIRST_ASK_MS, MAX_ASK_INTERVAL_MS, type QuorumGateDeps } from './own-writes';
import type { Block } from '../../engine/core/block';

const ME = 'me';

/** A chain, relays holding what `held` says, a clock moved by hand; every call is logged in order. */
function rig(o: { blocks?: number } = {}) {
  const chain: Block[] = [];
  const add = () => { const i = chain.length; chain.push({ index: i, hash: `h${i}`, accountId: ME } as Block); return chain[i]!; };
  for (let i = 0; i < (o.blocks ?? 1); i++) add();
  const held = new Set<string>();
  const log: string[] = [];
  const said: string[] = [];
  let t = 0;
  let saving: Promise<void> = Promise.resolve();
  let asking: Promise<void> = Promise.resolve();
  let saveError: Error | undefined;
  let headAnswer: number | undefined = 7;
  let headAsks = 0;
  const timers: Array<{ fn: () => void; at: number }> = [];
  const deps: QuorumGateDeps = {
    governs: (p) => p === ME,
    chain: () => chain,
    onQuorum: async (hash) => { log.push(`ask ${hash}`); await asking; return held.has(hash); },
    relayHeadIndex: async () => { headAsks++; return headAnswer; },
    save: async (b) => {
      log.push(`save ${b.hash}`); await saving;
      if (saveError) throw saveError;
      log.push(`saved ${b.hash}`);
    },
    publish: (b) => { log.push(`publish ${b.hash}`); },
    log: (m) => { said.push(m); },
    now: () => t,
    later: (fn, ms) => { const e = { fn, at: t + ms }; timers.push(e); return () => { const i = timers.indexOf(e); if (i >= 0) timers.splice(i, 1); }; },
  };
  const gate = new QuorumWriteGate(deps);
  const write = (name = 'write') => async () => { log.push(name); return add(); };
  return {
    chain, held, log, said, gate, write, add,
    timers,
    advance: (ms: number) => { t += ms; },
    /** Moves the clock from timer to timer, as an idle server lives. */
    idle: async (ms: number) => {
      const end = t + ms;
      for (let e = timers.find(x => x.at <= end); e; e = timers.find(x => x.at <= end)) {
        timers.splice(timers.indexOf(e), 1);
        t = Math.max(t, e.at);
        e.fn();
        await new Promise(done => setTimeout(done, 0));
      }
      t = end;
    },
    holdSaves: () => { let open!: () => void; saving = new Promise(r => { open = r; }); return () => open(); },
    holdAsks: () => { let open!: () => void; asking = new Promise(r => { open = r; }); return () => open(); },
    failSaves: (e: Error | undefined) => { saveError = e; },
    answerHeads: (a: number | undefined) => { headAnswer = a; },
    headAsks: () => headAsks,
  };
}

describe('QuorumWriteGate — the next own block only once the one before is on the publish quorum', () => {
  it('writes on a head the quorum holds, then saves and publishes what was written', async () => {
    const r = rig();
    r.held.add('h0');
    expect((await r.gate.run(ME, r.write()))?.hash).toBe('h1');
    expect(r.log).toEqual(['ask h0', 'write', 'save h1', 'saved h1', 'publish h1']);
  });

  it('refuses on a head the quorum does not hold, sends that head again, and never calls the write', async () => {
    const r = rig();
    expect(await r.gate.run(ME, r.write())).toBeUndefined();
    expect(r.log).toEqual(['ask h0', 'publish h0']);
    expect(r.chain).toHaveLength(1);
  });

  it('asks about an unconfirmed head no sooner than its interval, doubling to the cap: relays down for hours stay bounded', async () => {
    const r = rig();
    const asks = () => r.log.filter(l => l.startsWith('ask')).length;
    await r.gate.run(ME, r.write());
    await r.gate.run(ME, r.write());
    expect(asks()).toBe(1);                       // inside the first interval: refused without a request
    const gaps: number[] = [];
    let last = 0;
    for (let ms = 0; ms < 4 * 3_600_000; ms += 1_000) {
      r.advance(1_000);
      await r.gate.run(ME, r.write());
      if (asks() > gaps.length + 1) { gaps.push(ms + 1_000 - last); last = ms + 1_000; }
    }
    expect(gaps[0]).toBe(FIRST_ASK_MS);
    expect(gaps[1]).toBe(2 * FIRST_ASK_MS);
    expect(Math.max(...gaps)).toBe(MAX_ASK_INTERVAL_MS);
    expect(asks()).toBeLessThan(60);              // four hours of a 1 s loop
    expect(r.chain).toHaveLength(1);
  });

  it('a confirmed head is never asked about again', async () => {
    const r = rig();
    r.held.add('h0');
    await r.gate.run(ME, async () => 'nothing written');
    await r.gate.run(ME, async () => 'nothing written');
    expect(r.log.filter(l => l.startsWith('ask'))).toEqual(['ask h0']);
    r.gate.confirm(ME, 'h0');
    expect(await r.gate.run(ME, r.write())).toBeDefined();
    expect(r.log.filter(l => l.startsWith('ask'))).toEqual(['ask h0']);
  });

  it('the block just written is not built on until the quorum holds it, and is first asked about after FIRST_ASK_MS', async () => {
    const r = rig();
    r.held.add('h0');
    await r.gate.run(ME, r.write());
    r.log.length = 0;
    expect(await r.gate.run(ME, r.write())).toBeUndefined();
    expect(r.log).toEqual([]);                    // no request right after the write
    r.advance(FIRST_ASK_MS);
    expect(await r.gate.run(ME, r.write())).toBeUndefined();
    expect(r.log).toEqual(['ask h1', 'publish h1']);
    r.held.add('h1');
    r.advance(2 * FIRST_ASK_MS);
    expect((await r.gate.run(ME, r.write()))?.hash).toBe('h2');
  });

  it('one write at a time: the second starts only once the first is saved, and judges the head the first wrote', async () => {
    const r = rig();
    r.held.add('h0');
    const open = r.holdSaves();
    const first = r.gate.run(ME, r.write('first'));
    const second = r.gate.run(ME, r.write('second'));
    await new Promise(done => setTimeout(done, 10));
    expect(r.log).toEqual(['ask h0', 'first', 'save h1']);
    open();
    expect((await first)?.hash).toBe('h1');
    expect(await second).toBeUndefined();          // h1 is not on the quorum: no h2 on one confirmation
    expect(r.log).not.toContain('second');
  });

  it('a write that throws still has what it wrote saved, and frees the chain', async () => {
    const r = rig();
    r.held.add('h0');
    await expect(r.gate.run(ME, async () => { r.add(); throw new Error('boom'); })).rejects.toThrow('boom');
    expect(r.log).toContain('saved h1');
    r.held.add('h1'); r.advance(FIRST_ASK_MS);
    expect(await r.gate.run(ME, r.write())).toBeDefined();
  });

  it('an empty chain writes without asking', async () => {
    const r = rig({ blocks: 0 });
    expect(await r.gate.run(ME, async () => 'first')).toBe('first');
    expect(r.log).toEqual([]);
  });

  it('another account is not governed: its write runs while ours is refused', async () => {
    const r = rig();
    expect(await r.gate.run('someone-else', async () => 'x')).toBe('x');
    expect(r.log).toEqual([]);
  });

  it('stop: a waiting write never runs, the one under way is saved before stop resolves, and nothing is asked after', async () => {
    const r = rig();
    r.held.add('h0');
    const open = r.holdSaves();
    const first = r.gate.run(ME, r.write('first'));
    const waiting = r.gate.run(ME, r.write('waiting'));
    await new Promise(done => setTimeout(done, 10));
    let stopped = false;
    const stopping = r.gate.stop().then(() => { stopped = true; });
    await new Promise(done => setTimeout(done, 10));
    expect(stopped).toBe(false);
    open();
    await stopping;
    expect(r.log).toContain('saved h1');
    expect(await first).toBeDefined();
    expect(await waiting).toBeUndefined();
    expect(await r.gate.run(ME, r.write('after'))).toBeUndefined();
    expect(await r.gate.relayHeadIndex(ME)).toBeUndefined();
    expect(r.log.filter(l => l === 'waiting' || l === 'after')).toEqual([]);
  });

  it('stop() while the quorum is being asked: the write never runs', async () => {
    const r = rig();
    r.held.add('h0');
    const open = r.holdAsks();
    const running = r.gate.run(ME, r.write());
    await new Promise(done => setTimeout(done, 10));
    const stopping = r.gate.stop();
    open();
    expect(await running).toBeUndefined();
    await stopping;
    expect(r.chain).toHaveLength(1);
  });

  it('a refused head is said on each ask, never between asks, with how long every write has waited', async () => {
    const r = rig();
    await r.gate.run(ME, r.write());
    expect(r.said).toHaveLength(1);
    expect(r.said[0]).toMatch(/own chain #0 is not on the publish quorum .* after 0 s/);
    await r.gate.run(ME, r.write());
    expect(r.said).toHaveLength(1);              // inside the interval: no request, nothing said
    r.advance(FIRST_ASK_MS);
    await r.gate.run(ME, r.write());
    expect(r.said).toHaveLength(2);
    expect(r.said[1]).toMatch(/after 2 s/);
    expect(r.gate.waiting(ME)).toEqual({ index: 0, waitedMs: FIRST_ASK_MS });
    r.held.add('h0');
    r.advance(2 * FIRST_ASK_MS);
    await r.gate.run(ME, r.write());
    expect(r.gate.waiting(ME)).toBeUndefined();   // just written, not refused: an idle node is not a stalled one
  });

  it('a refused head dated past the relays\' future limit is said to be a clock problem', async () => {
    const r = rig();
    Object.assign(r.chain[0]!, { timestamp: Date.now() + 10 * 60_000 });
    await r.gate.run(ME, r.write());
    expect(r.said[0]).toMatch(/ahead of this clock.*system clock/);
    const near = rig();
    Object.assign(near.chain[0]!, { timestamp: Date.now() + 60_000 });
    await near.gate.run(ME, near.write());
    expect(near.said[0]).not.toMatch(/clock/);
  });

  it('a save that fails is said, never thrown, not published; the next ask sends the head again', async () => {
    const r = rig();
    r.held.add('h0');
    r.failSaves(new Error('EIO: i/o error'));
    expect((await r.gate.run(ME, r.write()))?.hash).toBe('h1');
    expect(r.said).toEqual([expect.stringMatching(/#1 not saved: EIO/)]);
    expect(r.log).not.toContain('publish h1');
    r.failSaves(undefined);
    r.advance(FIRST_ASK_MS);
    expect(await r.gate.run(ME, r.write())).toBeUndefined();
    expect(r.log.slice(-2)).toEqual(['ask h1', 'publish h1']);
  });

  it('the relays\' head, too few answering: asked again only after a doubling interval; an answer resets it', async () => {
    const r = rig();
    r.answerHeads(undefined);
    expect(await r.gate.relayHeadIndex(ME)).toBeUndefined();
    expect(await r.gate.relayHeadIndex(ME)).toBeUndefined();
    expect(r.headAsks()).toBe(1);
    r.advance(FIRST_ASK_MS);
    await r.gate.relayHeadIndex(ME);
    r.advance(FIRST_ASK_MS);
    await r.gate.relayHeadIndex(ME);
    expect(r.headAsks()).toBe(2);                 // the second interval is twice the first
    r.advance(FIRST_ASK_MS);
    r.answerHeads(4);
    expect(await r.gate.relayHeadIndex(ME)).toBe(4);
    expect(await r.gate.relayHeadIndex(ME)).toBe(4);
    expect(r.headAsks()).toBe(4);
    r.answerHeads(undefined);
    await r.gate.relayHeadIndex(ME);
    r.advance(FIRST_ASK_MS);
    await r.gate.relayHeadIndex(ME);
    expect(r.headAsks()).toBe(6);                 // a new silence starts again at the first interval
    await r.gate.relayHeadIndex('someone-else');
    await r.gate.relayHeadIndex('someone-else');
    expect(r.headAsks()).toBe(8);                 // not this gate's chain: passed through
  });

  it('a block lost on the way is sent again with nothing more to write, backing off, until the quorum holds it', async () => {
    const r = rig();
    r.held.add('h0');
    await r.gate.run(ME, r.write());
    r.log.length = 0;
    await r.idle(FIRST_ASK_MS);
    expect(r.log).toEqual(['ask h1', 'publish h1']);
    await r.idle(4 * 3_600_000);
    const asks = r.log.filter(l => l === 'ask h1').length;
    expect(asks).toBeGreaterThan(40);
    expect(asks).toBeLessThan(60);                // bounded by the same backoff as a writer's asks
    expect(r.gate.waiting(ME)?.index).toBe(1);
    r.held.add('h1');
    await r.idle(MAX_ASK_INTERVAL_MS);
    expect(r.gate.waiting(ME)).toBeUndefined();
    r.log.length = 0;
    await r.idle(3_600_000);
    expect([r.log, r.timers, r.chain.length]).toEqual([[], [], 2]);   // held: nothing left to ask, nothing written
  });

  it('a writer that asks before the timer replaces it, and a timer that fires a moment early still asks', async () => {
    const r = rig();
    await r.gate.run(ME, r.write());
    r.advance(FIRST_ASK_MS);
    await r.gate.run(ME, r.write());
    expect(r.timers).toHaveLength(1);
    r.log.length = 0;
    r.advance(2 * FIRST_ASK_MS - 1);
    r.timers.shift()!.fn();
    await new Promise(done => setTimeout(done, 0));
    expect(r.log).toEqual(['ask h0', 'publish h0']);
    expect(r.timers).toHaveLength(1);
  });

  it('settle at start: a head short of the quorum is sent again without a write', async () => {
    const r = rig();
    await r.gate.settle(ME);
    expect(r.log).toEqual(['ask h0', 'publish h0']);
    expect(r.timers).toHaveLength(1);
  });

  it('one timer per chain: a new head replaces the old one\'s, confirming an older block leaves it, stop() clears it', async () => {
    const r = rig();
    r.held.add('h0');
    await r.gate.run(ME, r.write());
    r.held.add('h1'); r.advance(FIRST_ASK_MS);
    await r.gate.run(ME, r.write());
    expect(r.timers).toHaveLength(1);
    r.gate.confirm(ME, 'h1');                     // h2 still waits
    expect(r.timers).toHaveLength(1);
    await r.idle(FIRST_ASK_MS);
    expect(r.log.slice(-2)).toEqual(['ask h2', 'publish h2']);
    await r.gate.stop();
    expect(r.timers).toEqual([]);
  });

  it('no gate (the browser): exactly the write', async () => {
    expect(await gated(undefined, ME, async () => 3)).toBe(3);
  });
});
