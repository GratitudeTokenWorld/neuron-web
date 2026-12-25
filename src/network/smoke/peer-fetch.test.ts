import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  PeerFallbacks, planFetch, fetchInStages,
  MAX_PEER_FALLBACKS, MAX_PARALLEL_FETCH, MESH_FIRST_DEADLINE_MS, STALL_MS, SLOW_MS, type BlockSource,
} from './peer-fetch';

const peers = (n: number, p = 'peer') => Array.from({ length: n }, (_, i) => `${p}-${i}`);

describe('PeerFallbacks — bounded LRU', () => {
  it('never exceeds MAX_PEER_FALLBACKS and evicts the oldest', () => {
    const t = new PeerFallbacks();
    for (const p of peers(MAX_PEER_FALLBACKS * 3)) t.add(p);
    expect(t.size).toBe(MAX_PEER_FALLBACKS);
    const all = t.all();
    expect(all[0]).toBe(`peer-${MAX_PEER_FALLBACKS * 2}`);
    expect(all[all.length - 1]).toBe(`peer-${MAX_PEER_FALLBACKS * 3 - 1}`);
  });

  it('re-adding or touching moves a peer to most-recent, so it survives eviction', () => {
    const t = new PeerFallbacks(3);
    t.add('a'); t.add('b'); t.add('c');
    t.touch('a');
    t.add('d');
    expect(t.all()).toEqual(['c', 'a', 'd']);
    t.add('c');
    expect(t.all()).toEqual(['a', 'd', 'c']);
  });

  it('touch never inserts an unknown peer, and empty addresses are ignored', () => {
    const t = new PeerFallbacks(3);
    t.touch('stranger');
    t.add('');
    expect(t.all()).toEqual([]);
  });
});

describe('planFetch — bounded fan-out', () => {
  it('never exceeds MAX_PARALLEL_FETCH, whatever the inputs', () => {
    for (const [nPrio, nFall] of [[0, 0], [0, 100], [100, 0], [5, 5], [20, 300]] as const) {
      const plan = planFetch(peers(nPrio, 'prio'), peers(nFall), a => a.endsWith('0'));
      expect(plan.candidates.length).toBeLessThanOrEqual(MAX_PARALLEL_FETCH);
      expect(plan.mesh.length + plan.custody.length).toBe(plan.candidates.length);
    }
  });

  it('puts priority peers first, then fallbacks most-recent first, without duplicates', () => {
    const plan = planFetch(['b', 'x', 'b'], ['a', 'b', 'c', 'd']);
    expect(plan.candidates).toEqual(['b', 'x', 'd', 'c', 'a']);
  });

  it('only ever names peers it was given', () => {
    const given = new Set(['p1', 'p2', 'f1', 'f2']);
    const plan = planFetch(['p1', 'p2'], ['f1', 'f2'], () => false);
    for (const p of plan.candidates) expect(given.has(p)).toBe(true);
  });

  it('splits mesh (non-providers) from custody, and has no mesh stage without a classifier', () => {
    const isProvider = (a: string) => a.startsWith('prov');
    const plan = planFetch(['prov-1', 'reader-1'], ['prov-2', 'reader-2'], isProvider);
    expect(plan.mesh).toEqual(['reader-1', 'reader-2']);
    expect(plan.custody).toEqual(['prov-1', 'prov-2']);

    const flat = planFetch(['prov-1', 'reader-1'], []);
    expect(flat.mesh).toEqual([]);
    expect(flat.custody).toEqual(['prov-1', 'reader-1']);
  });
});

describe('fetchInStages', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** Peers whose block fits the probe: `one` answers it whole. */
  const small = (one: (p: string) => Promise<string>): BlockSource<string> =>
    ({ probe: one, whole: async () => { throw new Error('a small block needs no second request'); } });
  /** Peers with a larger block: all answer the probe at once; `whole` decides the download. */
  const large = (whole: BlockSource<string>['whole']): BlockSource<string> => ({ probe: async () => undefined, whole });
  const never = () => new Promise<never>(() => {});

  it('a mesh hit never asks a provider', async () => {
    const asked: string[] = [];
    const onMiss = vi.fn();
    const got = await fetchInStages({ mesh: ['r1'], custody: ['p1'] }, small(async p => { asked.push(p); return p; }), 10_000, onMiss);
    expect(got).toBe('r1');
    expect(asked).toEqual(['r1']);
    expect(onMiss).not.toHaveBeenCalled();
  });

  it('a mesh miss is reported, then custody is asked', async () => {
    const onMiss = vi.fn();
    const got = await fetchInStages({ mesh: ['r1', 'r2'], custody: ['p1'] },
      small(async p => { if (p.startsWith('r')) throw new Error('404'); return p; }), 10_000, onMiss);
    expect(got).toBe('p1');
    expect(onMiss).toHaveBeenCalledTimes(1);
  });

  it('a silent mesh falls back to custody at the mesh deadline', async () => {
    vi.useFakeTimers();
    const onMiss = vi.fn();
    const pending = fetchInStages({ mesh: ['slow'], custody: ['p1'] }, small(p => p === 'slow' ? never() : Promise.resolve(p)), 60_000, onMiss);
    await vi.advanceTimersByTimeAsync(MESH_FIRST_DEADLINE_MS - 1);
    expect(onMiss).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('p1');
    expect(onMiss).toHaveBeenCalledTimes(1);
  });

  it('a mesh answer that lands after the deadline still wins — custody joins it, it does not replace it', async () => {
    // read-economy, 2026-12-20: the only peer (the uploader, a mesh peer)
    // answered in 1,903 ms against the 1,500 ms deadline; with no custody peer
    // the read was abandoned as "Content not found" 400 ms before the bytes came.
    vi.useFakeTimers();
    const late = (p: string) => new Promise<string>(r => setTimeout(() => r(p), MESH_FIRST_DEADLINE_MS + 400));
    const onMiss = vi.fn();
    const alone = fetchInStages({ mesh: ['uploader'], custody: [] }, small(late), 60_000, onMiss);
    const withSlowCustody = fetchInStages({ mesh: ['uploader'], custody: ['p1'] }, small(p => p === 'p1' ? never() : late(p)), 60_000, onMiss);
    await vi.advanceTimersByTimeAsync(MESH_FIRST_DEADLINE_MS + 400);
    await expect(alone).resolves.toBe('uploader');
    await expect(withSlowCustody).resolves.toBe('uploader');
    expect(onMiss).toHaveBeenCalledTimes(2);   // the deadline still started custody
  });

  it('a mesh peer still sending at the deadline keeps the read: no provider is asked', async () => {
    vi.useFakeTimers();
    const onMiss = vi.fn();
    const pending = fetchInStages({ mesh: ['r1'], custody: ['p1'] }, large((p, progress) => new Promise(r => {
      const tick = setInterval(progress, 500);
      setTimeout(() => { clearInterval(tick); r(p); }, 6_000);
    })), 60_000, onMiss);
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(pending).resolves.toBe('r1');
    expect(onMiss).not.toHaveBeenCalled();
  });

  it('a large block is downloaded from ONE of the peers that have it', async () => {
    const asked: string[] = [];
    const got = await fetchInStages({ mesh: [], custody: peers(8) }, large(async p => { asked.push(p); return p; }), 1_000, () => {});
    expect(asked).toEqual([got]);
  });

  it('a download that fails (a wrong hash, a dropped channel) moves to the next peer that answered', async () => {
    const asked: string[] = [];
    const got = await fetchInStages({ mesh: [], custody: ['liar', 'gone', 'good'] }, large(async p => {
      asked.push(p);
      if (p !== 'good') throw new Error('bad');
      return p;
    }), 1_000, () => {});
    expect(got).toBe('good');
    expect(asked).toEqual(['liar', 'gone', 'good']);
  });

  it('a peer that answers the probe and then goes silent costs STALL_MS, not the read', async () => {
    vi.useFakeTimers();
    const pending = fetchInStages({ mesh: [], custody: ['silent', 'good'] }, large(p => p === 'silent' ? never() : Promise.resolve(p)), 60_000, () => {});
    await vi.advanceTimersByTimeAsync(STALL_MS + STALL_MS / 4);
    await expect(pending).resolves.toBe('good');
  });

  it('a silent mesh download brings custody in', async () => {
    vi.useFakeTimers();
    const onMiss = vi.fn();
    const pending = fetchInStages({ mesh: ['silent'], custody: ['p1'] }, large(p => p === 'silent' ? never() : Promise.resolve(p)), 60_000, onMiss);
    await vi.advanceTimersByTimeAsync(STALL_MS + STALL_MS / 4);
    await expect(pending).resolves.toBe('p1');
    expect(onMiss).toHaveBeenCalledTimes(1);
  });

  it('peers that trickle for ever cannot hold a read: another joins at SLOW_MS and at each doubling', async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    const pending = fetchInStages({ mesh: [], custody: ['trickle-1', 'trickle-2', 'good'] }, large((p, progress) => {
      asked.push(p);
      if (p === 'good') return Promise.resolve(p);
      setInterval(progress, 100);
      return never();
    }), 600_000, () => {});
    await vi.advanceTimersByTimeAsync(SLOW_MS - 1);
    expect(asked).toEqual(['trickle-1']);
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toEqual(['trickle-1', 'trickle-2']);
    await vi.advanceTimersByTimeAsync(2 * SLOW_MS);
    await expect(pending).resolves.toBe('good');
  });

  it('a mesh that fails outright with no custody peer still rejects', async () => {
    const fail = async () => { throw new Error('404'); };
    await expect(fetchInStages({ mesh: ['r1'], custody: [] }, small(fail), 1_000, () => {})).rejects.toThrow('404');
    await expect(fetchInStages({ mesh: ['r1'], custody: ['p1'] }, large(fail), 1_000, () => {})).rejects.toThrow('404');
  });

  it('without a mesh stage goes straight to custody; an empty custody stage rejects', async () => {
    const onMiss = vi.fn();
    await expect(fetchInStages({ mesh: [], custody: ['p1'] }, small(async p => p), 1_000, onMiss)).resolves.toBe('p1');
    await expect(fetchInStages({ mesh: [], custody: [] }, small(async p => p), 1_000, onMiss)).rejects.toThrow('no peers in stage');
    expect(onMiss).not.toHaveBeenCalled();
  });

  it('the overall timeout bounds the read, and nothing keeps running after it', async () => {
    vi.useFakeTimers();
    const pending = fetchInStages({ mesh: [], custody: ['p1'] }, small(never), 5_000, () => {});
    const assertion = expect(pending).rejects.toThrow(/retrieve timeout after 5000ms/);
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });
});
