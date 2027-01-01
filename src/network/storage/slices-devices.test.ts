import { describe, expect, it, vi } from 'vitest';

/** A file in slices between complete devices (test-world.ts): numbers given out, fetched from the storer, shown, counted, listed, made up for, deleted. The rules alone: slice-plan.test.ts. */

import { HOUR, net, world, type World } from './test-world';
import { holderListPayload, numbersIn, partsHash } from '../../engine/content/holder-list';
import { verifyStorageMsg } from '../storage-signing';
import { giveNumbers } from '../../engine/content/slice-plan';
import { isSliced, type SlicedFile, type SliceFiles } from './slice-files';
import type { TrackedCid } from './types';

const live = (w: World, d = w.owner) => d.sm.holderCounts(w.root).live;
const fileOf = (w: World, d = w.owner): TrackedCid & { slices: SlicedFile } => {
  const t = d.inner.trackedCids.get(w.root)!;
  if (!isSliced(t)) throw new Error('not in slices');
  return t;
};
/** As with eighty steady people and a file of some megabytes. */
const switchedOn = (d: World['owner']) => {
  Object.assign((d.sm as unknown as { sliceFiles: SliceFiles }).sliceFiles, { wants: async () => true });
  Object.assign(d.inner.intakes, { isSteady: () => true });
};
async function placed(size: number) {
  const w = await world(size);
  switchedOn(w.owner);
  expect(await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1))).toEqual({ providers: [] });
  await vi.waitFor(() => expect(live(w)).toBe(50), { timeout: 60_000, interval: 200 });
  // The relays show who somebody is for fifty at a time, once a minute.
  vi.setSystemTime(Date.now() + HOUR);
  await w.owner.inner.retryUnconfirmedDistributions();
  return w;
}
const blocksHere = async (w: World, d: World['others'][number]) => (await d.store.listCached()).filter(c => c !== w.root).sort();

describe('a file in slices', () => {
  it('fifty people have one each and none the file; the list says who has which; the owner, restarted, still knows', async () => {
    const w = await placed(56), t = fileOf(w), { numbers, lists } = t.slices;
    expect(new Set([...t.confirmedProviders].map(p => numbers.get(p))).size).toBe(50);
    expect(await w.having()).toHaveLength(0);
    const { sliceFiles } = w.owner.sm as unknown as { sliceFiles: SliceFiles };
    for (const d of w.others.filter(d => t.confirmedProviders.has(d.pub))) {
      const blocks = (await sliceFiles.blocksAt(t.slices, d.pub))!;
      expect(blocks.map(b => b.cid).sort()).toEqual(await blocksHere(w, d));
      expect(blocks).toHaveLength(3);                         // the list and two slices
      for (const b of blocks) expect(await d.store.blockSize(b.cid)).toBe(b.size);
    }
    expect(w.owner.sm.isHandedOff(w.root)).toBe(true);
    expect(await w.owner.store.hasLocalBlock(w.cids[1]!)).toBe(true);

    expect(await w.owner.inner.holderLists.publishDue()).toBe(1);
    const list = w.relay.lists.get(w.root)!, said = numbersIn(list)!;
    expect(verifyStorageMsg(list.signature, holderListPayload(list, 'testnet'), w.owner.pub)).toBe(true);
    expect(list.holders).toEqual([...t.confirmedProviders].sort());
    for (const p of list.holders) expect(said.get(p)).toBe(numbers.get(p));
    expect(list.standIns.length).toBeGreaterThan(0);
    expect(new Set(said.values()).size).toBe(list.holders.length + list.standIns.length);
    expect(list.parts).toBe(partsHash(lists.map(l => l.cid)));

    const again = await w.restart(w.owner);
    expect(live(w, again)).toBe(50);
    expect([...fileOf(w, again).slices.numbers]).toEqual([...numbers]);
  }, 180_000);

  it('a few that go are not made up for; at forty the missing ones are made, for others, and nobody has one twice', async () => {
    const w = await placed(68), t = fileOf(w), first = [...t.confirmedProviders];
    const isLive = vi.spyOn((w.owner.sm as unknown as { ledger: { isProviderLive(p: string): boolean } }).ledger, 'isProviderLive');
    const go = (n: number) => {
      const off = new Set(first.slice(0, n));
      for (const d of w.others) if (off.has(d.pub)) net.off.add(d.addr);
      isLive.mockImplementation(p => !off.has(p));
      t.lastDistributed = 0;
      return w.owner.inner.retryUnconfirmedDistributions();
    };
    await go(9);
    expect(live(w)).toBe(41);
    expect(t.slices.numbers.size).toBe(50);
    await go(10);
    await vi.waitFor(() => expect(live(w)).toBe(50), { timeout: 60_000, interval: 200 });
    expect(new Set([...t.confirmedProviders].map(p => t.slices.numbers.get(p))).size).toBe(50);
    expect([...t.confirmedProviders].filter(p => !first.includes(p))).toHaveLength(10);
  }, 180_000);

  it('a holder given another number lets the old slices go; a deletion takes all of it', async () => {
    const w = await placed(52), t = fileOf(w), pub = [...t.confirmedProviders][0]!, d = w.others.find(o => o.pub === pub)!;
    const before = await blocksHere(w, d);
    giveNumbers(t.slices.numbers, [{ pub, number: 69 }]);
    t.confirmedProviders.delete(pub);
    t.slices.placed = false;
    t.lastDistributed = 0;
    w.owner.inner.trackedCids.set(w.root, t);
    const other = w.others.find(o => !t.confirmedProviders.has(o.pub) && o !== d);
    if (other) net.off.add(other.addr);
    await w.owner.inner.retryUnconfirmedDistributions();
    await vi.waitFor(() => expect(live(w)).toBe(50), { timeout: 60_000, interval: 200 });
    const { sliceFiles } = w.owner.sm as unknown as { sliceFiles: SliceFiles };
    expect(await blocksHere(w, d)).toEqual((await sliceFiles.blocksAt(t.slices, pub))!.map(b => b.cid).sort());
    expect(await blocksHere(w, d)).not.toEqual(before);

    vi.setSystemTime(Date.now() + 1_000);
    w.owner.sm.publishDelete(w.cids, w.owner.pub, w.owner.app);
    await vi.waitFor(async () => { for (const o of w.others) if (!net.off.has(o.addr)) expect(await o.store.listCached()).toEqual([]); }, { timeout: 30_000, interval: 200 });
  }, 180_000);
});
