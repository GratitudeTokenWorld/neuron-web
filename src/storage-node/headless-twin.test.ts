import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchTwin, type TwinWatch } from './headless-twin';
import { presencePayload, type SignedPresence } from '../engine/content/presence';
import { generateKeyPair, sign, type KeyPair } from '../engine/core/keys';

const MIN = 60_000;
const key: KeyPair = generateKeyPair();
const watches: TwinWatch[] = [];
afterEach(() => { for (const w of watches.splice(0)) w.stop(); vi.useRealTimers(); });

/** One relay as relay/presence.ts keeps it: the newest beacon of the key. */
class Relay {
  held: SignedPresence | undefined;
  up = true;
  post(e: SignedPresence) { if (!this.held || e.beacon.ts > this.held.beacon.ts) this.held = e; }
  ask() { return this.up && this.held ? [this.held] : []; }
}
const beacon = (addr: string, ts: number, by = key, pub = key.pub): SignedPresence => {
  const b = { pub, smokeAddr: addr, ts };
  return { beacon: b, signature: sign(presencePayload(b), by.priv) };
};

/** A node as the program runs it: posts at the start and every 30 min, looks every 5 min. `clock`: how far its clock is off. */
function node(addr: string, relays: Relay[], clock = () => 0) {
  const t0 = Date.now(), stops: string[] = [], logs: string[] = [];
  const now = () => Date.now() + clock();
  let posts = 0;
  const post = async () => { posts++; const e = beacon(addr, now()); for (const r of relays) if (r.up) r.post(e); };
  const timer = setInterval(() => void post(), 30 * MIN);
  const w = watchTwin({
    pub: key.pub, address: async () => addr, ask: async () => relays.flatMap(r => r.ask()), repost: post,
    onTwin: why => { stops.push(why); clearInterval(timer); }, log: m => logs.push(m), now, elapsed: () => Date.now() - t0, everyMs: 5 * MIN,
  });
  watches.push(w);
  void post();
  return { w, stops, logs, posts: () => posts, end: () => { w.stop(); clearInterval(timer); } };
}
const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('two copies of one disk running at once', () => {
  it.each([['a', 'b'], ['b', 'a']])('started at the same moment (%s, %s): exactly one stops, within 25 min, and the other is not disturbed after', async (x, y) => {
    vi.useFakeTimers();
    const relays = [new Relay(), new Relay()];
    const one = node(x, relays), two = node(y, relays);
    await run(25 * MIN);
    const [low, high] = x < y ? [one, two] : [two, one];
    expect([low.stops.length, high.stops.length]).toEqual([0, 1]);
    expect(high.stops[0]).toMatch(/another copy of this node is running/);
    await run(2 * 60 * MIN);
    expect(low.stops).toEqual([]);
    expect(low.w.suspected()).toBe(false);
  });

  it.each([['a', 'b'], ['b', 'a']])('a copy (%s) started long after the original (%s), which has written nothing since: one stops within 20 min', async (copy, original) => {
    vi.useFakeTimers();
    const relays = [new Relay(), new Relay()];
    const first = node(original, relays);
    await run(4 * 60 * MIN + 17 * MIN);
    expect(first.logs).toEqual([]);
    const second = node(copy, relays);
    await run(20 * MIN);
    expect(first.stops.length + second.stops.length).toBe(1);
  });

  it('three copies: one is left', async () => {
    vi.useFakeTimers();
    const relays = [new Relay()];
    const all = ['c', 'a', 'b'].map(a => node(a, relays));
    await run(3 * 60 * MIN);
    expect(all.map(n => n.stops.length)).toEqual([1, 0, 1]);
  });

  it('while it is not settled, nothing may go on the chain', async () => {
    vi.useFakeTimers();
    const relays = [new Relay()];
    const one = node('a', relays);
    await run(12 * MIN);
    expect(one.w.suspected()).toBe(false);
    relays[0]!.post(beacon('b', Date.now()));
    await run(5 * MIN);
    expect(one.w.suspected()).toBe(true);
    await run(5 * MIN);   // its own beacon is the newest again and nothing answered it
    expect(one.w.suspected()).toBe(false);
    expect(one.stops).toEqual([]);
  });
});

describe('one node alone never stops', () => {
  it('restarted again and again, the last run\'s beacons still held', async () => {
    vi.useFakeTimers();
    const relays = [new Relay(), new Relay()];
    for (const addr of ['a', 'z', 'b', 'y', 'c']) {
      const n = node(addr, relays);
      await run(41 * MIN);
      expect([n.stops, n.logs]).toEqual([[], []]);
      n.end();
    }
  });

  it('a board without a clock battery: starts in the past, or an hour behind the last run, and is put right later', async () => {
    vi.useFakeTimers();
    for (const behind of [-50 * 365 * 24 * 60 * MIN, -60 * MIN, -2 * MIN]) {
      const relays = [new Relay(), new Relay()];
      relays[0]!.post(beacon('last', Date.now() - MIN));
      relays[1]!.post(beacon('last', Date.now() - 31 * MIN));   // it missed the last one
      let off = behind;
      const n = node('z', relays, () => off);
      await run(9 * MIN);
      off = 0;
      await run(2 * 60 * MIN);
      expect(n.stops, String(behind)).toEqual([]);
    }
  });

  it('relays that lie: a beacon somebody else signed, an old one replayed, one dated ahead, and rubbish', async () => {
    vi.useFakeTimers();
    const relays = [new Relay()];
    const thief = generateKeyPair(), old = beacon('a', Date.now() - 5 * MIN);
    const n = node('z', relays);
    let i = 0;
    vi.spyOn(relays[0]!, 'ask').mockImplementation(() => {
      const ts = Date.now() - 1_000 + i++;
      return [beacon('a', ts, thief), beacon('a', ts, thief, thief.pub), old, beacon('a', Date.now() + 10 * MIN + i), null, {}, { beacon: { pub: key.pub, ts } }, 'x'] as SignedPresence[];
    });
    await run(60 * MIN);
    expect([n.stops, n.logs]).toEqual([[], []]);
  });

  it('one true beacon shown for ever proves nobody: it must be signed again', async () => {
    vi.useFakeTimers();
    const relays = [new Relay()];
    const n = node('z', relays);
    await run(3 * MIN);
    const once = beacon('a', Date.now());
    vi.spyOn(relays[0]!, 'ask').mockImplementation(() => [once]);
    await run(3 * 60 * MIN);
    expect(n.stops).toEqual([]);
  });

  it('no relay answers, or asking fails: nothing happens, and it looks again', async () => {
    vi.useFakeTimers();
    const logs: string[] = [], ask = vi.fn(async (): Promise<unknown[]> => { throw new Error('offline'); });
    watches.push(watchTwin({ pub: key.pub, address: async () => 'z', ask, repost: async () => {}, onTwin: () => { throw new Error('stopped'); }, log: m => logs.push(m), everyMs: MIN }));
    await run(3 * MIN);
    expect(ask).toHaveBeenCalledTimes(4);
    expect(logs[0]).toMatch(/offline/);
  });
});
