import { describe, expect, it, vi } from 'vitest';

/**
 * The owner goes away, a copy is lost, and the other holders have a stand-in replace it (watch.ts, stand-in.ts): complete
 * devices in one process — the real StorageManager, SmokeStore, block server, signalling and signatures. Faked: smoke's
 * WebRTC and its file system, the relays' answers, and the clock. The rules one by one: watch.test.ts.
 */

import { HOUR, net, world } from './test-world';
import { SmokeStore } from '../smoke-store';
import { StorageManager } from '../storage-manager';
import { runShelfChecks } from './shelf-checks';
import type { Room, RoomDeps } from './room';
import { dayOf } from '../../engine/content/checker-draw';
import { runTimedChecks, TIMED_SWEEPS } from './timed-checks';
import { deletePayload } from './payloads';
import { signStorageMsg } from '../storage-signing';

describe('the timed check between complete devices', () => {
  it('the owner times each of its ten holders once a day; one that lost a part is seen to have less', async () => {
    const w = await world(12);
    await w.publish();
    // Who was asked to keep it is behind the others for the owner's next file, before any relay says so.
    expect([...w.owner.inner.intakes.given.values()].map(i => Math.round(i.bytes)).slice(0, 3)).toEqual([150_000, 150_000, 150_000]);
    const held = await w.having(), deps = w.owner.inner.timedCheckDeps, { results } = deps.memory;
    await held[0]!.store.deleteHeld(w.cids[1]!);
    for (let i = 0; i <= TIMED_SWEEPS; i++) {
      vi.setSystemTime(Date.now() + HOUR);
      await runTimedChecks({ ...deps, pauseStandingOf: () => 'serving' });
    }
    expect(new Set(results.map(r => r.pub))).toEqual(new Set(held.map(d => d.pub)));
    expect(results.length).toBeLessThanOrEqual(20);
    // The owner gave its own copy up when the ten were there: nothing to compare the pieces with.
    for (const r of results) {
      expect(r).toMatchObject({ honestWalk: true, compared: 0, wrong: 0, asked: 3, blocks: r.pub === held[0]!.pub ? 2 : 3 });
      expect(r.ms).toBeGreaterThan(0);
    }
  }, 120_000);
});

describe('ten complete devices hold a file whose owner is away', () => {
  it('a copy says it is gone: the first stand-in of the owner\'s list takes the file over; the owner, back, counts it without sending it again', async () => {
    const w = await world(15);
    await w.publish();
    const list = w.relay.lists.get(w.root)!, held = await w.having();
    expect(held.map(d => d.pub).sort()).toEqual(list.holders);
    expect(list.standIns).toHaveLength(4);

    net.off.add(w.owner.addr);
    const loser = held[3]!;
    for (const c of w.cids) await loser.store.deleteHeld(c);
    await w.hours(20);
    expect(await w.having()).toHaveLength(9);              // its owner was there today
    await w.hours(6);
    await vi.waitFor(async () => expect(await w.having()).toHaveLength(10), { timeout: 15_000 });
    const took = w.others.find(d => d.pub === list.standIns[0])!;
    expect((await w.having()).map(d => d.pub)).toContain(took.pub);
    // It is on no line, and still counts days later: repair is not undone (room.ts).
    const { room } = took.sm as unknown as { room: { deps: RoomDeps; round: Room['round']; usedBytes: Room['usedBytes'] } }, today = dayOf(Date.now());
    Object.assign(room.deps, { linesKeptDays: () => 100, isMine: () => false });
    for (let i = 1; i <= 10; i++) await room.round(new Set(), new Set(), today + i);
    expect(await room.usedBytes()).toBeGreaterThanOrEqual(150_000);
    await w.hours(30);
    expect(await w.having()).toHaveLength(10);             // and no second one
    expect(w.owner.sm.holderCounts(w.root).ever).toBe(10);

    net.off.delete(w.owner.addr);
    const owner = await w.restart(w.owner), now = () => [...owner.inner.trackedCids.get(w.root)!.confirmedProviders];
    await owner.inner.retryUnconfirmedDistributions();
    for (let i = 0; i < 3; i++) { await runShelfChecks(owner.inner.shelfCheckDeps); await w.settle(); }
    await vi.waitFor(() => { expect(now()).toContain(took.pub); expect(now()).not.toContain(loser.pub); }, { timeout: 20_000 });
    expect(now()).toHaveLength(10);
    expect(await w.having()).toHaveLength(10);
  }, 120_000);

  it('a file its owner deleted from elsewhere is not copied: the relays know, and every holder drops it; nor is one while a relay is silent', async () => {
    const w = await world(13);
    await w.publish();
    net.off.add(w.owner.addr);
    const loser = (await w.having())[0]!;
    for (const c of w.cids) await loser.store.deleteHeld(c);
    w.relay.answers = false;
    await w.hours(30);
    expect(await w.having()).toHaveLength(9);
    w.relay.answers = true;
    w.relay.withdrawnAt = Date.now();
    await w.hours(14);
    expect(await w.having()).toHaveLength(0);
  }, 120_000);

  it('the owner\'s delete reaches a stand-in that took the file over', async () => {
    const w = await world(13);
    await w.publish();
    net.off.add(w.owner.addr);
    const loser = (await w.having())[0]!;
    for (const c of w.cids) await loser.store.deleteHeld(c);
    await w.hours(26);
    const took = w.others.find(d => d.pub === w.relay.lists.get(w.root)!.standIns[0])!, ts = Date.now();
    await vi.waitFor(async () => expect((await w.having()).map(d => d.pub)).toContain(took.pub), { timeout: 15_000 });
    net.off.delete(w.owner.addr);
    await took.sm.onStorageMessage('delete', {
      cids: w.cids, ownerPub: w.owner.pub, timestamp: ts, signature: signStorageMsg(deletePayload('testnet', w.cids, w.owner.pub, ts), w.owner.app),
    });
    expect((await w.having()).map(d => d.pub)).not.toContain(took.pub);
  }, 120_000);
});
