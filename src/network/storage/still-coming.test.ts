import { expect, it, vi } from 'vitest';

/** A large file on a slow line: the owner waits for those who are taking it in, and only for those (coming.ts). On complete devices (test-world.ts). */

import { HOUR, net, world, type World } from './test-world';
import type { SliceFiles } from './slice-files';

const MINUTE = 60_000;
type Insides = { assigned?: Set<string> };
const asked = (w: World) => (w.owner.inner.trackedCids.get(w.root) as Insides).assigned!;
const settle = () => new Promise(r => setTimeout(r, 120));

/** The owner's uplink: a part goes out only when `let` says so, one more for each who waits. */
function slowLine(w: World, isPart: (path: string) => boolean) {
  const serve = net.servers.get(w.owner.addr)!, waiting: Array<() => void> = [];
  net.servers.set(w.owner.addr, async req => {
    if (isPart(new URL(req.url).pathname)) await new Promise<void>(go => { waiting.push(go); });
    return serve(req);
  });
  return { waiting, go: async () => { for (let i = 0; i < 2; i++) { for (const go of waiting.splice(0)) go(); await settle(); } } };   // twice: a first look at a block, then all of it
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
const fastWords = (w: World) => { for (const d of w.others) (d.sm as unknown as { intake: { deps: { tellEveryMs?: number } } }).intake.deps.tellEveryMs = 50; };

it('whole copies: nobody else is asked while ten take it in, one part in ten minutes', async () => {
  const w = await world(45, 1_200_000);   // larger than what is pushed
  fastWords(w);
  const line = slowLine(w, p => w.cids.slice(1).some(c => p.endsWith(c)));
  await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
  await settle();
  const first = asked(w).size;
  await minutes(w, 18, async m => { if (m === 8) { expect(w.owner.sm.holderCounts(w.root).live).toBe(0); } if (m % 9 === 0) await line.go(); });
  expect([first, asked(w).size]).toEqual([first, first]);
  await vi.waitFor(() => expect(w.owner.sm.holderCounts(w.root).live).toBe(10), { timeout: 20_000 });
}, 120_000);

it('who stops getting on with it is replaced, and so is who never said anything', async () => {
  const w = await world(45, 1_200_000);
  const talks = w.others.slice(0, 30);
  for (const d of talks) (d.sm as unknown as { intake: { deps: { tellEveryMs?: number } } }).intake.deps.tellEveryMs = 50;
  slowLine(w, p => w.cids.slice(1).some(c => p.endsWith(c)));
  await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
  await settle();
  const first = [...asked(w)], silent = first.filter(p => !talks.some(d => d.pub === p)).length;
  await minutes(w, 2);
  const then = asked(w).size;
  expect(then > 10).toBe(silent > 0);
  await minutes(w, 20);
  expect(asked(w).size).toBeGreaterThan(Math.max(then, 20));
}, 120_000);

it('slices: after more than the patient rounds the fifty who are getting on keep their places', async () => {
  const w = await world(75, 1_200_000), { owner } = w;
  fastWords(w);
  Object.assign((owner.sm as unknown as { sliceFiles: SliceFiles }).sliceFiles, { wants: async () => true });
  Object.assign(owner.inner.intakes, { isSteady: () => true });
  const line = slowLine(w, p => p.includes('/block/') && !w.cids.includes(p.split('/').at(-1)!));
  await owner.sm.distributeContent(w.root, owner.pub, owner.app, w.cids.slice(1));
  await vi.waitFor(() => expect(asked(w)?.size).toBe(50), { timeout: 20_000 });
  const first = [...asked(w)].sort();
  await minutes(w, 40, async m => { if (m % 10 === 0) await line.go(); });
  expect([...asked(w)].sort()).toEqual(first);
  await vi.waitFor(async () => { await line.go(); expect(owner.sm.holderCounts(w.root).live).toBe(50); }, { timeout: 30_000 });
}, 180_000);
