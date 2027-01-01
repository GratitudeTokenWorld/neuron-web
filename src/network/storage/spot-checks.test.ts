import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { verifyReceipt } from '../storage-signing';
import { CustodySignals } from '../../engine/content/custody';
import { FAILURES_BEFORE_EVICTION } from '../../engine/content/custody-sampling';
import { BLIND_CHECKS, CHECKS_PER_HOLDER, checksFor, COVER_SWEEPS, FULL_PASS_EVERY, HOLDER_BUDGET_MS, runSpotChecks, SpotCheckMemory, type SpotCheckDeps } from './spot-checks';
import { PeerRefusal } from '../smoke-store';
import type { StorageReceipt, TrackedCid } from './types';

afterEach(() => vi.restoreAllMocks());

let owner: KeyPair, ownerPub: string;
beforeAll(async () => {
  owner = await appKeyPair();
  ownerPub = engineAccountId(owner.priv);
});

const HOLDER = 'holder-pub';
const CID = 'bafy-own-cid';

function setup(store: Partial<SpotCheckDeps['store']>) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const tracked: TrackedCid = { ownerPub, confirmedProviders: new Set([HOLDER]), additionalCids: [], lastDistributed: 5 };
  /** Receipts recorded here — the only place one goes since D8 (no topic, no recipient). */
  const recorded: StorageReceipt[] = [];
  const liveness = vi.fn();
  const coFailure = vi.fn();
  const handleReceipt = vi.fn(async (r: StorageReceipt) => { recorded.push(r); });
  const signals = new CustodySignals();
  const deps = {
    ledger: {
      getStorageProviders: () => [],
      providerLedger: { get: (pub: string) => (pub === HOLDER ? { pub: HOLDER, smokeAddr: 'holder-addr' } : undefined), liveness: { record: liveness } },
    },
    store: { isStarted: () => true, ...store },
    localKeys: new Map([[ownerPub, owner]]),
    trackedCids: new Map([[CID, tracked]]),
    cidStuckCount: new Map([[CID, 3]]),
    signals,
    recordCoFailure: coFailure,
    recordProbe: vi.fn(),
    liveHolderCount: () => 99,          // fully replicated: no unconfirmed probing
    handleReceipt,
    reconsider: vi.fn(),
    localDeviceId: () => 'this-device',
    memory: new SpotCheckMemory(),
  } as unknown as SpotCheckDeps;
  return { deps, tracked, recorded, liveness, coFailure, handleReceipt, signals };
}

describe('runSpotChecks — a tampered holder', () => {
  it('is recorded as a failure, THEN evicted', async () => {
    const t = setup({
      fetchBlockFromProvider: async () => new Uint8Array([1, 2, 3]),
      verifyBlockIntegrity: async () => false,
    });
    await runSpotChecks(t.deps);

    // The receipt the comment promised: signed, failed, about this holder —
    // recorded here, with no network handle to tell anyone else (D8).
    expect(t.recorded).toHaveLength(1);
    const r = t.recorded[0]!;
    expect(r).toMatchObject({ providerPub: HOLDER, requesterPub: ownerPub, cid: CID, success: false, latencyMs: 9999 });
    expect(verifyReceipt(r)).toBe(true);
    expect('net' in t.deps).toBe(false);
    // Lease and co-failure evidence recorded.
    expect(t.liveness).toHaveBeenCalledWith(HOLDER, false);
    expect(t.coFailure).toHaveBeenCalledWith(HOLDER, false);
    // And evicted at once, with repair unblocked.
    expect(t.tracked.confirmedProviders.has(HOLDER)).toBe(false);
    expect(t.tracked.lastDistributed).toBe(0);
    expect(t.deps.cidStuckCount.has(CID)).toBe(false);
  });
});

describe('runSpotChecks — an unreachable holder', () => {
  it('records a failure receipt for the failure that evicts it, too', async () => {
    const t = setup({ fetchBlockFromProvider: async () => { throw new Error('dial failed'); } });
    for (let i = 0; i < FAILURES_BEFORE_EVICTION; i++) await runSpotChecks(t.deps);
    expect(t.tracked.confirmedProviders.has(HOLDER)).toBe(false);
    // One receipt per failed check — including the evicting one.
    expect(t.recorded.map(r => r.success)).toEqual(Array(FAILURES_BEFORE_EVICTION).fill(false));
  });

  it('an unconfirmed provider failing a probe still gets no receipt', async () => {
    const t = setup({ fetchBlockFromProvider: async () => { throw new Error('dial failed'); } });
    t.tracked.confirmedProviders.clear();
    (t.deps as unknown as { liveHolderCount: () => number }).liveHolderCount = () => 0;
    (t.deps.ledger as unknown as { getStorageProviders: () => unknown[] }).getStorageProviders =
      () => [{ pub: HOLDER, smokeAddr: 'holder-addr', deviceId: 'other-device' }];
    await runSpotChecks(t.deps);
    expect(t.recorded).toEqual([]);
  });
});

/** Holders with files of ours: `has(pub, cid)` true = right bytes, 'wrong', 'gone' = "not found", 'away' = no answer. */
function shelf(files: number, pubs: string[], has: (pub: string, cid: string) => true | 'wrong' | 'gone' | 'away') {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const cids = Array.from({ length: files }, (_, i) => `file-${i}`);
  const trackedCids = new Map<string, TrackedCid>(cids.map(c => [c,
    { ownerPub, confirmedProviders: new Set(pubs), additionalCids: [], lastDistributed: 5 }]));
  const asked: Array<{ pub: string; cid: string }> = [];
  const lease: Array<[string, boolean]> = [], coFailure: Array<[string, boolean]> = [], reconsidered: string[] = [];
  const deps = {
    ledger: {
      getStorageProviders: () => [],
      providerLedger: { get: (pub: string) => ({ pub, smokeAddr: pub }), liveness: { record: (p: string, ok: boolean) => lease.push([p, ok]) } },
    },
    store: {
      isStarted: () => true,
      fetchBlockFromProvider: async (pub: string, cid: string) => {
        asked.push({ pub, cid });
        const h = has(pub, cid);
        if (h === 'gone') throw new PeerRefusal('404');
        if (h === 'away') throw new Error('timeout');
        return new Uint8Array([h === true ? 1 : 0]);
      },
      verifyBlockIntegrity: async (_: string, b: Uint8Array) => b[0] === 1,
    },
    localKeys: new Map([[ownerPub, owner]]), trackedCids, cidStuckCount: new Map(), signals: new CustodySignals(),
    recordCoFailure: (p: string, ok: boolean) => coFailure.push([p, ok]), recordProbe: () => {},
    liveHolderCount: () => 99, handleReceipt: async () => {}, reconsider: (c: string) => reconsidered.push(c),
    localDeviceId: () => 'me', memory: new SpotCheckMemory(),
  } as unknown as SpotCheckDeps;
  const run = async () => { asked.length = 0; lease.length = 0; coFailure.length = 0; reconsidered.length = 0; await runSpotChecks(deps); };
  return { deps, cids, trackedCids, asked, lease, coFailure, reconsidered, run };
}

describe('runSpotChecks — the work is per holder, not per file', () => {
  it('asks each holder for a few files, however many it has', async () => {
    const t = shelf(300, ['a', 'b'], () => true);
    await t.run();
    expect(t.asked.filter(x => x.pub === 'a')).toHaveLength(CHECKS_PER_HOLDER);
    expect(t.asked.filter(x => x.pub === 'b')).toHaveLength(CHECKS_PER_HOLDER);
    expect(checksFor(3)).toBe(3);
    expect(checksFor(COVER_SWEEPS * 10)).toBe(10 + BLIND_CHECKS);
  });

  it('comes round to every file within COVER_SWEEPS sweeps', async () => {
    const t = shelf(1000, ['a'], () => true);
    const seen = new Set<string>();
    for (let i = 0; i < COVER_SWEEPS; i++) { await t.run(); for (const x of t.asked) seen.add(x.cid); }
    expect(seen.size).toBe(1000);
  });

  it('one sweep says one thing about a holder: there, if it served anything', async () => {
    const t = shelf(4, ['a'], (_, cid) => (cid === 'file-2' ? 'gone' : true));
    await t.run();
    expect(t.lease).toEqual([['a', true]]);
    expect(t.coFailure).toEqual([['a', true]]);
  });

  it('a holder that is away is asked twice, not for every file, and one sweep does not end its lease', async () => {
    const t = shelf(500, ['a'], () => 'away');
    await t.run();
    expect(t.asked).toHaveLength(2);
    expect(t.lease).toEqual([['a', false]]);
    await t.run();
    expect(t.lease).toEqual([['a', false]]);
    // Its other files keep it as a holder that does not count (lease), so they count again when it returns.
    expect([...t.trackedCids.values()].filter(x => !x.confirmedProviders.has('a')).length).toBeLessThanOrEqual(2);
  });

  it('one "not found" is enough, one silence is not (DECISIONS 2026-12-28)', async () => {
    const t = shelf(2, ['a'], (_, cid) => (cid === 'file-0' ? 'gone' : 'away'));
    await t.run();
    expect(t.trackedCids.get('file-0')!.confirmedProviders.has('a')).toBe(false);
    expect(t.trackedCids.get('file-1')!.confirmedProviders.has('a')).toBe(true);
  });

  it('a holder that lost half of the files is found out in the sweep that meets the first loss, for all of them', async () => {
    const lost = (cid: string) => Number(cid.slice(5)) % 2 === 1;
    const t = shelf(200, ['a'], (_, cid) => (lost(cid) ? 'gone' : true));
    // A sample of four misses a half with chance 1/16.
    let sweeps = 0;
    while (t.asked.length <= CHECKS_PER_HOLDER && sweeps < 20) { await t.run(); sweeps++; }
    expect(t.asked).toHaveLength(200);
    expect([...t.trackedCids].filter(([c, x]) => lost(c) && x.confirmedProviders.has('a'))).toEqual([]);
    expect(t.lease).toEqual([['a', true]]);
    expect([...t.trackedCids].filter(([c, x]) => !lost(c) && !x.confirmedProviders.has('a'))).toEqual([]);
  });

  it('a holder that answers but has nothing left is out of every file in one sweep', async () => {
    const t = shelf(200, ['a'], () => 'gone');
    await t.run();
    expect(t.asked).toHaveLength(200);
    expect(t.lease).toEqual([['a', false]]);
    expect([...t.trackedCids.values()].some(x => x.confirmedProviders.has('a'))).toBe(false);
  });

  it('failing one file a sweep does not buy a full pass a sweep', async () => {
    let bad = '';
    const t = shelf(300, ['a'], (_, cid) => { if (!bad) bad = cid; return cid === bad ? 'gone' : true; });
    let passes = 0;
    for (let i = 0; i < FULL_PASS_EVERY; i++) { bad = ''; await t.run(); if (t.asked.length > 100) passes++; }
    expect(passes).toBe(1);
  });

  it('files nobody was asked about are still judged on what is known', async () => {
    const t = shelf(20, ['a'], () => true);
    await t.run();
    expect(t.reconsidered).toHaveLength(20 - CHECKS_PER_HOLDER);
    expect(t.reconsidered.some(c => t.asked.some(x => x.cid === c))).toBe(false);
  });

  it('remembers only pairs that still exist', async () => {
    const t = shelf(10, ['a', 'b'], () => true);
    for (let i = 0; i < 5; i++) await t.run();
    expect(t.deps.memory.asked.size).toBe(20);
    t.trackedCids.delete('file-0');
    for (const x of t.trackedCids.values()) x.confirmedProviders.delete('b');
    await t.run();
    expect(t.deps.memory.asked.size).toBe(9);
  });

  // The oldest-first part comes round in a fixed order, and a holder sees every question.
  it('a holder that keeps only the files due next is found out', async () => {
    const files = 400, kept = new Set<string>(), history: string[] = [];
    let cheating = false;
    const t = shelf(files, ['a'], (_, cid) => { history.push(cid); return !cheating || kept.has(cid) ? true : 'gone'; });
    const last = () => { const at = new Map(history.map((c, i) => [c, i])); return t.cids.slice().sort((x, y) => (at.get(x) ?? -1) - (at.get(y) ?? -1)); };
    for (let i = 0; i < COVER_SWEEPS; i++) await t.run();
    cheating = true;
    let sweeps = 0;
    while ([...t.trackedCids.values()].every(x => x.confirmedProviders.has('a')) && sweeps++ < 10) {
      kept.clear();
      for (const c of last().slice(0, 20)) kept.add(c);   // four sweeps ahead, to be generous
      await t.run();
    }
    expect(sweeps).toBeLessThan(5);
    expect([...t.trackedCids.values()].filter(x => x.confirmedProviders.has('a')).length).toBeLessThan(50);
  });

  it('a holder that serves one file and then lets the questions wait: bounded time, and its lease ends', async () => {
    let now = 1_000_000, first = true;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const t = shelf(1000, ['a'], () => { const f = first; first = false; if (!f) now += 8_000; return f ? true : 'away'; });
    for (let i = 0; i < FAILURES_BEFORE_EVICTION; i++) {
      first = true;
      const began = now;
      await t.run();
      expect(now - began).toBeLessThanOrEqual(HOLDER_BUDGET_MS);
      expect(t.lease).toEqual([['a', false]]);
    }
  });

  // The strategy that beat "stop after two silences in a row": serve what is open, one more, then say nothing.
  it('a holder cannot end the questions with silence: the half it lost is found out all the same', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const lost = (cid: string) => Number(cid.slice(5)) % 2 === 1;
    let served = 0;
    const t = shelf(1000, ['a'], (_, cid) => {
      if (!lost(cid) && (t.deps.signals.failuresOf(cid, 'a') > 0 || served === 0)) { served++; return true; }
      now += 8_000;
      return 'away';
    });
    let leases = 0;
    for (let i = 0; i < COVER_SWEEPS; i++) { served = 0; await t.run(); if (t.lease.some(([, ok]) => ok)) leases++; }
    const stillLost = [...t.trackedCids].filter(([c, x]) => lost(c) && x.confirmedProviders.has('a')).length;
    expect(stillLost === 0 || leases < COVER_SWEEPS / 2).toBe(true);
  });

  it('a server that cannot read its disk now loses one or two places, not every file', async () => {
    const t = shelf(300, ['a'], () => 'away');   // a 503 is no PeerRefusal (smoke-store.test.ts)
    await t.run();
    await t.run();
    expect([...t.trackedCids.values()].filter(x => !x.confirmedProviders.has('a')).length).toBeLessThanOrEqual(2);
    expect(t.deps.memory.fullPass.size).toBe(0);
  });

  it('a pass left unfinished goes on instead of starting again, and files that went leave it', async () => {
    const t = shelf(30, ['a'], () => true);
    t.deps.memory.fullPass.set('a', { began: -100, left: new Set(['file-1', 'file-2', 'no-longer-there']) });
    await t.run();
    expect(t.asked.map(x => x.cid)).toEqual(expect.arrayContaining(['file-1', 'file-2']));
    expect(t.asked.length).toBeLessThanOrEqual(CHECKS_PER_HOLDER + 2);
    expect(t.deps.memory.fullPass.get('a')!.left.size).toBe(0);
  });

  it('one that answers slowly gets its full pass in parts, over several sweeps', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let miss = true;
    const t = shelf(200, ['a'], () => { now += HOLDER_BUDGET_MS / 60; const m = miss; miss = false; return m ? 'gone' : true; });
    const seen = new Set<string>();
    let most = 0;
    for (let i = 0; i < 5; i++) { await t.run(); most = Math.max(most, t.asked.length); for (const x of t.asked) seen.add(x.cid); }
    expect(most).toBeLessThanOrEqual(61);
    expect(seen.size).toBe(200);
  });

  it('files the owner withdraws during the sweep say nothing about the holder', async () => {
    const t = shelf(300, ['a'], () => { t.trackedCids.clear(); return true; });
    await t.run();
    expect(t.asked).toHaveLength(1);
    expect(t.deps.memory.fullPass.size).toBe(0);
    expect(t.lease).toEqual([['a', true]]);
  });

  it('says who was there, for the data checks', async () => {
    const t = shelf(5, ['a', 'b'], pub => (pub === 'a' ? true : 'away'));
    await t.run();
    expect([...t.deps.memory.there]).toEqual(['a']);
  });

  it('a file that is short of copies: the providers this owner assigned are asked first, and not for every file', async () => {
    const t = shelf(50, [], () => true);
    t.trackedCids.get('file-37')!.assigned = new Set(['s']);
    Object.assign(t.deps, { liveHolderCount: () => 0 });
    (t.deps.ledger as unknown as { getStorageProviders: () => unknown[] }).getStorageProviders = () => [{ pub: 's', smokeAddr: 's', deviceId: 'other' }];
    await t.run();
    expect(t.asked[0]).toEqual({ pub: 's', cid: 'file-37' });
    expect(t.asked).toHaveLength(CHECKS_PER_HOLDER);
  });
});

describe('SpotCheckMemory.doubt — a holder that did not say what it has', () => {
  it('is asked for every doubted file by a fetch, so keeping quiet hides no loss', async () => {
    let lost = false;
    const t = shelf(200, ['a'], (_, cid) => (lost && cid === 'file-150' ? 'gone' : true));
    await t.run();
    lost = true;   // only now: the first sweep draws at random, and might have found it
    t.deps.memory.doubt('a', t.cids);
    await t.run();
    expect(t.asked.length).toBe(200);
    expect([...t.trackedCids].filter(([, x]) => !x.confirmedProviders.has('a')).map(([c]) => c)).toEqual(['file-150']);
  });

  it('each file once a day, however often it is doubted: a slow holder is not fetched from without end', () => {
    const m = new SpotCheckMemory();
    const left = () => [...m.fullPass.get('a')!.left];
    m.doubt('a', ['x', 'y']);
    expect(left()).toEqual(['x', 'y']);
    m.fullPass.get('a')!.left.delete('x');
    for (let i = 1; i < FULL_PASS_EVERY; i++) { m.sweep++; m.doubt('a', ['x', 'y', 'z']); }
    expect(left()).toEqual(['y', 'z']);
    m.sweep++;
    m.doubt('a', ['x']);
    expect(left()).toEqual(['y', 'z', 'x']);
  });
});
