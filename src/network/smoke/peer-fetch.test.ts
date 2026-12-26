import { describe, it, expect, vi, afterEach } from 'vitest';
import { STREAM_CHUNK_SIZE } from './manifest';
import {
  PeerFallbacks, planFetch, fetchInStages,
  MAX_LISTED_FIRST, MAX_PEER_FALLBACKS, MAX_PARALLEL_FETCH, MESH_FIRST_DEADLINE_MS, MIN_BYTES_PER_S, STALL_MS, SLOW_MS, type BlockSource,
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

  it('without a list the plan is what it was before lists: literal cases', () => {
    const isProvider = (a: string) => a.startsWith('p');
    for (const listed of [undefined, []]) {
      expect(planFetch(['p1', 'r1'], ['p2', 'r2'], isProvider, undefined, listed))
        .toEqual({ candidates: ['p1', 'r1', 'r2', 'p2'], mesh: ['r1', 'r2'], custody: ['p1', 'p2'] });
      expect(planFetch(undefined, ['a', 'b'], undefined, undefined, listed))
        .toEqual({ candidates: ['b', 'a'], mesh: [], custody: ['b', 'a'] });
      expect(planFetch([], [], isProvider, undefined, listed)).toEqual({ candidates: [], mesh: [], custody: [] });
    }
  });

  it('listed holders go first, at most 6, and every candidate asked without them is still asked', () => {
    const isProvider = (a: string) => a.startsWith('prov');
    for (const [nPrio, nProv, nReader] of [[0, 8, 0], [0, 0, 20], [3, 5, 5], [0, 0, 0], [20, 20, 20]] as const) {
      const prio = peers(nPrio, 'prov-prio'), fall = [...peers(nProv, 'prov'), ...peers(nReader, 'reader')];
      const today = planFetch(prio, fall, isProvider);
      const plan = planFetch(prio, fall, isProvider, undefined, peers(30, 'listed'));
      expect(plan.mesh.filter(p => p.startsWith('listed'))).toEqual(peers(MAX_LISTED_FIRST, 'listed'));
      expect(plan.mesh.length).toBeLessThanOrEqual(MAX_PARALLEL_FETCH);
      expect(plan.candidates.length).toBeLessThanOrEqual(MAX_LISTED_FIRST + MAX_PARALLEL_FETCH);
      for (const p of today.candidates) expect(plan.candidates).toContain(p);
      expect(new Set(plan.candidates).size).toBe(plan.candidates.length);
      expect([...plan.mesh, ...plan.custody]).toEqual(plan.candidates);
    }
    expect(planFetch(['prov-1'], ['prov-2'], isProvider, undefined, ['prov-2', 'x']))
      .toEqual({ candidates: ['prov-2', 'x', 'prov-1'], mesh: ['prov-2', 'x'], custody: ['prov-1'], listed: ['prov-2', 'x'] });
  });
});

describe('planFetch — the peer that served the last block', () => {
  it('goes first even if no list names it, and the plan stays within its 14 probes', () => {
    const plan = planFetch([], peers(20, 'prov'), a => a.startsWith('prov'), undefined, peers(30, 'listed'), 'prov-0');
    expect(plan).toMatchObject({ first: 'prov-0', mesh: ['prov-0', ...peers(MAX_LISTED_FIRST - 1, 'listed')] });
    expect(plan.candidates.length).toBeLessThanOrEqual(MAX_LISTED_FIRST + MAX_PARALLEL_FETCH);
  });
});

describe('listed holders cannot hold a read back', () => {
  afterEach(() => { vi.useRealTimers(); });
  const isProvider = (a: string) => a.startsWith('prov');
  /** Hostile peers answer the probe first and then send `rate` B/s for ever; honest ones deliver in 300 ms. */
  async function read(listed: string[], today: string[], rate: number, served?: string) {
    vi.useFakeTimers();
    const slow: string[] = [];
    const t0 = Date.now();
    let at = Infinity;
    const got = fetchInStages(planFetch([], today, isProvider, undefined, listed, served), {
      probe: p => new Promise(r => setTimeout(() => r(undefined), p.startsWith('evil') ? 10 : 50)),
      whole: (p, progress) => new Promise<string>(r => {
        if (p.startsWith('evil')) setInterval(() => progress(rate), 1_000);
        else setTimeout(() => r(p), 300);
      }),
      tooSlow: p => { slow.push(p); },
    }, 600_000, () => {}).then(v => { at = Date.now() - t0; return v; });
    await vi.advanceTimersByTimeAsync(600_000);
    return { got: await got, at, slow };
  }

  it('one byte a second from six of them costs one stall, not minutes', async () => {
    for (const n of [1, 3, 6]) {
      const r = await read(peers(n, 'evil'), ['prov-good'], 1);
      expect(r.got).toBe('prov-good');
      expect(r.at).toBeLessThan(2 * STALL_MS);
      expect(r.slow).toEqual(['evil-0']);
    }
  });

  it('just above the rate floor they cost SLOW_MS at most, well inside the 20 s availability check', async () => {
    const r = await read(peers(6, 'evil'), ['prov-good'], MIN_BYTES_PER_S + 1);
    expect(r.got).toBe('prov-good');
    expect(r.at).toBeLessThan(SLOW_MS + 1_000);
  });

  it('a list half hostile still reads inside 20 s when only listed holders have the file', async () => {
    const r = await read(['evil-0', 'good-0', 'evil-1', 'good-1', 'evil-2', 'good-2'], [], 1);
    expect(r.got).toBe('good-0');
    expect(r.at).toBeLessThan(10_000);
  });

  it('the next block goes to the peer that served the last one, so the cost is paid once', async () => {
    const r = await read(peers(6, 'evil'), ['prov-good'], MIN_BYTES_PER_S + 1, 'prov-good');
    expect(r.got).toBe('prov-good');
    expect(r.at).toBeLessThan(500);
  });

  it('a last server that is gone is waited for no longer than the mesh deadline', async () => {
    const r = await read(['good-0'], [], 1, 'evil-gone');
    expect(r.got).toBe('good-0');
    expect(r.at).toBeLessThan(MESH_FIRST_DEADLINE_MS + 2 * STALL_MS);
  });

  it('at the mesh deadline the others are asked, unless a listed download is really moving', async () => {
    const askedAt = async (rate: number) => {
      vi.useFakeTimers();
      const t0 = Date.now();
      let at = Infinity;
      void fetchInStages(planFetch([], ['prov-good'], isProvider, undefined, ['listed-0']), {
        probe: async () => undefined,
        whole: (p, progress) => new Promise<string>(r => {
          if (p === 'prov-good') r(p); else setInterval(() => progress(rate / 10), 100);
        }),
      }, 60_000, () => { at = Date.now() - t0; });
      await vi.advanceTimersByTimeAsync(SLOW_MS - 1);
      vi.useRealTimers();
      return at;
    };
    expect(await askedAt(10)).toBe(MESH_FIRST_DEADLINE_MS);   // not at the stall check, STALL_MS
    expect(await askedAt(MIN_BYTES_PER_S * 2)).toBe(Infinity);
  });

  it('the floor is the rate at which a chunk no longer fits a read', () => {
    expect(MIN_BYTES_PER_S * 600).toBeGreaterThanOrEqual(STREAM_CHUNK_SIZE);
    expect((MIN_BYTES_PER_S - 1) * 600).toBeLessThan(STREAM_CHUNK_SIZE);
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
      const tick = setInterval(() => progress(MIN_BYTES_PER_S), 500);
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
      setInterval(() => progress(MIN_BYTES_PER_S), 100);          // above the floor: only the clock can judge it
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
