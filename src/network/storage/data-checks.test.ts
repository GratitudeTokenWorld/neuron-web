import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustodySignals } from '../../engine/content/custody';
import { FAILURES_BEFORE_EVICTION } from '../../engine/content/custody-sampling';
import { DATA_CHECK_BYTES, DATA_CHECK_SHARE, DATA_BUDGET_MS, DataCheckMemory, dataCheckShare, runDataChecks, streak, type DataCheckDeps } from './data-checks';
import { CHECKS_PER_HOLDER, COVER_SWEEPS, FULL_PASS_EVERY, runSpotChecks, SpotCheckMemory, type SpotCheckDeps } from './spot-checks';
import { PeerRefusal } from '../smoke-store';
import type { TrackedCid } from './types';

afterEach(() => vi.restoreAllMocks());

const ROOT = 'root', PARTS = ['part-0', 'part-1', 'part-2'];
const made = new Map<string, Uint8Array>();
/** A fresh copy each time: some tests damage it. */
const bytesOf = (cid: string) => {
  const key = cid.slice(-1);
  if (!made.has(key)) made.set(key, Uint8Array.from({ length: 100_000 }, (_, i) => (i * 7 + key.charCodeAt(0)) % 251));
  return made.get(key)!.slice();
};

/** `holders`: what each has of a part; null = "not found", an error = no answer. `local`: the parts this device has itself. */
function setup(holders: Record<string, (cid: string) => Uint8Array | null | Error>, local: string[] = PARTS, damaged: Record<string, Uint8Array> = {}) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const tracked: TrackedCid = { ownerPub: 'me', confirmedProviders: new Set(Object.keys(holders)), additionalCids: [...PARTS], lastDistributed: 5 };
  const asked: Array<{ pub: string; cid: string; start: number; end: number }> = [], whole: string[] = [], replaced: Array<[string, Uint8Array]> = [];
  const give = (pub: string, cid: string) => {
    const b = holders[pub]!(cid);
    if (b === null) throw new Error('returned 404');
    if (b instanceof Error) throw b;
    return b;
  };
  const signals = new CustodySignals();
  let next = 0;
  const draws: number[] = [];
  const deps: DataCheckDeps = {
    ledger: { providerLedger: { get: ((pub: string) => ({ pub, smokeAddr: pub })) as never } },
    store: {
      isStarted: () => true,
      getBlock: async cid => damaged[cid] ?? (local.includes(cid) ? bytesOf(cid) : null),
      replaceBlock: async (cid, b) => { replaced.push([cid, b]); },
      fetchBlockFromProvider: async (pub, cid) => { whole.push(pub); return give(pub, cid); },
      fetchRangeFromProvider: async (pub, cid, start, end) => { asked.push({ pub, cid, start, end }); return give(pub, cid).slice(start, end); },
      verifyBlockIntegrity: async (cid, b) => String(b) === String(bytesOf(cid)),
    },
    trackedCids: new Map([[ROOT, tracked]]),
    cidStuckCount: new Map([[ROOT, 3]]),
    signals,
    pauseStandingOf: () => 'serving',
    isThere: () => true,
    memory: new DataCheckMemory(),
    // Due, then whatever the test queued; the middle otherwise.
    random: () => next++ === 0 ? 0 : draws.shift() ?? 0.5,
  };
  return { deps, tracked, signals, asked, whole, replaced, draws, run: () => { next = 0; return runDataChecks(deps); } };
}

describe('the data of a file, not only its root', () => {
  it('a holder that kept the root and dropped the parts loses its place, though the root is served every time', async () => {
    const t = setup({ good: bytesOf, cheat: () => null });
    const roots = {
      ...t.deps, localKeys: new Map([['me', {}]]), store: { ...t.deps.store, fetchBlockFromProvider: async () => new Uint8Array(1), verifyBlockIntegrity: async () => true },
      recordCoFailure: () => {}, recordProbe: () => {}, liveHolderCount: () => 99, handleReceipt: async () => {}, reconsider: () => {}, memory: new SpotCheckMemory(), localDeviceId: () => 'x',
    } as unknown as SpotCheckDeps;
    (roots.ledger.providerLedger as unknown as { liveness: unknown }).liveness = { record: () => {} };
    for (let i = 0; i < FAILURES_BEFORE_EVICTION; i++) {
      expect(t.tracked.confirmedProviders.has('cheat')).toBe(true);
      await runSpotChecks(roots).catch(() => {});
      expect(t.signals.failuresOf(ROOT, 'cheat')).toBe(0);
      await t.run();
    }
    expect([...t.tracked.confirmedProviders]).toEqual(['good']);
    expect(t.tracked.lastDistributed).toBe(0);
    expect(t.deps.cidStuckCount.has(ROOT)).toBe(false);
  });

  it('wrong bytes cost the place at once', async () => {
    const t = setup({ good: bytesOf, liar: cid => bytesOf(cid).fill(0) });
    await t.run();
    expect([...t.tracked.confirmedProviders]).toEqual(['good']);
  });

  it('"not found" costs the place at once, silence does not', async () => {
    const t = setup({ good: bytesOf, off: () => new Error('timeout'), gone: () => new PeerRefusal('404') });
    await t.run();
    expect([...t.tracked.confirmedProviders]).toEqual(['good', 'off']);
  });

  it('an answer shorter than asked is wrong too', async () => {
    const t = setup({ short: cid => bytesOf(cid).slice(0, 45_000) });
    await t.run();
    expect(t.tracked.confirmedProviders.size).toBe(0);
  });

  it('asks a random place of a random part, never past its end', async () => {
    const t = setup({ good: bytesOf });
    t.draws.push(0.99, 0.999999);
    await t.run();
    expect(t.asked).toEqual([{ pub: 'good', cid: 'part-2', start: 100_000 - DATA_CHECK_BYTES, end: 100_000 }]);
    t.draws.push(0, 0);
    await t.run();
    expect(t.asked[1]).toEqual({ pub: 'good', cid: 'part-0', start: 0, end: DATA_CHECK_BYTES });
  });

  it('one failure is not enough, makes the file due at the next sweep, and a right answer clears it', async () => {
    let down = true;
    const t = setup({ flaky: cid => down ? new Error('timeout') : bytesOf(cid) });
    await t.run();
    expect(t.tracked.confirmedProviders.has('flaky')).toBe(true);
    down = false;
    t.deps.random = () => 0.9;            // not due by chance
    await runDataChecks(t.deps);
    expect(t.asked).toHaveLength(2);
    expect(t.signals.failuresOf(streak(ROOT), 'flaky')).toBe(0);
    await runDataChecks(t.deps);
    expect(t.asked).toHaveLength(2);
  });

  it('is due in about the share of sweeps it states', async () => {
    const t = setup({ good: bytesOf });
    let seed = 1;
    t.deps.random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < 1200; i++) await runDataChecks(t.deps);
    expect(t.asked.length / 1200).toBeGreaterThan(DATA_CHECK_SHARE * 0.8);
    expect(t.asked.length / 1200).toBeLessThan(DATA_CHECK_SHARE * 1.2);
  });

  /** `files` files of three parts, all here, at the holders `at` names; `lost`: whose parts are gone. */
  function many(files: number, at: (i: number) => string[], lost: (pub: string) => boolean) {
    const t = setup({});
    t.deps.trackedCids.clear();
    for (let i = 0; i < files; i++) t.deps.trackedCids.set(`f${i}`, { ...t.tracked, confirmedProviders: new Set(at(i)) });
    t.deps.store.fetchRangeFromProvider = async (pub, cid, start, end) => {
      t.asked.push({ pub, cid, start, end });
      if (lost(pub)) throw new Error('404');
      return bytesOf(cid).slice(start, end);
    };
    let seed = 7;
    t.deps.random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    return t;
  }

  it('counts the files at the HOLDER: one that has few of a big owner is asked as often as one of a small owner', async () => {
    const t = many(400, i => [`h${i % 100}`], () => false);   // 4 files each
    for (let i = 0; i < 60; i++) await runDataChecks(t.deps);
    expect(t.asked.length / 60 / 400).toBeGreaterThan(DATA_CHECK_SHARE * 0.9);
  });

  it('one miss makes every other file of that holder due, and nobody else\'s, once a day at most', async () => {
    const t = many(400, () => ['good', 'cheat'], pub => pub === 'cheat');
    let sweeps = 0;
    while (!t.signals.failuresOf(streak('f0'), 'cheat') && sweeps++ < 40) await runDataChecks(t.deps);
    await runDataChecks(t.deps);
    await runDataChecks(t.deps);
    expect([...t.deps.trackedCids.values()].some(x => x.confirmedProviders.has('cheat'))).toBe(false);
    expect(t.asked.filter(x => x.pub === 'good').length).toBeLessThan(400);
    t.deps.memory.pass.set('good', { began: t.deps.memory.sweep, left: new Set() });
    t.signals.recordFailure(streak('f0'), 'good');
    t.asked.length = 0;
    await runDataChecks(t.deps);
    expect(t.asked.length).toBeLessThan(40);
    expect(FULL_PASS_EVERY).toBeGreaterThan(1);
  });

  it('files whose parts are not here take turns at the one fetch of a sweep', async () => {
    const t = many(20, () => ['good'], () => false);
    t.deps.store.getBlock = async () => null;
    const fetched = new Set<string>();
    for (const [cid, x] of t.deps.trackedCids) x.additionalCids = [`${cid}-part`];
    t.deps.store.fetchBlockFromProvider = async (_, cid) => { fetched.add(cid); return bytesOf(cid); };
    for (let i = 0; i < 200; i++) await runDataChecks(t.deps);
    expect(fetched.size).toBe(20);
  });

  it('a holder that is away does not lose its place file by file', async () => {
    const t = many(50, () => ['away'], () => true);
    t.deps.isThere = () => false;
    for (let i = 0; i < 100; i++) await runDataChecks(t.deps);
    expect(t.asked).toEqual([]);
  });

  it('a holder that lets every question wait costs one sweep a bounded time', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const t = many(1000, () => ['slow'], () => true);
    const ask = t.deps.store.fetchRangeFromProvider;
    t.deps.store.fetchRangeFromProvider = async (...a) => { now += 8_000; return ask(...a); };
    for (let i = 0; i < 5; i++) {
      const began = now;
      await runDataChecks(t.deps);
      // The files due by chance (six or so of 1,000) come on top of the budget.
      expect(now - began).toBeLessThan(DATA_BUDGET_MS + 30 * 8_000);
    }
  });

  it('a holder of many files is checked for a few a sweep, each about weekly; one of few files as before', () => {
    expect(dataCheckShare(1)).toBe(DATA_CHECK_SHARE);
    expect(dataCheckShare(24)).toBe(DATA_CHECK_SHARE);
    expect(dataCheckShare(400) * 400).toBeCloseTo(CHECKS_PER_HOLDER + 1);   // 2 blind + 3 oldest
    expect(dataCheckShare(100_000)).toBeCloseTo(1 / COVER_SWEEPS, 4);
  });

  it('a paused holder, and one whose root just failed, are left to the rules that count them out', async () => {
    const t = setup({ paused: () => null, down: () => null, good: bytesOf });
    t.deps.pauseStandingOf = p => p === 'paused' ? 'paused' : 'serving';
    t.signals.recordFailure(ROOT, 'down');
    await t.run();
    expect(t.asked.map(a => a.pub)).toEqual(['good']);
  });

  it('without the part here: one holder gives it whole, hash-checked, and the others are compared with it', async () => {
    const t = setup({ a: bytesOf, b: bytesOf, liar: cid => bytesOf(cid).fill(1) }, []);
    t.draws.push(0, 0);                   // part-0, whole from the first holder
    await t.run();
    expect(t.whole).toEqual(['a']);
    expect([...t.tracked.confirmedProviders]).toEqual(['a', 'b']);
  });

  it('a holder that gives a wrong whole part loses its place, and nobody is judged by it', async () => {
    const t = setup({ liar: cid => bytesOf(cid).fill(1), good: bytesOf }, []);
    t.draws.push(0, 0);
    await t.run();
    expect([...t.tracked.confirmedProviders]).toEqual(['good']);
    expect(t.asked).toEqual([]);
  });

  it('fetches at most one whole part a sweep, however many files are due', async () => {
    const t = setup({ good: bytesOf }, []);
    for (let i = 0; i < 5; i++) t.deps.trackedCids.set(`other-${i}`, { ...t.tracked, confirmedProviders: new Set(['good']) });
    t.deps.random = () => 0;
    await runDataChecks(t.deps);
    expect(t.whole).toHaveLength(1);
  });

  // Without the hash of the local copy, one flipped bit here would cost a file every good copy it has.
  it.each([
    ['one bit flipped', (b: Uint8Array) => { b[50_000]! ^= 1; return b; }],
    ['cut short', (b: Uint8Array) => b.slice(0, 20_000).fill(9)],
    ['longer than it was', () => new Uint8Array(400_000)],
  ])('its own copy damaged (%s): nobody is blamed, and a verified one takes its place', async (_, damage) => {
    const t = setup({ a: bytesOf, b: bytesOf, silent: () => null }, PARTS, { 'part-1': damage(bytesOf('part-1')) });
    t.draws.push(0.5, 0.45, 0);           // part-1, across the flipped byte, the whole part from the first holder
    await t.run();
    expect([...t.tracked.confirmedProviders]).toEqual(['a', 'b', 'silent']);
    expect(t.signals.failuresOf(streak(ROOT), 'silent')).toBe(0);
    expect(t.replaced).toEqual([['part-1', bytesOf('part-1')]]);
  });

  it('its own copy damaged, and the holder asked for a good one lies: that one goes, nothing is replaced', async () => {
    const t = setup({ liar: cid => bytesOf(cid).fill(1), good: bytesOf }, PARTS, { 'part-1': new Uint8Array(100_000) });
    t.draws.push(0.5, 0.45, 0);
    await t.run();
    expect([...t.tracked.confirmedProviders]).toEqual(['good']);
    expect(t.replaced).toEqual([]);
  });

  it('an emptied local copy is not a copy', async () => {
    const t = setup({ a: bytesOf, b: bytesOf }, PARTS, { 'part-1': new Uint8Array(0) });
    await t.run();
    expect(t.whole).toHaveLength(1);
    expect(t.asked).toHaveLength(1);
  });

  it('forgetting a file forgets its data failures', () => {
    const s = new CustodySignals();
    s.recordFailure(streak(ROOT), 'p');
    s.forget(ROOT);
    expect(s.failuresOf(streak(ROOT), 'p')).toBe(0);
  });
});
