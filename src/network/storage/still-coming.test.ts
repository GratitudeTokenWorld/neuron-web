import { expect, it, vi } from 'vitest';

/** A large file on a slow line: the owner waits for those who are taking it in, and only for those (coming.ts). On complete devices (test-world.ts). */

import { HOUR, net, world, type World } from './test-world';
import type { SliceFiles } from './slice-files';
import { comingPayload } from './coming';
import { signStorageMsg } from '../storage-signing';

const MINUTE = 60_000;
/** Everybody the owner has sent a request for the file to. Not its own lists: those name stand-ins too, who were asked nothing. */
const asked = (w: World) => requests.get(w)!;
const requests = new WeakMap<World, Set<string>>();
function listening(w: World): World {
  const sm = w.owner.sm as unknown as { deliver(kind: string, m: unknown, to: readonly string[]): string[] }, deliver = sm.deliver.bind(sm), to = new Set<string>();
  sm.deliver = (kind, m, pubs) => { if (kind === 'cache') for (const p of pubs) to.add(p); return deliver(kind, m, pubs); };
  requests.set(w, to);
  return w;
}
const settle = () => new Promise(r => setTimeout(r, 120));

/** The owner's uplink: a part goes out only when `let` says so, one more for each who waits. */
function slowLine(w: World, isPart: (path: string) => boolean) {
  const serve = net.servers.get(w.owner.addr)!, waiting: Array<{ number: number; go: () => void }> = [];
  net.servers.set(w.owner.addr, async req => {
    if (isPart(new URL(req.url).pathname)) await new Promise<void>(go => { waiting.push({ number: Number(req.url.split('.').at(-1)) || 0, go }); });
    return serve(req);
  });
  // Twice: a first look at a block, then all of it. And no more at once than the storer makes slices for: its "busy" costs two real seconds, which are eight minutes here.
  const go = async () => {
    for (let i = 0; i < 2; i++) {
      const now = waiting.splice(0).sort((a, b) => a.number - b.number), all = now.length;
      while (now.length > 0) { for (const w of now.splice(0, 20)) w.go(); await settle(); }
      if (i === 0) await vi.waitFor(() => expect(waiting.length).toBeGreaterThanOrEqual(all), { timeout: 3_000 }).catch(() => {});      // the last lot's second request
    }
    await settle();
  };
  return { waiting, go };
}
/** As the owner's loop runs: every half minute. */
async function minutes(w: World, n: number, each?: (minute: number) => Promise<void>) {
  for (let i = 1; i <= 2 * n; i++) {
    vi.setSystemTime(Date.now() + MINUTE / 2);
    await settle();
    await w.owner.inner.retryUnconfirmedDistributions();
    if (i % 2 === 0) await each?.(i / 2);
  }
}
/** Here half a minute passes in a tenth of a second, and a busy laptop may take longer to say a word. */
const allSay = (w: World, n: number) => vi.waitFor(() => expect(own(w).coming.of(w.root)).toHaveLength(n), { timeout: 20_000 });
/** One part more reaches everybody who is at it, and they have said so. The clock stands meanwhile: on a busy laptop it takes seconds, which would be many minutes here. */
async function part(w: World, line: ReturnType<typeof slowLine>) {
  const said = () => own(w).coming.files.get(w.root), had = new Map([...said() ?? []].map(([p, e]) => [p, e.have]));
  await vi.waitFor(async () => {
    await line.go();
    const t = w.owner.inner.trackedCids.get(w.root)!;
    for (const p of asked(w)) expect(t.confirmedProviders.has(p) || (said()?.get(p)?.have ?? -1) > (had.get(p) ?? -1)).toBe(true);
  }, { timeout: 30_000, interval: 50 });
}
const fastWords = (w: World) => { for (const d of w.others) (d.sm as unknown as { intake: { deps: { tellEveryMs?: number } } }).intake.deps.tellEveryMs = 50; };

it('whole copies: nobody else is asked while ten take it in, one part in ten minutes', async () => {
  const w = listening(await world(45, 1_200_000));   // larger than what is pushed
  fastWords(w);
  const line = slowLine(w, p => w.cids.slice(1).some(c => p.endsWith(c)));
  await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
  await settle();
  const first = asked(w).size;
  await allSay(w, 10);
  await minutes(w, 18, async m => { if (m === 8) { expect(w.owner.sm.holderCounts(w.root).live).toBe(0); } if (m % 9 === 0) await part(w, line); });
  expect([first, asked(w).size]).toEqual([first, first]);
  await vi.waitFor(() => expect(w.owner.sm.holderCounts(w.root).live).toBe(10), { timeout: 20_000 });
}, 120_000);

it('who stops getting on with it is replaced, and so is who never said anything', async () => {
  const w = listening(await world(45, 1_200_000));
  const talks = w.others.slice(0, 30);
  for (const d of talks) (d.sm as unknown as { intake: { deps: { tellEveryMs?: number } } }).intake.deps.tellEveryMs = 50;
  slowLine(w, p => w.cids.slice(1).some(c => p.endsWith(c)));
  await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
  await settle();
  const first = [...asked(w)], silent = first.filter(p => !talks.some(d => d.pub === p)).length;
  await minutes(w, 2);
  const then = asked(w).size;
  expect(then > 10).toBe(silent > 0);
  await minutes(w, 25);
  expect(asked(w).size).toBeGreaterThan(then + 3);      // drawn anew among all, so not always ten others
}, 120_000);

it('slices: after more than the patient rounds the fifty who are getting on keep their places', async () => {
  const w = listening(await world(75, 1_200_000)), { owner } = w;
  fastWords(w);
  Object.assign((owner.sm as unknown as { sliceFiles: SliceFiles }).sliceFiles, { wants: async () => true });
  Object.assign(owner.inner.intakes, { isSteady: () => true });
  const line = slowLine(w, p => p.includes('/block/') && !w.cids.includes(p.split('/').at(-1)!));
  await owner.sm.distributeContent(w.root, owner.pub, owner.app, w.cids.slice(1));
  await vi.waitFor(() => expect(asked(w)?.size).toBe(50), { timeout: 20_000 });
  const first = [...asked(w)].sort();
  await allSay(w, 50);
  await minutes(w, 40, async m => { if (m % 7 === 0) await part(w, line); });
  expect([...asked(w)].sort()).toEqual(first);
  await vi.waitFor(async () => { await line.go(); expect(owner.sm.holderCounts(w.root).live).toBe(50); }, { timeout: 30_000 });
}, 180_000);

type Own = { coming: { heard(w: unknown): void; of(c: string): string[]; files: Map<string, Map<string, { have: number }>> }; dropped: { note(c: string, p: string): void }; ledger: { network: string } };
const own = (w: World) => w.owner.sm as unknown as Own;
/** Ten have it; then `lost` of them are gone from the count and say that they are taking it in again. */
async function losing(lost: number, before?: (w: World, liars: string[]) => Promise<void>) {
  const w = listening(await world(45));
  Object.assign(w.owner.sm, { releasePublisherCopy: async () => {} });
  await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
  await vi.waitFor(() => expect(w.owner.sm.holderCounts(w.root).live).toBe(10), { timeout: 20_000 });
  const t = w.owner.inner.trackedCids.get(w.root)!, liars = [...t.confirmedProviders].slice(0, lost);
  for (const p of liars) t.confirmedProviders.delete(p);
  for (const d of w.others) if (!t.confirmedProviders.has(d.pub)) net.off.add(d.addr);     // nobody new answers: who is asked is what counts here
  await before?.(w, liars);
  for (const p of liars) {
    const d = w.others.find(o => o.pub === p)!, word = { cid: w.root, ownerPub: w.owner.pub, providerPub: p, have: 1, timestamp: Date.now() };
    own(w).coming.heard({ ...word, signature: signStorageMsg(comingPayload(own(w).ledger.network, word), d.app) });
  }
  asked(w).clear();
  t.lastDistributed = 0;
  await w.owner.inner.retryUnconfirmedDistributions();
  return [...asked(w)].filter(p => !liars.includes(p)).length;
}

/** One part is enough, and nothing says "released": as after a restart. */
const gone = async (w: World) => { await w.owner.store.deleteBlock(w.cids[2]!); };
it('with its own copy the owner asks nobody in their place', async () => { expect(await losing(8)).toBe(0); }, 60_000);
it('without one it asks others at once when few are left', async () => { expect(await losing(8, gone)).toBeGreaterThan(2); }, 60_000);
it('and nobody while enough are', async () => { expect(await losing(4, gone)).toBe(0); }, 60_000);

it('who just lost the file has no place for saying that it is coming', async () => {
  expect(await losing(5, async (w, liars) => { for (const p of liars) own(w).dropped.note(w.root, p); })).toBe(5);
}, 60_000);

it('whose taking in broke off is asked again in the owner\'s next round, and nobody else', async () => {
  const w = listening(await world(45, 1_200_000)), part = w.cids[2]!;
  fastWords(w);
  const serve = net.servers.get(w.owner.addr)!;
  let broken = true;
  net.servers.set(w.owner.addr, async req => (broken && req.url.includes(part) ? new Response(null, { status: 500 }) : serve(req)));
  const line = slowLine(w, p => p.endsWith(w.cids[1]!));
  await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
  await settle(); await settle();
  const first = [...asked(w)].sort();
  await allSay(w, 10);
  await line.go(); await settle();
  broken = false;
  await minutes(w, 3, () => line.go());
  await vi.waitFor(async () => { await line.go(); expect(w.owner.sm.holderCounts(w.root).live).toBe(10); }, { timeout: 20_000 });
  expect([...asked(w)].sort()).toEqual(first);
}, 120_000);

it('an owner that starts again meanwhile asks the same ten, who then tell it where it is now', async () => {
  const w = listening(await world(45, 1_200_000));
  fastWords(w);
  const line = slowLine(w, p => w.cids.slice(1).some(c => p.endsWith(c)));
  await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
  await settle();
  const first = [...asked(w)].sort();
  await allSay(w, 10);
  await settle(); await settle();                                              // all that there is to say now has been said
  const again = listening({ ...w, owner: await w.restart(w.owner) });
  await minutes(again, 1);
  expect([...asked(again)].sort()).toEqual(first);
  await allSay(again, 10);
  await minutes(again, 5);
  expect([...asked(again)].sort()).toEqual(first);
  await vi.waitFor(async () => { await line.go(); expect(again.owner.sm.holderCounts(w.root).live).toBe(10); }, { timeout: 20_000 });
}, 120_000);
