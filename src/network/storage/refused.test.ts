import { describe, expect, it, vi } from 'vitest';
import { HOUR, world, type World } from './test-world';
import { MAX_REFUSED } from '../../engine/core/label';
import type { CacheIntake } from './cache-intake';
import { RefusedFiles, type RefusedDeps } from './refused';
import { runShelfChecks } from './shelf-checks';

/** What one device refuses to keep, between complete devices and by itself. */
const ROOT = 'r'.repeat(46), OTHER = 'o'.repeat(46);
const memory = () => { const kept = new Map<string, string>(); return { get: (k: string) => kept.get(k) ?? null, set: (k: string, v: string) => { kept.set(k, v); } }; };
/** In one process all devices share one kv: each gets its own. */
const own = (w: World): void => { for (const d of [w.owner, ...w.others]) { const m = memory(); Object.assign((d.sm.refused as unknown as { deps: RefusedDeps }).deps, { kv: () => m }); } };
const alone = (o: Partial<RefusedDeps> = {}) => {
  const gone: string[] = [], kv = memory(), deps: RefusedDeps = {
    store: { isStarted: () => true, cascadeOf: async () => ['part', 'mine'], deleteHeld: async c => { gone.push(c); } }, kv: () => kv, isOwnUpload: c => c === 'mine' || c === OTHER, dropped: () => {}, ...o,
  };
  return { gone, deps, refused: new RefusedFiles(deps) };
};

describe('a file one holder does not want', () => {
  it('goes from there alone, its owner finds another, and it does not come back until it is wanted again', async () => {
    const w = await world(12);
    own(w);
    await w.publish();
    const no = (await w.having())[2]!, has = async () => (await w.having()).includes(no);
    await no.sm.refused.add(w.root);
    expect([await has(), (await w.having()).length, await no.store.getClaims(w.root)]).toEqual([false, 9, null]);
    for (const c of w.cids) expect(await no.store.hasLocalBlock(c)).toBe(false);

    const again = async () => {
      for (let i = 0; i < 3; i++) { vi.setSystemTime(Date.now() + HOUR); await runShelfChecks(w.owner.inner.shelfCheckDeps); await w.owner.inner.retryUnconfirmedDistributions(); await w.settle(); }
    };
    await again();
    await vi.waitFor(async () => expect(await w.having()).toHaveLength(10), { timeout: 20_000 });
    expect([await has(), [...w.owner.inner.trackedCids.get(w.root)!.confirmedProviders].includes(no.pub)]).toEqual([false, false]);
  }, 120_000);

  it('its owner asks again: not while it is refused, nor by pushing it; then it is taken in as any other', async () => {
    const w = await world(3), no = w.others[0]!;
    own(w);
    const { intake } = no.sm as unknown as { intake: CacheIntake }, asked = vi.spyOn(intake, 'handleCacheRequest');
    await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
    await vi.waitFor(async () => expect(await w.having()).toHaveLength(2), { timeout: 20_000 });
    const [req] = asked.mock.calls[0]!, here = () => Promise.all(w.cids.map(c => no.store.hasLocalBlock(c)));
    await no.sm.refused.add(w.root);
    await intake.handleCacheRequest(req);
    expect([await here(), await Promise.all(w.cids.map(c => intake.admitPush(c, 100)))]).toEqual([[false, false, false], [false, false, false]]);
    no.sm.refused.remove(w.root);
    await intake.handleCacheRequest(req);
    expect(await here()).toEqual([true, true, true]);
  }, 60_000);

  it('refused while it is being taken in: nothing of it stays', async () => {
    const w = await world(3), no = w.others[0]!;
    own(w);
    // Pulled or pushed: each block's owner is written down.
    const record = no.store.recordOwner.bind(no.store);
    vi.spyOn(no.store, 'recordOwner').mockImplementation(async (c, o) => { const r = await record(c, o); if (c === w.cids[1]) await no.sm.refused.add(w.root); return r; });
    await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
    await vi.waitFor(async () => expect(await w.having()).toEqual([w.others[1]]), { timeout: 20_000 });
    await w.settle();
    for (const c of w.cids) expect([await no.store.hasLocalBlock(c), await no.store.getClaims(c)]).toEqual([false, null]);
  }, 60_000);
});

describe('the list', () => {
  it('is on the disk before anything goes, and outlives a restart, which deletes what was left', async () => {
    const before: string[][] = [], a = alone();
    a.deps.store.deleteHeld = async c => { before.push(JSON.parse(a.deps.kv().get('neuronchain_refused_files') ?? '[]') as string[]); a.gone.push(c); };
    await a.refused.add(ROOT);
    expect([before, a.gone]).toEqual([[[ROOT], [ROOT]], ['part', ROOT]]);                   // a part of an own file stays
    const next = new RefusedFiles(a.deps);
    await next.dropAll();
    expect([next.has(ROOT), a.gone.length]).toEqual([true, 4]);
  });
  it('takes no own file, nothing that is no address, and no more than it may; a list that cannot be read is empty', async () => {
    const { refused, gone, deps } = alone();
    await expect(refused.add(OTHER)).rejects.toThrow(/your own: delete it/);
    await expect(refused.add('../x')).rejects.toThrow(/not the address/);
    await refused.set(Array.from({ length: MAX_REFUSED }, (_, i) => `${i}`.padStart(46, 'x')));
    await expect(refused.add(ROOT)).rejects.toThrow(/at most/);
    expect(gone).not.toContain(ROOT);
    await refused.set([ROOT]);
    expect(refused.list()).toEqual([ROOT]);
    deps.kv().set('neuronchain_refused_files', '{');
    expect(new RefusedFiles(deps).list()).toEqual([]);
  });
});
