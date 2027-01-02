import { expect, it, vi } from 'vitest';

/** The devices of slices-devices.test.ts, but over real WebRTC connections (node-datachannel) and with parts of full size: sixty-eight of them in this process. */

import { net, world } from './test-world';
import { hashHex } from '../../engine/core/hash';
import { SLICES_REPAIR_AT } from '../../engine/content/slices';
import { isSliced, type SliceFiles } from './slice-files';

const PART = 8 * 1024 * 1024;

it('over real connections: fifty get their slices of 16 MB, lost ones are made again without the storer\'s copy, and a stranger reads it with the storer gone', async () => {
  const { RTCPeerConnection } = await import('node-datachannel/polyfill');
  const { installRtcGlobals } = await import('../../storage-node/rtc-adapter');
  installRtcGlobals(RTCPeerConnection as never);
  net.real = true;
  const w = await world(68, PART), { owner } = w;
  const { sliceFiles, ledger } = owner.sm as unknown as { sliceFiles: SliceFiles; ledger: { isProviderLive(p: string): boolean } };
  Object.assign(sliceFiles, { wants: async () => true });
  Object.assign(owner.inner.intakes, { isSteady: () => true });
  const live = () => owner.sm.holderCounts(w.root).live;
  // Some dials fail while all these devices share one thread; who did not get it is asked again by the owner's rounds, as in the app.
  const until = async (enough: number) => {
    for (let round = 0; round < 12 && live() < enough; round++) {
      await vi.waitFor(() => expect(live()).toBe(50), { timeout: 10_000, interval: 250 }).catch(() => {});
      if (live() >= enough) break;
      vi.setSystemTime(Date.now() + 60_000);
      await owner.inner.retryUnconfirmedDistributions();
    }
    expect(live()).toBeGreaterThanOrEqual(enough);
  };
  const hangUp = (pubs: readonly string[]) => { for (const d of [owner, ...w.others]) if (pubs.includes(d.pub)) { net.off.add(d.addr); net.hangUp.get(d.addr)!(); } };
  const sent = await Promise.all(w.cids.slice(1).map(c => owner.store.getBlock(c)));

  await owner.sm.distributeContent(w.root, owner.pub, owner.app, w.cids.slice(1));
  await until(50);
  const t = owner.inner.trackedCids.get(w.root)!;
  if (!isSliced(t)) throw new Error('not in slices');
  expect(await w.having()).toHaveLength(0);

  // Here it cannot keep a part it brings back: there is no store for large blocks in Node, as on a full disk.
  for (const c of owner.sm.dropsHere(w.root)) await owner.store.deleteBlock(c);
  for (const c of w.cids.slice(1)) expect(await owner.store.hasLocalBlock(c)).toBe(false);
  await owner.inner.holderLists.publishDue();
  const first = [...t.confirmedProviders], lost = first.slice(0, 10);
  hangUp(lost);
  vi.spyOn(ledger, 'isProviderLive').mockImplementation(p => !lost.includes(p));
  expect(live()).toBe(40);
  t.lastDistributed = 0;
  await owner.inner.retryUnconfirmedDistributions();
  await until(SLICES_REPAIR_AT + 1);      // above it nobody is asked again, so who was slow stays out
  const now = [...t.confirmedProviders].filter(p => !lost.includes(p));
  expect(new Set(now.map(p => t.slices.numbers.get(p))).size).toBeGreaterThan(SLICES_REPAIR_AT);

  vi.setSystemTime(Date.now() + 3_600_000);
  t.lastDistributed = 0;
  await owner.inner.holderLists.publishDue();
  const list = w.relay.lists.get(w.root)!, reader = w.others.find(d => !list.holders.includes(d.pub) && !lost.includes(d.pub))!;
  hangUp([owner.pub]);
  await reader.sm.learnSources(w.root, [owner.pub], [list]);
  const got = (await reader.store.retrieveWithMetaPublic(w.root))!;
  expect(got.data).toHaveLength(2 * PART);
  for (const i of [0, 1]) expect(hashHex(got.data.subarray(i * PART, (i + 1) * PART))).toBe(hashHex(sent[i]!));
}, 300_000);
