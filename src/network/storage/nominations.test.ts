import { describe, it, expect } from 'vitest';
import { Nominations, MAX_NOMINATIONS_PER_CID, MAX_PROBES_IN_FLIGHT } from './nominations';
import { MAX_CONFIRMED_PER_CID } from './confirmed-holders';

/**
 * The nomination queue is keyed by an own CID and a provider a receipt names,
 * so each bound is pinned here (SCREENING.md §1): per CID, in flight, per
 * cooldown, and a remover for every entry.
 */

const COOLDOWN = 1_000;

function queue(opts: { tracked?: Set<string>; hold?: boolean } = {}) {
  const tracked = opts.tracked ?? new Set(['cid']);
  const probes: Array<{ cid: string; pub: string; bound: boolean }> = [];
  const gates: Array<() => void> = [];
  const n = new Nominations({
    isTracked: cid => tracked.has(cid),
    cooldownMs: () => COOLDOWN,
    probe: async (cid, pub, nom) => {
      probes.push({ cid, pub, bound: nom.bound });
      if (opts.hold) await new Promise<void>(r => gates.push(r));
    },
  });
  return { n, probes, gates, tracked };
}

describe('Nominations', () => {
  it('per-CID entries are capped at the confirmed-set cap', () => {
    expect(MAX_NOMINATIONS_PER_CID).toBe(MAX_CONFIRMED_PER_CID);
    const q = queue({ hold: true });
    for (let i = 0; i < 3 * MAX_NOMINATIONS_PER_CID; i++) q.n.nominate('cid', `k${i}`, { bound: true });
    expect(q.n.sizes().entries).toBe(MAX_NOMINATIONS_PER_CID);
  });

  it('runs at most MAX_PROBES_IN_FLIGHT probes at once; the rest wait their turn', async () => {
    const q = queue({ hold: true });
    const done = Array.from({ length: 20 }, (_, i) => q.n.nominate('cid', `k${i}`, { bound: true })!);
    expect(q.probes).toHaveLength(MAX_PROBES_IN_FLIGHT);
    expect(q.n.sizes().inFlight).toBe(MAX_PROBES_IN_FLIGHT);
    while (q.gates.length > 0) { q.gates.shift()!(); await new Promise(r => setTimeout(r, 0)); }
    await Promise.all(done);
    expect(q.probes).toHaveLength(20);
    expect(q.n.sizes()).toMatchObject({ inFlight: 0, queued: 0 });
  });

  it('probes one (CID, provider) at most once per cooldown, however often it is named', async () => {
    const q = queue();
    await q.n.nominate('cid', 'h', { bound: false });
    for (let i = 0; i < 50; i++) expect(q.n.nominate('cid', 'h', { bound: false })).toBeUndefined();
    expect(q.probes).toHaveLength(1);
    await q.n.nominate('cid', 'h', { bound: false }, Date.now() + COOLDOWN);
    expect(q.probes).toHaveLength(2);
  });

  it('a holder\'s own receipt upgrades a reader\'s nomination to bound; a reader\'s never downgrades it', async () => {
    const q = queue();
    await q.n.nominate('cid', 'h', { bound: false });
    expect(q.n.isBound('cid', 'h')).toBe(false);
    q.n.nominate('cid', 'h', { bound: true });
    q.n.nominate('cid', 'h', { bound: false });
    expect(q.n.isBound('cid', 'h')).toBe(true);
  });

  it('nothing is kept for a CID the owner does not track', () => {
    const q = queue();
    for (let i = 0; i < 100; i++) expect(q.n.nominate(`foreign-${i}`, 'h', { bound: true })).toBeUndefined();
    expect(q.n.sizes()).toEqual({ cids: 0, entries: 0, queued: 0, inFlight: 0 });
    expect(q.probes).toEqual([]);
  });

  it('the sweep removes entries past their cooldown and every entry of an untracked CID', async () => {
    const q = queue({ tracked: new Set(['a', 'b']) });
    await q.n.nominate('a', 'h', { bound: true });
    await q.n.nominate('b', 'h', { bound: true });
    q.n.sweep(Date.now());
    expect(q.n.sizes().entries).toBe(2);                 // still cooling
    q.tracked.delete('b');
    q.n.sweep(Date.now());
    expect(q.n.sizes().entries).toBe(1);
    q.n.sweep(Date.now() + COOLDOWN);
    expect(q.n.sizes()).toEqual({ cids: 0, entries: 0, queued: 0, inFlight: 0 });
  });

  it('forgetting a CID settles whoever waits on its queued probes, which never run', async () => {
    const busy = queue({ hold: true, tracked: new Set(['busy', 'cid']) });
    for (let i = 0; i < MAX_PROBES_IN_FLIGHT; i++) busy.n.nominate('busy', `k${i}`, { bound: true });
    const waiting = busy.n.nominate('cid', 'late', { bound: true })!;
    expect(busy.n.sizes().queued).toBe(1);
    busy.n.forgetCid('cid');
    await waiting;                                       // settles rather than hanging
    expect(busy.n.sizes().queued).toBe(0);
    while (busy.gates.length > 0) { busy.gates.shift()!(); await new Promise(r => setTimeout(r, 0)); }
    expect(busy.probes.map(p => p.pub)).not.toContain('late');
  });
});
