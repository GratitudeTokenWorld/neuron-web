import { describe, it, expect, vi } from 'vitest';
import type { FileRecord } from '../../engine/content/file-index';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';
import {
  sweepWithdrawn, isFullCheckDue, queryEachHeld, shouldDropWithdrawn, requireAnswer, type WithdrawalSweepDeps,
} from './withdrawal-sweep';
import { fetchFileRecords } from '../account-resolver';

const OWNER = 'owner-pub';
const STRANGER = 'stranger-pub';
const NOW = 10 * MAX_OFFLINE_MS;

/** A tombstone; `signature: 'ok'` verifies under the test verifier, anything else does not. */
const tomb = (cid: string, uploaderPub: string, signature = 'ok'): FileRecord =>
  ({ cid, uploaderPub, signature, timestamp: 100, sizeBytes: 1, removed: true });

interface Opts {
  held: string[];
  /** A CID's claimants: one key, several (D18), or none. */
  owners: Record<string, string | string[] | undefined>;
  recent?: FileRecord[];
  perCid?: Record<string, FileRecord[] | 'throw'>;
  lastFull?: number;
}

function harness(o: Opts) {
  const deleted: string[] = [];
  const recorded: number[] = [];
  const fetchForCid = vi.fn(async (cid: string) => {
    const r = o.perCid?.[cid];
    if (r === 'throw') throw new Error('no archive');
    return r ?? [];
  });
  const fetchRecent = vi.fn(async () => o.recent ?? []);
  const deps: WithdrawalSweepDeps = {
    isStarted: () => true,
    listCached: async () => o.held,
    ownersOf: async (cid) => [o.owners[cid] ?? []].flat(),
    withdraw: async (cid) => { deleted.push(cid); return 'deleted'; },
    lastFullCheck: () => o.lastFull ?? NOW,      // default: a full check just ran
    recordFullCheck: (at) => { recorded.push(at); },
    now: () => NOW,
    fetchForCid,
    fetchRecent,
    verify: (_payload, _pub, signature) => signature === 'ok',
  };
  return { deps, deleted, recorded, fetchForCid, fetchRecent };
}

describe('sweepWithdrawn — what gets deleted', () => {
  it("deletes on the provable owner's tombstone", async () => {
    const h = harness({ held: ['c1'], owners: { c1: OWNER }, recent: [tomb('c1', OWNER)] });
    expect(await sweepWithdrawn(h.deps)).toBe(1);
    expect(h.deleted).toEqual(['c1']);
  });

  it('reports each CID it drops with the owner whose withdrawal it carried out (→ storage:deleted)', async () => {
    const h = harness({ held: ['c1', 'c2'], owners: { c1: OWNER, c2: OWNER }, recent: [tomb('c1', OWNER), tomb('c2', STRANGER)] });
    const dropped: Array<[string, string]> = [];
    h.deps.onDropped = (cid, owner) => { dropped.push([cid, owner]); };
    await sweepWithdrawn(h.deps);
    expect(dropped).toEqual([['c1', OWNER]]);
  });

  it('hands the gate the verified tombstone\'s own signed time, not a forged newer one beside it', async () => {
    const h = harness({ held: ['c1'], owners: { c1: OWNER }, recent: [
      { ...tomb('c1', OWNER), timestamp: 100 },
      { ...tomb('c1', OWNER, 'forged'), timestamp: 999 },
    ] });
    const asked: Array<[string, string, number]> = [];
    h.deps.withdraw = async (cid, owner, ts) => { asked.push([cid, owner, ts]); return 'deleted'; };
    await sweepWithdrawn(h.deps);
    expect(asked).toEqual([['c1', OWNER, 100]]);
  });

  it('a withdrawal the gate refuses (stale, or not provably the owner\'s) is not counted or reported', async () => {
    const h = harness({ held: ['c1'], owners: { c1: OWNER }, recent: [tomb('c1', OWNER)] });
    const dropped: string[] = [];
    h.deps.onDropped = (cid) => { dropped.push(cid); };
    h.deps.withdraw = async () => undefined;
    expect(await sweepWithdrawn(h.deps)).toBe(0);
    expect(dropped).toEqual([]);
  });

  it('with several claimants (D18) each withdrawal goes to the gate as its own; only one that took the bytes counts as dropped', async () => {
    const h = harness({ held: ['c1'], owners: { c1: ['bob', OWNER, 'carol'] }, recent: [tomb('c1', OWNER), tomb('c1', 'carol')] });
    const asked: string[] = [];
    const dropped: string[] = [];
    h.deps.onDropped = (cid) => { dropped.push(cid); };
    h.deps.withdraw = async (_cid, owner) => { asked.push(owner); return owner === 'carol' ? 'deleted' : 'released'; };
    expect(await sweepWithdrawn(h.deps)).toBe(1);
    expect(asked).toEqual([OWNER, 'carol']);      // never bob: no tombstone of his
    expect(dropped).toEqual(['c1']);

    h.deps.withdraw = async () => 'released';     // bob still claims it: the bytes stay, nothing reported
    dropped.length = 0;
    expect(await sweepWithdrawn(h.deps)).toBe(0);
    expect(dropped).toEqual([]);
  });

  it("never deletes on a stranger's tombstone — anyone can sign one for a CID", async () => {
    const h = harness({ held: ['c1'], owners: { c1: OWNER }, recent: [tomb('c1', STRANGER)] });
    expect(await sweepWithdrawn(h.deps)).toBe(0);
    expect(h.deleted).toEqual([]);
  });

  it('never deletes when the owner is unknown ("no record") — the bytes stay as a spare', async () => {
    const h = harness({ held: ['c1'], owners: { c1: undefined }, recent: [tomb('c1', OWNER)] });
    expect(await sweepWithdrawn(h.deps)).toBe(0);
    expect(h.deleted).toEqual([]);
  });

  it('never deletes on a tombstone that fails verification', async () => {
    const h = harness({ held: ['c1'], owners: { c1: OWNER }, recent: [tomb('c1', OWNER, 'forged')] });
    expect(await sweepWithdrawn(h.deps)).toBe(0);
  });

  it('ignores tombstones for CIDs we do not hold', async () => {
    const h = harness({ held: ['c1'], owners: { c1: OWNER, c2: OWNER }, recent: [tomb('c2', OWNER)] });
    expect(await sweepWithdrawn(h.deps)).toBe(0);
    expect(h.deleted).toEqual([]);
  });

  it('holding nothing asks nothing', async () => {
    const h = harness({ held: [], owners: {} });
    expect(await sweepWithdrawn(h.deps)).toBe(0);
    expect(h.fetchRecent).not.toHaveBeenCalled();
    expect(h.fetchForCid).not.toHaveBeenCalled();
  });
});

describe('sweepWithdrawn — full check vs recent page', () => {
  it('between gaps it reads only the recent page', async () => {
    const h = harness({ held: ['c1', 'c2'], owners: {}, lastFull: NOW - MAX_OFFLINE_MS });
    await sweepWithdrawn(h.deps);
    expect(h.fetchRecent).toHaveBeenCalledTimes(1);
    expect(h.fetchForCid).not.toHaveBeenCalled();
    expect(h.recorded).toEqual([]);
  });

  it('after a gap > MAX_OFFLINE_MS it asks per held CID and records completion', async () => {
    const h = harness({
      held: ['c1', 'c2'], owners: { c1: OWNER }, lastFull: NOW - MAX_OFFLINE_MS - 1,
      perCid: { c1: [tomb('c1', OWNER)], c2: [] },
    });
    expect(await sweepWithdrawn(h.deps)).toBe(1);
    expect(h.fetchRecent).not.toHaveBeenCalled();
    expect(h.fetchForCid.mock.calls.map((c) => c[0]).sort()).toEqual(['c1', 'c2']);
    expect(h.recorded).toEqual([NOW]);
  });

  it('a full check with ANY unanswered CID is not recorded as complete', async () => {
    const h = harness({
      held: ['c1', 'c2', 'c3'], owners: { c1: OWNER }, lastFull: 0,
      perCid: { c1: [tomb('c1', OWNER)], c2: 'throw', c3: [] },
    });
    // What did answer is still acted on…
    expect(await sweepWithdrawn(h.deps)).toBe(1);
    // …but the clock is not advanced, so the next poll runs the full check again.
    expect(h.recorded).toEqual([]);
  });

  it('a never-run full check (no timestamp) is due', () => {
    expect(isFullCheckDue(0, NOW)).toBe(true);
    expect(isFullCheckDue(NOW - MAX_OFFLINE_MS, NOW)).toBe(false);
    expect(isFullCheckDue(NOW - MAX_OFFLINE_MS - 1, NOW)).toBe(true);
  });
});

describe('queryEachHeld / shouldDropWithdrawn', () => {
  it('asks each held CID once, bounded concurrency', async () => {
    let inFlight = 0, peak = 0;
    const held = new Set(Array.from({ length: 20 }, (_, i) => `c${i}`));
    const seen: string[] = [];
    const { answered } = await queryEachHeld(held, async (cid) => {
      seen.push(cid);
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return [];
    }, 4);
    expect(answered).toBe(20);
    expect(seen.sort()).toEqual([...held].sort());
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('drops only when held AND the known owner withdrew it', () => {
    const by = new Set([OWNER]);
    const held = new Set(['c1']);
    expect(shouldDropWithdrawn('c1', by, held, OWNER)).toBe(true);
    expect(shouldDropWithdrawn('c1', by, held, undefined)).toBe(false);
    expect(shouldDropWithdrawn('c1', by, held, STRANGER)).toBe(false);
    expect(shouldDropWithdrawn('c2', by, held, OWNER)).toBe(false);
  });
});

describe('sweepWithdrawn — every archive unreachable (the real fetchFileRecords, which never throws)', () => {
  const down = (async () => { throw new Error('connection refused'); }) as unknown as typeof fetch;
  const bases = ['http://r1:9092', 'http://r2:9092'];
  const viaArchives = (h: ReturnType<typeof harness>) => {
    h.deps.fetchForCid = (cid) => requireAnswer(fetchFileRecords(bases, 'testnet', { cid, limit: 50 }, down, 1_000));
    h.deps.fetchRecent = () => requireAnswer(fetchFileRecords(bases, 'testnet', { withdrawn: true, limit: 200 }, down, 1_000));
  };

  it('a full check with all relays down is NOT recorded complete', async () => {
    const h = harness({ held: ['c1', 'c2'], owners: { c1: OWNER }, lastFull: 0 });
    viaArchives(h);
    expect(await sweepWithdrawn(h.deps)).toBe(0);
    expect(h.recorded).toEqual([]);
  });

  it('the recent page with all relays down reports "no archive", not "no withdrawals"', async () => {
    await expect(requireAnswer(fetchFileRecords(bases, 'testnet', { withdrawn: true }, down, 1_000))).rejects.toThrow();
    const h = harness({ held: ['c1'], owners: { c1: OWNER } });
    viaArchives(h);
    expect(await sweepWithdrawn(h.deps)).toBe(0);
  });

  it('one archive answering (even with nothing) is an answer, and completes the check', async () => {
    const oneUp = (async (input: RequestInfo | URL) => {
      if (!String(input).startsWith('http://r1:9092/')) throw new Error('down');
      return new Response(JSON.stringify({ records: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const h = harness({ held: ['c1'], owners: { c1: OWNER }, lastFull: 0 });
    h.deps.fetchForCid = (cid) => requireAnswer(fetchFileRecords(bases, 'testnet', { cid }, oneUp, 1_000));
    await sweepWithdrawn(h.deps);
    expect(h.recorded).toEqual([NOW]);
  });
});
