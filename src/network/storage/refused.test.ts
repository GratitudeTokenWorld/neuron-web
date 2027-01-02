import { describe, expect, it, vi } from 'vitest';
import { HOUR, world, type World } from './test-world';
import { MAX_REFUSED } from '../../engine/core/label';
import type { CacheIntake } from './cache-intake';
import { handleDeleteRequest, handleReplaceRequest, type WithdrawalDeps } from './delete-replace';
import { cachePayload, deletePayload, replacePayload } from './payloads';
import { computeCID } from '../smoke/cid';
import { signStorageMsg } from '../storage-signing';
import { RefusedFiles, type RefusedDeps } from './refused';
import { runShelfChecks } from './shelf-checks';

/** What one device refuses to keep, between complete devices and by itself. */
const ROOT = 'r'.repeat(46), OTHER = 'o'.repeat(46);
const memory = () => { const kept = new Map<string, string>(); return { get: (k: string) => kept.get(k) ?? null, set: (k: string, v: string) => { kept.set(k, v); } }; };
/** In one process all devices share one kv: each gets its own. */
const own = (w: World): void => { for (const d of [w.owner, ...w.others]) { const m = memory(); Object.assign((d.sm.refused as unknown as { deps: RefusedDeps }).deps, { kv: () => m }); } };
const alone = (o: Partial<RefusedDeps> = {}) => {
  const gone: string[] = [], kv = memory(), deps: RefusedDeps = {
    store: {
      isStarted: () => true, partsOf: async () => ['part', 'mine'], takings: async () => [], tookIn: async () => {}, namedBy: async () => [], listedByAnotherRoot: async () => false,
      getClaims: async () => ({ claims: [{ uploaderPub: 'owner', publishedAt: 1 }] }), releaseClaim: async () => true, deleteHeld: async c => { gone.push(c); },
    }, kv: () => kv, isOwnUpload: c => c === 'mine' || c === OTHER, dropped: () => {}, ...o,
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
    expect([await here(), await intake.admitPush(w.root, 100)]).toEqual([[false, false, false], false]);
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
    expect(await no.store.takings()).toEqual([]);
  }, 60_000);
});

describe('whoever publishes the file says what its parts are', () => {
  type Device = World['owner'];
  const start = async () => {
    const w = await world(4), [no, other] = w.others as [Device, Device];
    own(w);
    const blocks = await Promise.all([1, 2].map(n => other.store.store(new Uint8Array(3_000).map((_, i) => (i * n) & 255)))) as [string, string];
    const { intake, withdrawal } = no.sm as unknown as { intake: CacheIntake; withdrawal: WithdrawalDeps };
    /** A request signed by one device, of blocks it has. */
    const ask = (by: Device, cids: string[], ago = 0) => {
      const terms = { cid: cids[0]!, additionalCids: cids.slice(1), targetProviders: [no.pub], uploaderPub: by.pub, uploaderSmokeAddr: by.addr, timestamp: Date.now() - ago };
      return intake.handleCacheRequest({ ...terms, signature: signStorageMsg(cachePayload('testnet', terms), by.app) });
    };
    const here = (...cids: string[]) => Promise.all(cids.map(c => no.store.hasLocalBlock(c)));
    return { w, no, other, blocks, intake, withdrawal, ask, here };
  };

  it('a stranger who names another\'s file among them does not have it deleted', async () => {
    const { w, no, other, blocks: [bad], ask, here } = await start();
    await ask(w.owner, w.cids);
    await ask(other, [bad, ...w.cids]);
    await no.sm.refused.add(bad);
    expect([await here(bad, ...w.cids), (await no.store.getClaims(w.root))!.claims.map(c => c.uploaderPub)]).toEqual([[false, true, true, true], [w.owner.pub]]);
  }, 60_000);

  it('a part that nobody has does not keep the rest here, also after a restart in the middle', async () => {
    const { no, other, blocks: [bad, part], ask, here } = await start(), missing = await computeCID(new Uint8Array([7]));
    await ask(other, [bad, part, missing]);
    expect(await here(bad, part)).toEqual([true, true]);
    await no.sm.refused.add(bad);
    expect([await here(bad, part), await no.store.takings()]).toEqual([[false, false], []]);
    no.sm.refused.remove(bad);
    vi.spyOn(no.store, 'tookIn').mockResolvedValueOnce();                                       // the visit ended before it was filed
    await ask(other, [bad, part, missing]);
    expect((await no.store.takings()).map(t => t.root)).toEqual([bad]);
    await no.sm.refused.add(bad);
    expect([await here(bad, part), await no.store.takings()]).toEqual([[false, false], []]);
  }, 60_000);

  it('nothing is fetched or written down for a file whose root nobody has, nor for what is no address', async () => {
    const { no, other, blocks: [bad, part], ask, here } = await start();
    for (const n of [1, 2, 3]) await ask(other, [await computeCID(new Uint8Array([n])), bad, part]);
    for (const root of ['a-b', '../cached/planted', 'x/y']) { await ask(other, [root, bad]); await ask(other, [bad, root]); }
    expect([await here(bad, part), await no.store.takings(), await no.store.notes.list('taking')]).toEqual([[false, false], [], []]);
  }, 60_000);

  it('a newer request that comes short does not change a file that is whole; what came of it goes with the file, or once it is asked for without it', async () => {
    const { w, no, other, blocks: [bad, part], ask, here } = await start(), missing = await computeCID(new Uint8Array([7])), third = await other.store.store(new Uint8Array(700).fill(5));
    await ask(other, [bad, part]);
    await ask(other, [bad, part, third, missing]);
    expect([await no.store.partsOf(bad), await here(third), (await no.store.takings()).map(t => t.cids)]).toEqual([[part], [true], [[third]]]);
    await ask(other, [bad, part]);
    expect([await no.store.partsOf(bad), await here(part, third), await no.store.takings()]).toEqual([[part], [true, false], []]);
    await ask(other, [part]);                                                                  // a file with no parts: the same
    await ask(other, [part, third, missing]);
    expect([await no.store.partsOf(part), (await no.store.takings()).map(t => t.cids)]).toEqual([[], [[third]]]);
    await ask(other, [part]);
    await ask(other, [bad, part, third, missing]);
    const gone = { cids: [bad], ownerPub: other.pub, timestamp: Date.now() + 1 };
    await handleDeleteRequest({ ...gone, signature: signStorageMsg(deletePayload('testnet', gone.cids, gone.ownerPub, gone.timestamp), other.app) }, (no.sm as unknown as { withdrawal: WithdrawalDeps }).withdrawal);
    expect([await here(bad, part, third), await no.store.notes.list('taking')]).toEqual([[false, true, false], []]);   // `part` is a file of its own too
    expect(await no.store.hasLocalBlock(w.root)).toBe(false);
  }, 60_000);

  it('a withdrawal that lands while it is being filed leaves no group behind, and nothing of the file', async () => {
    const { no, other, blocks: [bad, part], withdrawal, ask, here } = await start();
    const save = no.store.saveCacheGroup.bind(no.store), at = Date.now() + 1;
    vi.spyOn(no.store, 'saveCacheGroup').mockImplementation(async (root, cids, ...by) => {
      await handleDeleteRequest({ cids: [bad], ownerPub: other.pub, timestamp: at, signature: signStorageMsg(deletePayload('testnet', [bad], other.pub, at), other.app) }, withdrawal);
      await save(root, cids, ...by);
    });
    await ask(other, [bad, part]);
    expect([await here(bad, part), await no.store.partsOf(bad), await no.store.takings()]).toEqual([[false, false], [], []]);
  }, 60_000);

  it('a block the owner asked for as a file stays when a file that lists it goes, whichever came first', async () => {
    const { no, other, blocks: [bad, part], ask, here } = await start(), missing = await computeCID(new Uint8Array([7])), a = await other.store.store(new Uint8Array(700).fill(5));
    const stays = async () => expect([await here(part), (await no.store.getClaims(part))?.claims.map(c => c.uploaderPub)]).toEqual([[true], [other.pub]]);
    // Waiting for the rest of one file when it is asked for by itself.
    await ask(other, [bad, a]);
    await ask(other, [bad, a, part, missing]);
    await ask(other, [part]);
    await ask(other, [bad, a]);
    await stays();
    // A part of a whole file first.
    await ask(other, [bad, a, part]);
    await ask(other, [bad, a]);
    await stays();
    expect(await no.store.partsOf(bad, other.pub)).toEqual([a]);                               // and is not on that file's line
    await no.sm.refused.add(bad);
    await stays();
  }, 60_000);

  it('asked for by itself while another file is being fetched that then does not come', async () => {
    const { no, other, blocks: [bad, part], ask, here } = await start(), missing = await computeCID(new Uint8Array([7])), cache = no.store.cache.bind(no.store);
    vi.spyOn(no.store, 'cache').mockImplementation(async (c, ...rest) => { if (c === missing) await ask(other, [part]); return cache(c, ...rest); });
    await ask(other, [missing, part]);
    await ask(other, [bad, missing, part]);
    expect([await here(part), (await no.store.getClaims(part))?.claims.length]).toEqual([[true], 1]);
  }, 60_000);

  it('a block this device is just sending out itself does not go with a stranger\'s claim on it', async () => {
    const { no, other, blocks: [bad, part], ask, here } = await start();
    await ask(other, [bad, part]);
    await no.store.store((await other.store.getBlock(part))!);
    await ask(other, [bad]);
    expect([await here(part), await no.store.getClaims(part)]).toEqual([[true], null]);
  }, 60_000);

  it('what a stranger lists under a file is not what its owner\'s line covers, and takes no room from it', async () => {
    const { w, no, other, blocks: [bad, part], ask, here } = await start(), [root, a, b] = w.cids as [string, string, string];
    await ask(w.owner, [b]);
    await ask(w.owner, [root]);
    await ask(other, [root, bad, part, b]);
    await ask(w.owner, [root, a]);
    expect([await no.store.partsOf(root, w.owner.pub), (await no.store.partsOf(root, other.pub)).sort()]).toEqual([[a], [bad, part, b].sort()]);
    await no.store.saveCacheGroup(root, Array.from({ length: 2_500 }, (_, i) => `x${i}`), other.pub);
    await ask(w.owner, [root, a, b]);
    expect((await no.store.partsOf(root, w.owner.pub)).sort()).toEqual([a, b].sort());
    await no.sm.refused.add(root);
    expect([await here(root, a, b, bad, part), await no.store.partsOf(root)]).toEqual([[false, false, true, false, false], []]);
  }, 60_000);

  it('a file of the owner\'s own that a request lists as a part stays when that request comes to nothing', async () => {
    const { no, other, blocks: [bad, part], ask, here } = await start(), missing = await computeCID(new Uint8Array([7]));
    await ask(other, [part]);
    await ask(other, [missing, part]);
    await ask(other, [bad, part, missing]);
    await no.sm.refused.add(bad);
    expect([await here(bad, part), (await no.store.getClaims(part))?.claims.length]).toEqual([[false, true], 1]);
  }, 60_000);

  it('a replacement under way, refused, leaves nothing; nor does the refused address come back as a part of another file', async () => {
    const { no, other, blocks: [bad, part], withdrawal, ask, here } = await start(), before = await other.store.store(new Uint8Array(500).fill(9)), cover = await other.store.store(new Uint8Array(400).fill(8));
    await ask(other, [before]);
    const cache = no.store.cache.bind(no.store);
    const spy = vi.spyOn(no.store, 'cache').mockImplementation(async (c, ...rest) => { if (c === part) await no.sm.refused.add(bad); return cache(c, ...rest); });
    const at = Date.now() + 1;
    await handleReplaceRequest({
      oldCid: before, newCid: bad, newAdditionalCids: [part], ownerPub: other.pub, uploaderSmokeAddr: other.addr, timestamp: at,
      signature: signStorageMsg(replacePayload('testnet', [before], [bad, part], other.pub, at), other.app),
    }, withdrawal);
    expect([spy.mock.calls.map(c => c[0]), await here(before, bad, part)]).toEqual([[bad, part], [false, false, false]]);
    await ask(other, [cover, bad, part]);
    expect(await here(cover, bad, part)).toEqual([false, false, false]);
  }, 60_000);

  it('a request for a refused file stops nobody else\'s push', async () => {
    const { w, no, other, blocks: [bad, part], intake, ask } = await start();
    await no.sm.refused.add(bad);
    await ask(other, [bad, part, w.root]);
    await ask(other, [bad, part, w.root], 400 * 24 * HOUR);
    expect([await intake.admitPush(w.root, 100), await intake.admitPush(bad, 100)]).toEqual([true, false]);
  }, 60_000);

  it('a file that was only opened here goes with what it names, unless somebody has it kept here', async () => {
    const { w, no, ask, here } = await start(), [root, a, b] = w.cids as [string, string, string];
    no.store.addPeerFallback(w.owner.addr);
    for (const c of w.cids) await no.store.retrieve(c);
    expect(await here(root, a, b)).toEqual([true, true, true]);
    await ask(w.owner, [b]);
    await no.sm.refused.add(root);
    expect(await here(root, a, b)).toEqual([false, false, true]);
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
