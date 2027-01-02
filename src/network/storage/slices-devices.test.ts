import { describe, expect, it, vi } from 'vitest';

/** A file in slices between complete devices (test-world.ts): numbers given out, fetched from the storer, shown, counted, listed, made up for, deleted. The rules alone: slice-plan.test.ts. */

import { HOUR, net, world, type World } from './test-world';
import { holderListPayload, numbersIn, partsHash } from '../../engine/content/holder-list';
import { verifyStorageMsg } from '../storage-signing';
import { giveNumbers } from '../../engine/content/slice-plan';
import { SLICES_REPAIR_AT } from '../../engine/content/slices';
import { isChanging, type ChangeOver } from './change-over';
import type { OwnerLinesDeps } from './owner-lines';
import { isSliced, type SlicedFile, type SliceFiles } from './slice-files';
import { runShelfChecks } from './shelf-checks';
import { runDataChecks, type DataCheckDeps } from './data-checks';
import type { TrackedCid } from './types';
import type { LocalBlocks } from '../smoke/local-blocks';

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
type Insides = { sliceFiles: SliceFiles; changeOver: ChangeOver; probeNominee(cid: string, pub: string, n: { bound: boolean }): Promise<void>; letPartsGo(cid: string, shown: string[]): Promise<void>; releasePublisherCopy(cid: string): Promise<void>; ownerLines: { deps: OwnerLinesDeps } };
const insideOf = (d: World['owner']) => d.sm as unknown as Insides;
const blocksOn = (d: World['owner']) => (d.store as unknown as { blocks: LocalBlocks }).blocks;
const hereOf = async (d: World['owner'], cids: readonly string[]) => (await Promise.all(cids.map(c => d.store.hasLocalBlock(c)))).filter(Boolean).length;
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
    // Everybody has theirs: for who asks now no slice is made, and the places for real holders stay free.
    expect(await w.owner.store.slices.serve({ list: lists[0]!.cid, part: 0, number: [...numbers.values()][0]! })).toBeUndefined();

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

  it('a stranger reads it from ten of them: the storer and a good many others are off, and one sends something else', async () => {
    const w = await placed(53), t = fileOf(w);
    await w.owner.inner.holderLists.publishDue();
    const list = w.relay.lists.get(w.root)!, reader = w.others.find(d => !list.holders.includes(d.pub))!, read = reader.sm as unknown as { listed: { slicesOf(r: string): Array<{ at: Map<number, string[]> }> } };
    net.off.add(w.owner.addr);
    for (const p of list.holders.slice(0, 25)) net.off.add(w.others.find(d => d.pub === p)!.addr);
    const liar = w.others.find(d => d.pub === list.holders[30])!;
    const blocks = (liar.store as unknown as { blocks: { read(c: string): Promise<Uint8Array | null> } }).blocks, real = blocks.read.bind(blocks);
    vi.spyOn(blocks, 'read').mockImplementation(async c => { const b = await real(c); return b && c !== w.root && !t.slices.lists.some(l => l.cid === c) ? b.map(x => x ^ 1) : b; });
    await reader.sm.learnSources(w.root, [w.owner.pub], [list]);
    expect(read.listed.slicesOf(w.root)[0]!.at.size).toBeGreaterThanOrEqual(24);
    const got = (await reader.store.retrieveWithMetaPublic(w.root))!;
    expect(got.data).toHaveLength(150_000);
    expect(await reader.store.hasLocalBlock(w.cids[1]!)).toBe(true);           // it has the parts now, as after any read
    for (const i of [0, 1]) expect(got.data.subarray(i * 75_000, (i + 1) * 75_000)).toEqual(await w.owner.store.getBlock(w.cids[i + 1]!));
  }, 180_000);

  it('the hourly question finds who lost its slice, or has another\'s, and nobody else; with the storer\'s copy and without', async () => {
    const w = await placed(52), t = fileOf(w), holders = w.others.filter(d => t.confirmedProviders.has(d.pub)), deps = { ...w.owner.inner.shelfCheckDeps, pauseStandingOf: () => 'serving' as const };
    vi.spyOn(w.owner.inner, 'retryUnconfirmedDistributions').mockResolvedValue();
    const inside = (d: typeof holders[number]) => (d.store as unknown as { blocks: LocalBlocks }).blocks;
    const sliceOf = async (d: typeof holders[number]) => (await (w.owner.sm as unknown as { sliceFiles: SliceFiles }).sliceFiles.blocksAt(t.slices, d.pub))!.slice(1);
    const spoil = async (d: typeof holders[number], how: (b: Uint8Array) => Uint8Array) => {
      for (const { cid } of await sliceOf(d)) { const was = (await inside(d).read(cid))!; await inside(d).delete(cid); await inside(d).write(cid, how(was)); }
    };
    const sweeps = async () => { for (let i = 0; i < 12; i++) { vi.setSystemTime(Date.now() + 60_000); await runShelfChecks(deps); } };   // one of the two parts each time, at random
    await sweeps();
    expect(live(w)).toBe(50);
    for (const b of await sliceOf(holders[7]!)) await holders[7]!.store.deleteHeld(b.cid);
    await spoil(holders[8]!, b => b.map(x => x ^ 3));
    await sweeps();
    expect(holders.filter(d => !t.confirmedProviders.has(d.pub))).toEqual([holders[7], holders[8]]);

    for (const c of w.cids.slice(1)) await inside(w.owner).delete(c);
    await spoil(holders[9]!, b => b.map(x => x ^ 3));
    await sweeps();
    expect(holders.filter(d => !t.confirmedProviders.has(d.pub))).toEqual([holders[7], holders[8], holders[9]]);

    // One that says nothing about them is asked for the slice itself.
    const data = (w.owner.sm as unknown as { dataCheckDeps: DataCheckDeps }).dataCheckDeps, mute = holders[10]!;
    await spoil(mute, b => new Uint8Array(b.length));
    data.memory.doubt(mute.pub, [w.root]);
    await runDataChecks({ ...data, pauseStandingOf: () => 'serving', isThere: p => p === mute.pub });
    expect(t.confirmedProviders.has(mute.pub)).toBe(false);
    expect(live(w)).toBe(46);
  }, 240_000);

  it('once enough people have shown their slices the owner lets its copy go; it still reads the file, and brings a part back only for whom it has just given a slice', async () => {
    const w = await placed(64), t = fileOf(w), { owner } = w, parts = w.cids.slice(1), lists = t.slices.lists.map(l => l.cid);
    const here = async (c: readonly string[]) => (await Promise.all(c.map(x => owner.store.hasLocalBlock(x)))).filter(Boolean).length;
    vi.spyOn(owner.inner, 'retryUnconfirmedDistributions').mockResolvedValue();
    const deps = { ...owner.inner.shelfCheckDeps, pauseStandingOf: () => 'serving' as const }, first = [...t.confirmedProviders];
    const check = async () => { vi.setSystemTime(Date.now() + 60_000); await runShelfChecks(deps); await w.settle(); };
    const isLive = vi.spyOn((owner.sm as unknown as { ledger: { isProviderLive(p: string): boolean } }).ledger, 'isProviderLive');
    isLive.mockImplementation(p => !first.slice(0, 10).includes(p));         // forty
    await check();
    expect(await here(parts)).toBe(2);
    isLive.mockImplementation(p => !first.slice(0, 9).includes(p));
    await vi.waitFor(async () => { await check(); expect(await here(parts)).toBe(0); }, { timeout: 20_000, interval: 50 });
    expect(await here([w.root, ...lists])).toBe(2);
    expect((await owner.store.retrieveWithMetaPublic(w.root))!.data).toHaveLength(150_000);
    for (const c of parts) await (owner.store as unknown as { blocks: LocalBlocks }).blocks.delete(c);

    // Anybody may ask for a slice, also of a number a stand-in has in the public list: nothing is fetched for that.
    (owner.store.slices as unknown as { groups: Map<string, unknown> }).groups.clear();   // those made a minute ago
    const bring = vi.spyOn(owner.store, 'bringBack');
    for (let number = 0; number < 70; number += 4) expect(await owner.store.slices.serve({ list: lists[0]!, part: 0, number })).toBeUndefined();
    expect(bring).not.toHaveBeenCalled();

    isLive.mockImplementation(p => !first.slice(0, 11).includes(p));
    t.lastDistributed = 0;
    vi.mocked(owner.inner.retryUnconfirmedDistributions).mockRestore();
    await owner.inner.retryUnconfirmedDistributions();
    await vi.waitFor(() => expect(live(w)).toBe(50), { timeout: 60_000, interval: 200 });
    expect(bring).toHaveBeenCalledTimes(2);                                   // once a part, for all eleven
    await vi.waitFor(async () => { await check(); expect(await here(parts)).toBe(0); }, { timeout: 20_000, interval: 50 });
  }, 300_000);

  it('an old file goes over to slices and back; its whole holders, and the list that names them, stay until the new form is complete', async () => {
    const w = await world(67), { owner } = w, on = { steady: true };
    await w.publish();
    vi.setSystemTime(Date.now() + HOUR);
    await w.owner.inner.retryUnconfirmedDistributions();
    const whole = (await w.having()).map(d => d.pub).sort(), first = w.relay.lists.get(w.root)!, t = owner.inner.trackedCids.get(w.root)!;
    expect(whole).toHaveLength(10);
    Object.assign((owner.sm as unknown as { sliceFiles: SliceFiles }).sliceFiles, { wants: async () => on.steady });
    Object.assign(owner.inner.intakes, { isSteady: () => on.steady });
    // The fee counts the larger of the two while it changes: said as copies until all fifty have theirs (ten copies of 150 kB). An owner whose lock ran out meanwhile still finishes it.
    const inside = owner.sm as unknown as { ledger: { storageStatus(p: string): unknown }; commits: { schedule(p: string): void; isCovered(p: string, c: string): boolean; localStoredBytes(p: string): number } }, says = () => !!owner.inner.files.index.get(w.root)!.slices;
    const commits = vi.spyOn(inside.commits, 'schedule').mockImplementation(() => {});
    const seen: number[] = [], publish = async () => {
      if (!t.was) return;
      seen.push((await w.having()).filter(d => whole.includes(d.pub)).length);
      if (isChanging(t) && isSliced(t)) expect(says()).toBe(false);
      if (isChanging(t)) expect([await owner.inner.holderLists.publishDue(), owner.sm.isHandedOff(w.root)]).toEqual([0, true]);
    };
    const until = (done: () => boolean) => vi.waitFor(async () => { vi.setSystemTime(Date.now() + 60_000); await owner.inner.retryUnconfirmedDistributions(); await publish(); expect(done()).toBe(true); }, { timeout: 90_000, interval: 300 });
    await until(() => isSliced(t) && live(w) === 50 && !isChanging(t));
    await owner.inner.retryUnconfirmedDistributions();
    vi.spyOn(inside.commits, 'isCovered').mockImplementation(() => !t.was);
    expect([says(), inside.commits.localStoredBytes(owner.pub) < 1_500_000, commits.mock.calls.length]).toEqual([true, true, 0]);
    expect(seen.length).toBeGreaterThan(1);
    expect(Math.min(...seen)).toBe(10);
    expect([...t.confirmedProviders].filter(p => whole.includes(p))).toEqual([]);
    vi.setSystemTime(Date.now() + 25 * HOUR);
    expect(await owner.inner.holderLists.publishDue()).toBe(1);
    const second = w.relay.lists.get(w.root)!;
    expect([first.slices, second.holders.length, t.was]).toEqual([undefined, 50, undefined]);
    for (const p of whole) await vi.waitFor(async () => expect((await w.others.find(d => d.pub === p)!.store.getClaims(w.root))!.claims[0]!.list!.timestamp).toBe(second.timestamp), { timeout: 10_000 });

    // Nobody is steady any more and twenty-four slices are left; the three stand-ins take theirs.
    on.steady = false;
    vi.setSystemTime(Date.now() + 8 * 24 * HOUR);
    const gone = new Set([...t.confirmedProviders].slice(0, 26)), ledger = (owner.sm as unknown as { ledger: { isProviderLive(p: string): boolean } }).ledger;
    vi.spyOn(ledger, 'isProviderLive').mockImplementation(p => !gone.has(p));
    for (const p of gone) net.off.add(w.others.find(d => d.pub === p)!.addr);
    for (const c of w.cids.slice(1)) await (owner.store as unknown as { blocks: LocalBlocks }).blocks.delete(c);
    await until(() => !isSliced(t) && live(w) >= 10 && !isChanging(t));
    expect([says(), commits.mock.calls.length]).toEqual([false, 0]);              // when the chain says it too: storage-commits.ts → settle
    vi.setSystemTime(Date.now() + 25 * HOUR);
    expect(await owner.inner.holderLists.publishDue()).toBe(1);
    expect(w.relay.lists.get(w.root)!.slices).toBeUndefined();
    expect((await w.having()).length).toBeGreaterThanOrEqual(10);
  }, 300_000);

  it('with the owner away and ten slices lost, the first stand-in makes its own from ten others; the owner, back, counts it', async () => {
    const w = await placed(60), t = fileOf(w), holders = w.others.filter(d => t.confirmedProviders.has(d.pub));
    await w.owner.inner.holderLists.publishDue();
    await vi.waitFor(async () => { for (const d of holders) expect((await d.store.getClaims(w.root))?.claims[0]?.list).toBeDefined(); }, { timeout: 20_000 });
    const list = w.relay.lists.get(w.root)!, first = w.others.find(d => d.pub === list.standIns[0])!, number = numbersIn(list)!.get(first.pub)!;
    const { sliceFiles } = w.owner.sm as unknown as { sliceFiles: SliceFiles }, own = (await sliceFiles.blocksOf(t.slices, number))!.map(b => b.cid).sort();
    net.off.add(w.owner.addr);
    for (const d of holders.slice(0, 10)) for (const c of await d.store.listCached()) await d.store.deleteHeld(c);
    await w.hours(23);
    expect(await first.store.listCached()).toEqual([]);
    for (let i = 0; i < 12 && (await first.store.listCached()).length < 4; i++) { await w.hours(1); await new Promise(r => setTimeout(r, 1_000)); }
    expect(await blocksHere(w, first)).toEqual(own);
    expect((await first.store.getClaims(w.root))!.claims[0]!.list!.timestamp).toBe(list.timestamp);

    net.off.delete(w.owner.addr);
    const owner = await w.restart(w.owner);
    switchedOn(owner);
    const now = () => [...owner.inner.trackedCids.get(w.root)!.confirmedProviders];
    for (let i = 0; i < 6 && !now().includes(first.pub); i++) { vi.setSystemTime(Date.now() + HOUR); await owner.inner.retryUnconfirmedDistributions(); await runShelfChecks(owner.inner.shelfCheckDeps); await new Promise(r => setTimeout(r, 2_000)); }
    expect(now()).toContain(first.pub);
    expect(fileOf(w, owner).slices.numbers.get(first.pub)).toBe(number);
  }, 300_000);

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

  it('on the way back who has only a slice is no whole copy, by its receipt or any other way; the old holders keep their lines', async () => {
    const w = await placed(54), t = fileOf(w), { owner } = w, was = t.slices, holders = [...t.confirmedProviders], { changeOver, ownerLines } = insideOf(owner);
    vi.spyOn(owner.inner, 'retryUnconfirmedDistributions').mockResolvedValue();
    await changeOver.start(w.root, t);
    expect([t.slices, t.confirmedProviders.size, isChanging(t)]).toEqual([undefined, 0, true]);
    for (const p of holders.slice(0, 12)) await insideOf(owner).probeNominee(w.root, p, { bound: true });
    expect(t.confirmedProviders.size).toBe(0);
    for (const p of holders.slice(0, 12)) t.confirmedProviders.add(p);          // as if believed all the same
    t.was!.settled = true;
    await insideOf(owner).releasePublisherCopy(w.root);
    expect(await hereOf(owner, w.cids)).toBe(3);

    t.was!.settled = undefined;
    t.confirmedProviders.clear();
    const [old, now] = ownerLines.deps.filesOf(owner.pub);
    expect([old!.holders, old!.numbers, now!.holders, now!.numbers]).toEqual([holders, was.numbers, [], undefined]);
    const mine = await blocksHere(w, w.others.find(d => d.pub === holders[3])!);
    expect((await ownerLines.deps.blocksOf(owner.pub, old!, holders[3]!))!.map(b => b.cid).filter(c => c !== w.root).sort()).toEqual(mine);
    expect(owner.sm.dropsHere(w.root)).toEqual([]);                             // the new copies are made from this one
    const again = await w.restart(owner);
    expect([...again.inner.trackedCids.get(w.root)!.was!.slices!.numbers]).toEqual([...was.numbers]);
  }, 180_000);

  it('a damaged part of the owner\'s own is not cut into slices: it is fetched from a whole holder first', async () => {
    const w = await world(13), { owner } = w, part = w.cids[1]!;
    await w.publish();
    vi.spyOn(owner.inner, 'retryUnconfirmedDistributions').mockResolvedValue();
    const right = (await owner.store.mended(w.root, part, 0, 5_000))!, t = owner.inner.trackedCids.get(w.root)!, bad = right.map((x, i) => (i === 500 ? x ^ 1 : x)), spoil = async () => { await blocksOn(owner).delete(part); await blocksOn(owner).write(part, bad); };
    await spoil();
    expect(await owner.store.slices.list(w.root, w.cids.slice(1))).toBeUndefined();
    await insideOf(owner).changeOver.start(w.root, t);
    expect(isSliced(t)).toBe(true);
    expect(await owner.store.getBlock(part)).toEqual(right);
    // With nobody who has a better one it stays as it was, and so does the file.
    await spoil();
    for (const d of w.others) net.off.add(d.addr);
    expect(await owner.store.mended(w.root, part, 0, 500)).toBeUndefined();
    expect(await owner.store.getBlock(part)).toEqual(bad);
  }, 120_000);

  // Above SLICES_REPAIR_AT nobody is asked again: who was slow stays out, so not always fifty.
  it('the owner drops its copy, or loses a list: lost slices are still made again', async () => {
    const w = await placed(64), t = fileOf(w), { owner } = w, list = t.slices.lists[0]!.cid, first = [...t.confirmedProviders];
    for (const c of owner.sm.dropsHere(w.root)) await owner.store.deleteBlock(c);
    expect([await hereOf(owner, w.cids.slice(1)), await hereOf(owner, [w.root, list])]).toEqual([0, 2]);
    await blocksOn(owner).delete(list);
    (insideOf(owner).sliceFiles as unknown as { open: Map<string, unknown> }).open.clear();
    await owner.inner.holderLists.publishDue();
    for (const p of first.slice(0, 11)) net.off.add(w.others.find(d => d.pub === p)!.addr);
    vi.spyOn((owner.sm as unknown as { ledger: { isProviderLive(p: string): boolean } }).ledger, 'isProviderLive').mockImplementation(p => !first.slice(0, 11).includes(p));
    t.lastDistributed = 0;
    await vi.waitFor(async () => { await owner.inner.retryUnconfirmedDistributions(); vi.setSystemTime(Date.now() + 60_000); expect(live(w)).toBeGreaterThan(SLICES_REPAIR_AT); }, { timeout: 90_000, interval: 1_000 });
    expect(t.letGo).toBeUndefined();                                            // it has brought the parts back for them
  }, 180_000);

  it('with no room to keep the part it brings back, the storer makes the lost slices all the same', async () => {
    const w = await placed(62), t = fileOf(w), { owner } = w, lost = [...t.confirmedProviders].slice(0, 10), parts = w.cids.slice(1);
    for (const c of owner.sm.dropsHere(w.root)) await owner.store.deleteBlock(c);
    const write = blocksOn(owner).write.bind(blocksOn(owner));
    vi.spyOn(blocksOn(owner), 'write').mockImplementation(async (c, ...rest) => { if (parts.includes(c)) throw new DOMException('full', 'QuotaExceededError'); return write(c, ...rest); });
    for (const p of lost) net.off.add(w.others.find(d => d.pub === p)!.addr);
    vi.spyOn((owner.sm as unknown as { ledger: { isProviderLive(p: string): boolean } }).ledger, 'isProviderLive').mockImplementation(p => !lost.includes(p));
    t.lastDistributed = 0;
    await vi.waitFor(async () => { await owner.inner.retryUnconfirmedDistributions(); vi.setSystemTime(Date.now() + 60_000); expect(live(w)).toBeGreaterThan(SLICES_REPAIR_AT); }, { timeout: 90_000, interval: 1_000 });
    expect(await hereOf(owner, parts)).toBe(0);
  }, 180_000);

  it('the same bytes stored again stay, though the file before let its copy go; of two such files in slices neither keeps them for the other', async () => {
    const w = await placed(56), t = fileOf(w), { owner } = w, parts = w.cids.slice(1), go = () => insideOf(owner).letPartsGo(w.root, [...t.confirmedProviders]), bytes = await Promise.all(parts.map(async c => (await owner.store.getBlock(c))!));
    vi.spyOn(owner.inner, 'retryUnconfirmedDistributions').mockResolvedValue();
    vi.spyOn((owner.sm as unknown as { ledger: { isProviderLive(p: string): boolean } }).ledger, 'isProviderLive').mockReturnValue(true);
    const later = (h: number) => vi.setSystemTime(Date.now() + h * HOUR);
    for (const b of bytes) await owner.store.store(b);
    await go();
    expect([await hereOf(owner, parts), t.letGo]).toEqual([2, undefined]);      // stored just now: whose, nobody knows yet
    later(7);
    await go();
    expect([await hereOf(owner, parts), t.letGo]).toEqual([0, true]);
    for (const b of bytes) await owner.store.store(b);
    later(7);
    await go();
    expect(await hereOf(owner, parts)).toBe(2);

    const inside = owner.sm as unknown as { track(cid: string, t: TrackedCid): void };
    t.letGo = undefined;
    const twin: TrackedCid = { ...t, confirmedProviders: new Set(t.confirmedProviders), slices: { ...t.slices, numbers: new Map(t.slices.numbers) } };
    inside.track('twin', twin);
    await go();
    expect([await hereOf(owner, parts), t.letGo]).toEqual([2, true]);
    await insideOf(owner).letPartsGo('twin', [...t.confirmedProviders]);
    expect(await hereOf(owner, parts)).toBe(0);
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
