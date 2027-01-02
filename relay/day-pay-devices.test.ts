import { TEST_DATA_DIR } from './test-data-dir.js';
import './test-peer.js';
import path from 'path';
import { Readable } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import { HOUR, net, world, type World } from '../src/network/storage/test-world';
import { mySeatsPayload, parseResult, signSeat, type CheckResult } from '../src/engine/content/day-check';
import { DAY_SLOTS, dayOf } from '../src/engine/content/checker-draw';
import { verify } from '../src/engine/core/keys';
import { TEST_ATTESTERS } from '../src/engine/core/test-identity';
import { isFillerLie } from '../src/engine/content/filler';
import { pieceGroups, rootOfGroups, type BlockProof } from '../src/engine/content/shelf-root';
import type { DayCheckDeps, ToldResult } from '../src/network/storage/day-checks';
import type { FillerKeeperDeps } from '../src/network/storage/filler-keeper';
import { makeFiller } from '../src/network/storage/filler-maker';
import { linesOfAll, relaysDiffer, type DayShelfDeps } from '../src/network/storage/day-shelf';
import { dayAskPayload } from '../src/network/storage/signed-shelf';
import type { SignedPresence } from '../src/engine/content/presence';
import type { HeldLine } from '../src/engine/content/day-pay';
import { lineAskPayload, type LineAsk } from '../src/network/storage/line-book';
import { blocksByLists } from '../src/network/storage/slice-files';
import { OwnerLines, OwnPieces, planLines, Takes, type OwnerLinesDeps } from '../src/network/storage/owner-lines';
import type { Room, RoomDeps } from '../src/network/storage/room';
import type { PayRelays } from '../src/network/storage/pay-relays';
import { fileBlocks } from '../src/network/smoke/pieces';
import type { LocalBlocks } from '../src/network/smoke/local-blocks';
import { signStorageMsg } from '../src/network/storage-signing';

/**
 * The daily pay between complete devices (src/network/storage/test-world.ts) and two relays, each a copy of the relay's own modules: an owner's lines, the
 * holders' shelves, the relays' check and a drawn person's. What the relays make of it over a month: day-pay.test.ts.
 */

type Pay = typeof import('./day-pay.js');
type Own = typeof import('./own-checks.js');
interface Relay { base: string; key: { pub: string; priv: string }; pay: Pay; own: Own; down?: boolean }
let n = 0;
const N = 'testnet', GB = 1024 ** 3;
const archive = { personOf: (p: string) => p, humanOf: (p: string) => p, reservedOf: () => 10 * GB, paysOn: (_o: string, _d: number) => true };

async function relay(key: Relay['key'], base: string): Promise<Relay> {
  vi.resetModules();
  n++;
  process.env.DAY_PAY_FILE = path.join(TEST_DATA_DIR, `dev-pay-${n}.json`); process.env.OWN_CHECKS_FILE = path.join(TEST_DATA_DIR, `dev-own-${n}.json`);
  const pay = await import('./day-pay.js'), own = await import('./own-checks.js');
  delete process.env.DAY_PAY_FILE; delete process.env.OWN_CHECKS_FILE;
  return { base, key, pay, own };
}

/** `fetch` as the devices use it: to the relays' own handlers. An address that is no referee's never answers. */
function reachable(relays: Relay[]): void {
  let ip = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const r = relays.find(x => url.startsWith(`${x.base}/`));
    if (!r || r.down) throw new Error('no answer');
    const at = url.slice(r.base.length), body = init.body as string | Uint8Array | undefined;
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body as string)]), {
      url: at, method: init.method ?? 'GET', headers: init.headers ?? {}, socket: { remoteAddress: `198.51.${(ip >> 8) & 255}.${ip++ & 255}` } }) as never;
    let status = 0, headers: Record<string, string> = {}, out = '';
    const res = { writeHead: (s: number, h: Record<string, string>) => { status = s; headers = h; }, end: (b?: string) => { out = b ?? ''; } } as never;
    if (at.startsWith('/my-pay')) r.pay.handleMyPay(req, res, () => archive, () => relays.map(x => x.key.pub), r.key);
    else if (at === '/lines') await r.pay.handleLines(req, res, () => archive);
    else if (at === '/shelf') await r.pay.handleShelf(req, res, () => archive);
    else await r.own.handleOwnCheck(req, res, r.key, () => true);
    return new Response(out, { status, headers });
  });
}
/** From the disk, unlike a deletion, which a signed shelf puts off. */
const lose = (d: World['others'][number], cid: string) => (d.store as unknown as { blocks: LocalBlocks }).blocks.delete(cid);

/** A paying owner's file on ten devices; early in a day, so nothing here runs past it. */
async function stored(slices = false) {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); } });
  const w = await world(slices ? 56 : 12), relays = [await relay(TEST_ATTESTERS[0]!, 'http://r0'), await relay(TEST_ATTESTERS[1]!, 'http://r1')];
  reachable(relays);
  const pays = (d: World['owner']) => {
    d.sm.setPayBases(() => ['http://r0', 'http://nobody', 'http://r1']);
    Object.assign((d.inner.ownerLines as unknown as { deps: OwnerLinesDeps }).deps, { reservedOf: () => 10 * GB });
  };
  for (const d of [w.owner, ...w.others]) pays(d);
  if (slices) {
    Object.assign((w.owner.sm as unknown as { sliceFiles: object }).sliceFiles, { wants: async (parts: readonly string[]) => parts.length > 0 });
    Object.assign(w.owner.inner.intakes, { isSteady: () => true });
    await w.owner.sm.distributeContent(w.root, w.owner.pub, w.owner.app, w.cids.slice(1));
    await vi.waitFor(() => expect(w.owner.sm.holderCounts(w.root).live).toBe(50), { timeout: 60_000, interval: 200 });
  } else await w.publish();
  const has = w.owner.inner.trackedCids.get(w.root)!.confirmedProviders, held = slices ? w.others.filter(d => has.has(d.pub)) : await w.having(), midnight = () => { vi.setSystemTime((dayOf(Date.now()) + 1) * 24 * HOUR + HOUR); };
  midnight();
  const given = await w.owner.inner.ownerLines.round();
  const lay = async () => { for (const d of held) await d.inner.dayShelf.round(); };
  const restart = async (d: World['owner']) => { const again = await w.restart(d); pays(again); return again; };
  return { ...w, relays, held, given, lay, restart, midnight };
}

describe('from an owner\'s copies to shelves both relays can pay by', () => {
  it('the owner gives each holder a line, each holder a shelf of it, and each relay checks it once in the day', async () => {
    const w = await stored(), day = dayOf(Date.now());
    expect(w.given).toBe(10);
    const ask = vi.spyOn(w.owner.store, 'askLine');
    expect(await w.owner.inner.ownerLines.round()).toBe(0);              // nothing changed: nobody is asked, nothing given
    expect(ask).not.toHaveBeenCalled();
    await w.lay();
    for (const h of w.held) {
      const mine = h.inner.dayShelf.signedOn(day)!;
      expect(mine.root).toMatchObject({ people: 1, bytes: w.bytes });
      for (const r of w.relays) expect(r.pay.shelfOn(N, h.pub, day)?.root).toEqual(mine.root);
    }
    const [h] = w.held;
    for (let i = 0; i < DAY_SLOTS - 3; i++) { await h!.inner.ownCheck.round(); vi.setSystemTime(Date.now() + 24 * HOUR / DAY_SLOTS); }
    for (const r of w.relays) expect(r.own.ownPassed(N, day, h!.pub)).toBe(h!.inner.dayShelf.signedOn(day)!.root.hash);
  }, 120_000);

  it('a file in slices: fifty lines, each over its holder\'s own slices, and a shelf of them passes', async () => {
    const w = await stored(true), day = dayOf(Date.now()), t = w.owner.inner.trackedCids.get(w.root)!, [h, other, third] = w.held;
    expect(w.given).toBe(50);
    expect(await w.owner.inner.ownerLines.round()).toBe(0);
    // Another number: both agree on a new line over the other slices, though the files on it are the same.
    const free = Array.from({ length: 70 }, (_, n) => n).find(n => ![...t.slices!.numbers.values()].includes(n))!;
    t.slices!.numbers.set(third!.pub, free);
    t.confirmedProviders.delete(third!.pub);
    Object.assign(t, { lastDistributed: 0 });
    t.slices!.placed = false;
    const off = new Set(w.others.filter(d => !t.confirmedProviders.has(d.pub) && d !== third).map(d => d.addr));
    for (const a of off) net.off.add(a);
    await w.owner.inner.retryUnconfirmedDistributions();
    await vi.waitFor(() => expect(t.confirmedProviders.has(third!.pub)).toBe(true), { timeout: 30_000, interval: 200 });
    vi.setSystemTime(Date.now() + HOUR / 20);                              // it answers an owner once a minute
    expect(await w.owner.inner.ownerLines.round()).toBe(1);
    for (const a of off) net.off.delete(a);

    for (const d of [h!, other!]) await d.inner.dayShelf.round();
    const sizes = await Promise.all((await h!.store.listCached()).map(async c => (await h!.store.blockSize(c))!)), bytes = sizes.reduce((n, b) => n + b, 0);
    expect(sizes).toHaveLength(4);
    expect(h!.inner.dayShelf.signedOn(day)!.root).toMatchObject({ people: 1, bytes });
    expect(other!.inner.dayShelf.signedOn(day)!.root.hash).not.toBe(h!.inner.dayShelf.signedOn(day)!.root.hash);
    for (let i = 0; i < DAY_SLOTS - 3; i++) { await h!.inner.ownCheck.round(); vi.setSystemTime(Date.now() + 24 * HOUR / DAY_SLOTS); }
    for (const r of w.relays) expect(r.own.ownPassed(N, day, h!.pub)).toBe(h!.inner.dayShelf.signedOn(day)!.root.hash);
  }, 240_000);

  it('a block missing from the disk fails the relays\' check of that day', async () => {
    const w = await stored(), day = dayOf(Date.now()), [h] = w.held;
    await w.lay();
    for (const c of w.cids.slice(1)) await lose(h!, c);
    for (let i = 0; i < DAY_SLOTS - 3; i++) { await h!.inner.ownCheck.round(); vi.setSystemTime(Date.now() + 24 * HOUR / DAY_SLOTS); }
    for (const r of w.relays) expect(r.own.ownPassed(N, day, h!.pub)).toBeUndefined();
  }, 120_000);

  it('with one referee silent there is no shelf; it is laid when that one is back; a stranger\'s silent relay stops nothing', async () => {
    const w = await stored(), day = dayOf(Date.now()), [h] = w.held;
    w.relays[1]!.down = true;
    await h!.inner.dayShelf.round();
    expect(h!.inner.dayShelf.signedOn(day)).toBeUndefined();
    w.relays[1]!.down = false;
    await h!.inner.dayShelf.round();
    for (const r of w.relays) expect(r.pay.shelfOn(N, h!.pub, day)).toBeDefined();
  }, 120_000);

  it('a shelf one relay did not take in is handed to it again', async () => {
    const w = await stored(), day = dayOf(Date.now()), [h] = w.held, through = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (url === 'http://r1/shelf' ? Promise.reject(new Error('cut')) : through(url, init)));
    await h!.inner.dayShelf.round();
    expect(w.relays.map(r => !!r.pay.shelfOn(N, h!.pub, day))).toEqual([true, false]);
    vi.stubGlobal('fetch', through);
    const again = await w.restart(h!);
    await again.inner.dayShelf.round();
    expect(w.relays.map(r => r.pay.shelfOn(N, h!.pub, day)?.root)).toEqual([again.inner.dayShelf.signedOn(day)!.root, again.inner.dayShelf.signedOn(day)!.root]);
  }, 120_000);

  it('a file that came after the last line, its owner gone since, does not cost the holder the line it has', async () => {
    const w = await stored(), more = await w.owner.store.store(new Uint8Array(30_000).fill(7)), before = w.relays[0]!.pay.linesFor(N, w.owner.pub, archive).given;
    w.owner.inner.files.index.set(more, { cid: more, sizeBytes: 30_000, timestamp: Date.now(), uploaderPub: w.owner.pub, public: true });
    await w.owner.sm.distributeContent(more, w.owner.pub, w.owner.app, []);
    await vi.waitFor(() => expect(w.owner.sm.holderCounts(more).live).toBe(10), { timeout: 20_000 });
    net.off.add(w.owner.addr);
    await w.lay();
    for (const h of w.held) expect(h.inner.dayShelf.signedOn(dayOf(Date.now()))!.root.bytes).toBe(w.bytes);
    net.off.delete(w.owner.addr);
    vi.setSystemTime(Date.now() + HOUR);
    await w.owner.inner.ownerLines.round();
    expect(w.held.map(h => w.relays[0]!.pay.linesFor(N, h.pub, archive).held[0]!.bytes)).toEqual(w.held.map(() => w.bytes));   // a line that only grows waits
    vi.setSystemTime(Date.now() + 5 * HOUR + 1);
    expect(await w.owner.inner.ownerLines.round()).toBeGreaterThanOrEqual(8);         // now it is on the lines too
    w.midnight();
    await w.lay();
    const sizes = w.held.map(h => h.inner.dayShelf.signedOn(dayOf(Date.now()))?.root.bytes);
    expect(sizes.filter(s => s === w.bytes + 30_000).length).toBeGreaterThanOrEqual(8);   // the days that pass at once here make the owner move a copy
    expect(before).toHaveLength(10);
  }, 120_000);

  it('a file deleted during the day can still be walked, is served to nobody, and is gone the next day; the owner\'s next line needs no answer', async () => {
    const w = await stored(), [h] = w.held, day = dayOf(Date.now());
    const more = await w.owner.store.store(new Uint8Array(30_000).fill(7));
    w.owner.inner.files.index.set(more, { cid: more, sizeBytes: 30_000, timestamp: Date.now(), uploaderPub: w.owner.pub, public: true });
    await w.owner.sm.distributeContent(more, w.owner.pub, w.owner.app, []);
    await vi.waitFor(() => expect(w.owner.sm.holderCounts(more).live).toBe(10), { timeout: 20_000 });
    vi.setSystemTime(Date.now() + 6 * HOUR + 1);
    await w.owner.inner.ownerLines.round();
    const both = (await w.having()).find(d => w.relays[0]!.pay.linesFor(N, d.pub, archive).held[0]?.bytes === w.bytes + 30_000)!;
    await both.inner.dayShelf.round();
    await both.inner.freeShelf.round();
    expect(both.inner.dayShelf.signedOn(day)!.root.bytes).toBe(w.bytes + 30_000);

    for (const c of w.cids) await both.store.releaseClaim(c, w.owner.pub);
    await both.store.deleteBlock(w.root);
    for (const c of w.cids) await both.store.deleteHeld(c);
    expect(await both.store.hasLocalBlock(w.root)).toBe(false);
    await expect(h!.store.fetchBlockFromProvider(both.addr, w.root, 5_000)).rejects.toThrow(/404/);
    for (let i = 0; i < DAY_SLOTS - 15; i++) { await both.inner.ownCheck.round(); vi.setSystemTime(Date.now() + 24 * HOUR / DAY_SLOTS); }
    for (const r of w.relays) expect(r.own.ownPassed(N, day, both.pub)).toBe(both.inner.dayShelf.signedOn(day)!.root.hash);

    const ask = vi.spyOn(w.owner.store, 'askLine');
    w.owner.inner.trackedCids.delete(w.root);
    w.owner.inner.files.index.delete(w.root);
    expect(await w.owner.inner.ownerLines.round()).toBeGreaterThanOrEqual(10);
    expect(ask).not.toHaveBeenCalled();
    w.midnight();
    await both.inner.dayShelf.round();
    expect(await both.store.localRange(w.root, 0, 1)).toBeNull();
    expect(both.inner.dayShelf.signedOn(dayOf(Date.now()))!.root.bytes).toBe(30_000);
  }, 120_000);
});

describe('a server that is full, and one that is leaving', () => {
  /** What `d` posts of itself reaches the owner, now and whenever it asks. */
  const heard = async (w: Awaited<ReturnType<typeof stored>>, d: World['owner']) => {
    const posted: SignedPresence[] = [], ask = (w.owner.sm as unknown as { presenceTransport: { fetch(p: string[]): Promise<SignedPresence[]> } }).presenceTransport.fetch;
    d.sm.setPresenceTransport({ post: async (e: SignedPresence) => { posted.push(e); }, fetch: ask } as never);
    w.owner.sm.setPresenceTransport({ post: async () => {}, fetch: async (pubs: string[]) => [...(await ask(pubs)).filter(e => e.beacon.pub !== d.pub), ...pubs.includes(d.pub) ? posted.slice(-1) : []] } as never);
    const say = async () => { await d.sm.broadcastStorageStats(d.pub, d.app); w.owner.inner.presence.accept(posted.at(-1)); return posted.at(-1)!; };
    return { say };
  };

  it('full: it takes in nothing new, but lays its shelf and is checked as before; one that cannot be read is not (S88)', async () => {
    const w = await stored(), [h] = w.held, { say } = await heard(w, h!);
    h!.sm.setPaused('full');
    expect((await say()).checkMe).toBeDefined();
    await h!.inner.dayShelf.round();
    expect(h!.inner.dayShelf.signedOn(dayOf(Date.now()))).toBeDefined();
    w.midnight();
    h!.sm.setPaused(Date.now() - HOUR);
    expect((await say()).checkMe).toBeUndefined();
    await h!.inner.dayShelf.round();
    expect(h!.inner.dayShelf.signedOn(dayOf(Date.now()))).toBeUndefined();
  }, 120_000);

  it('leaving: it is paid until another has its file, and then nobody counts on it', async () => {
    const w = await stored(), [h] = w.held, { say } = await heard(w, h!), counted = () => h!.sm.countedOn(h!.pub);
    expect(await counted()).toEqual({ people: 1, bytes: w.bytes });
    h!.sm.leaveAs(h!.pub, true);                        // as a person says it; a server's setting is `setLeaving`
    expect(['leavingAs', 'goesSoon'].map(f => [h!, w.owner].map(d => (d.sm as unknown as Record<string, (p: string) => boolean>)[f]!(d.pub)))).toEqual([[true, false], [true, false]]);
    expect((await say()).checkMe).toBeDefined();
    expect(w.owner.sm.holderCounts(w.root).live).toBe(9);
    // Nobody has replaced it yet: its line stands, and it earns.
    await w.owner.inner.ownerLines.round();
    expect(await counted()).toEqual({ people: 1, bytes: w.bytes });
    await h!.inner.dayShelf.round();
    for (const r of w.relays) expect(r.pay.shelfOn(N, h!.pub, dayOf(Date.now()))?.root.bytes).toBe(w.bytes);

    w.owner.inner.trackedCids.get(w.root)!.lastDistributed = 0;
    await w.owner.inner.retryUnconfirmedDistributions();
    await vi.waitFor(() => expect(w.owner.sm.holderCounts(w.root).live).toBe(10), { timeout: 20_000 });
    expect(await h!.store.hasLocalBlock(w.root)).toBe(true);
    await w.owner.inner.ownerLines.round();
    expect(await counted()).toEqual({ people: 0, bytes: 0 });
    expect(w.relays[0]!.pay.linesFor(N, w.owner.pub, archive).given.filter(l => l.bytes > 0)).toHaveLength(10);
    w.relays[1]!.down = true;
    expect(await counted()).toBeUndefined();            // one that does not say is no leave to switch it off
  }, 120_000);
});

describe('a line that no longer covers a file its holder keeps', () => {
  it('is agreed on anew, or the holder could not tell which files are on it', async () => {
    const w = await stored(), more = await w.owner.store.store(new Uint8Array(30_000).fill(7));
    w.owner.inner.files.index.set(more, { cid: more, sizeBytes: 30_000, timestamp: Date.now(), uploaderPub: w.owner.pub, public: true });
    await w.owner.sm.distributeContent(more, w.owner.pub, w.owner.app, []);
    await vi.waitFor(() => expect(w.owner.sm.holderCounts(more).live).toBe(10), { timeout: 20_000 });
    vi.setSystemTime(Date.now() + 6 * HOUR + 1);
    await w.owner.inner.ownerLines.round();
    const h = (await w.having()).find(d => w.relays[0]!.pay.linesFor(N, d.pub, archive).held[0]?.bytes === w.bytes + 30_000)!;
    // The account pays for less: the older file alone fits. Nothing was deleted.
    const deps = (w.owner.inner.ownerLines as unknown as { deps: OwnerLinesDeps }).deps, all = deps.filesOf;
    deps.filesOf = o => all(o).filter(f => f.cid === w.root);
    vi.setSystemTime(Date.now() + HOUR);
    expect(await w.owner.inner.ownerLines.round()).toBeGreaterThanOrEqual(8);
    const listed = vi.fn(async () => {});
    Object.assign((h.inner.dayShelf as unknown as { deps: object }).deps, { listed });
    w.midnight();
    await h.inner.dayShelf.round();
    expect(listed).toHaveBeenCalledWith(new Set([w.root]), new Set(), dayOf(Date.now()));
    expect(h.inner.dayShelf.signedOn(dayOf(Date.now()))?.root.bytes).toBe(w.bytes);
  }, 120_000);
});

describe('relays that do not show the same lines', () => {
  const line = (i: number, over: Partial<HeldLine> = {}): HeldLine => ({ owner: `o${i}`, part: 'aa'.repeat(4), person: `p${i}`, number: 1, filesRoot: 'r', bytes: 5, ...over });
  const ten = Array.from({ length: 10 }, (_, i) => line(i)), differ = (...a: HeldLine[][]) => relaysDiffer(a, linesOfAll(a));

  it('for many people are not believed; for one or two it is those people\'s own doing', () => {
    expect(differ(ten, [])).toBe(true);
    expect(differ(ten, ten.map((l, i) => (i < 3 ? { ...l, number: 2 } : l)))).toBe(true);
    expect(differ(ten, ten.slice(2))).toBe(false);
    expect(differ(ten, ten)).toBe(false);
    expect(differ(ten, [...ten, ...Array.from({ length: 16 }, (_, i) => line(20 + i, { person: 'p1' }))])).toBe(false);     // one person, many devices
    expect(differ(ten, ten.map(l => ({ ...l, bytes: 0 })))).toBe(true);
  });

  it('one person\'s line left out by one relay is not a file on no line: it is weeks before it is a spare', async () => {
    const w = await stored(), [h] = w.held as [World['owner']], room = (h.sm as unknown as { room: { deps: RoomDeps; usedBytes(): Promise<number> } }).room, { deps } = h.inner.dayShelf as unknown as { deps: DayShelfDeps };
    Object.assign(room.deps, { linesKeptDays: () => 100, offered: () => 1 });
    const lines = deps.lines;
    deps.lines = async me => (await lines(me))!.map((l, i) => (i === 0 ? l : []));
    for (let i = 0; i < 20; i++) { w.midnight(); await h.inner.dayShelf.round(); }
    expect([await h.store.hasLocalBlock(w.root), await room.usedBytes() >= w.bytes]).toEqual([true, true]);
  }, 120_000);

  it('take nobody\'s files off the device, and it does not forget what was agreed', async () => {
    const w = await stored(), [h] = w.held as [World['owner']], room = (h.sm as unknown as { room: { deps: RoomDeps } }).room, { deps } = h.inner.dayShelf as unknown as { deps: DayShelfDeps };
    Object.assign(room.deps, { linesKeptDays: () => 100, offered: () => 1 });
    const lines = deps.lines, others = ten.slice(0, 3);
    deps.lines = async me => (await lines(me))!.map((l, i) => (i === 0 ? [...l, ...others] : []));      // the second relay shows nothing
    for (let i = 0; i < 40; i++) { w.midnight(); await h.inner.dayShelf.round(); }
    expect(await h.store.hasLocalBlock(w.root)).toBe(true);
    deps.lines = lines;
    w.midnight(); await h.inner.dayShelf.round();
    expect(h.inner.dayShelf.signedOn(dayOf(Date.now()))?.root.bytes).toBe(w.bytes);
  }, 120_000);
});

describe('an account on two devices', () => {
  /** The same account on a phone that placed nothing itself; `more`: a second file of the first device. */
  async function two(slices = false) {
    const w = await stored(slices), more = await w.owner.store.store(new Uint8Array(30_000).fill(7));
    w.owner.inner.files.index.set(more, { cid: more, sizeBytes: 30_000, timestamp: Date.now(), uploaderPub: w.owner.pub, public: true });
    await w.owner.sm.distributeContent(more, w.owner.pub, w.owner.app, []);
    await vi.waitFor(() => expect(w.owner.sm.holderCounts(more).live).toBe(10), { timeout: 20_000 });
    vi.setSystemTime(Date.now() + 6 * HOUR + 1);
    await w.owner.inner.ownerLines.round();
    const deps = (w.owner.inner.ownerLines as unknown as { deps: OwnerLinesDeps }).deps, seen = { withdrawal: 0, own: [w.root, more] };
    const phone = new OwnerLines({ ...deps, deviceId: () => 'a new phone', filesOf: () => [], isLive: () => true, isOwn: (_, c) => seen.own.includes(c), lastWithdrawal: () => seen.withdrawal,
      blocksOf: async (_, f) => fileBlocks(f.cid, (await w.others.find(d => d.pub === f.holders[0])!.store.getBlock(f.cid))!, f.cid === more ? [] : undefined, w.owner.app) });
    const lines = () => w.relays[0]!.pay.linesFor(N, w.owner.pub, archive).given.filter(l => l.bytes > 0);
    return { ...w, more, phone, seen, lines };
  }

  it('one that placed nothing leaves the lines of the other alone', async () => {
    const w = await two(), before = w.lines();
    expect(before.length).toBeGreaterThanOrEqual(10);
    vi.setSystemTime(Date.now() + 5 * 24 * HOUR);
    expect(await w.phone.round()).toBe(0);
    expect(w.lines()).toEqual(before);
  }, 120_000);

  it('a file deleted from it, the other device lost: the holders say what is left and are paid for that', async () => {
    const w = await two(), held = w.held.filter(h => w.lines().some(l => l.holder === h.pub && l.bytes === w.bytes + 30_000));
    expect(held.length).toBeGreaterThan(5);
    for (const h of held) { for (const c of w.cids) { await h.store.releaseClaim(c, w.owner.pub); await h.store.deleteHeld(c); } }
    w.seen.own = [w.more]; w.seen.withdrawal = Date.now() + 1;
    expect(await w.phone.round()).toBe(0);                                  // the device that placed it may still say so itself
    w.midnight(); w.midnight(); w.midnight();
    for (const h of held) { await h.inner.dayShelf.round(); expect(h.inner.dayShelf.signedOn(dayOf(Date.now()))).toBeUndefined(); }
    expect(await w.phone.round()).toBeGreaterThanOrEqual(held.length);
    w.midnight();
    for (const h of held) { await h.inner.dayShelf.round(); expect(h.inner.dayShelf.signedOn(dayOf(Date.now()))?.root.bytes).toBe(30_000); }
    expect(await w.phone.round()).toBe(0);                                  // asked once for one deletion
  }, 120_000);

  it('the same for a file in slices: each holder shows the list the account signed, and its line is over its own slices', async () => {
    const w = await two(true), { root, more, owner } = w, tracked = owner.inner.trackedCids;
    const both = w.held.filter(h => w.lines().some(l => l.holder === h.pub) && tracked.get(more)!.confirmedProviders.has(h.pub));
    expect(both.length).toBeGreaterThan(5);
    await owner.inner.holderLists.publishDue();
    await vi.waitFor(async () => { for (const h of both) expect((await h.store.readClaims(root))!.claims[0]!.list?.slices).toBeDefined(); }, { timeout: 20_000 });
    for (const h of both) { await h.store.releaseClaim(more, owner.pub); await h.store.deleteHeld(more); }
    const [liar, bare, ...honest] = both, was = new Map(w.lines().map(l => [l.holder, l]));
    // One shows a list with its name at somebody else's number, one has none to show.
    const claims = liar!.store.readClaims.bind(liar!.store), none = bare!.store.readClaims.bind(bare!.store);
    liar!.store.readClaims = async c => { const s = await claims(c), l = s?.claims[0]?.list; return l?.slices ? { claims: [{ ...s!.claims[0]!, list: { ...l, slices: { ...l.slices, numbers: [...l.slices.numbers].reverse() } } }] } : s; };
    bare!.store.readClaims = async c => { const s = await none(c); return s && { claims: s.claims.map(({ list: _, ...x }) => x) }; };

    // A phone of the same account: it placed nothing, and has neither the file nor its lists.
    const deps = (owner.inner.ownerLines as unknown as { deps: OwnerLinesDeps }).deps, kept = new Map<string, Uint8Array>();
    const notes = { read: async (_: string, k: string) => kept.get(k), write: async (_: string, k: string, b: Uint8Array) => { kept.set(k, b); } } as unknown as typeof owner.store.notes;
    const from = (c: string, f: readonly string[]) => w.others.find(d => d.pub === f[0])!.store.getBlock(c).then(b => b ?? undefined);
    const pieces = new OwnPieces({ notes }, async (_, c, f) => { const b = await from(c, f); return b && fileBlocks(c, b, undefined, owner.app); });
    w.seen.own = [root]; w.seen.withdrawal = Date.now() + 1;
    const phone = new OwnerLines({ ...deps, deviceId: () => 'a new phone', filesOf: () => [], isLive: () => true, isOwn: (_, c) => w.seen.own.includes(c), inSlices: c => c === root, lastWithdrawal: () => w.seen.withdrawal,
      blocksOf: async (o, f, h) => {
        const whole = (await pieces.of(o, f))!, rest = f.lists && await blocksByLists(f.lists, f.numbers!.get(h)!, c => pieces.list(c, () => from(c, f.holders)));
        return rest ? [whole.find(b => b.cid === f.cid)!, ...rest] : whole;
      } });
    w.midnight(); w.midnight(); w.midnight();
    expect(await phone.round()).toBeGreaterThanOrEqual(both.length);
    const now = new Map(w.lines().map(l => [l.holder, l]));
    for (const h of honest) expect(now.get(h.pub)?.bytes).toBe(was.get(h.pub)!.bytes - 30_000);
    for (const h of [liar!, bare!]) expect(now.has(h.pub)).toBe(false);
    expect(new Set(honest.map(h => now.get(h.pub)!.filesRoot)).size).toBe(honest.length);
    w.midnight();
    for (const h of honest.slice(0, 5)) { await h.inner.dayShelf.round(); expect(h.inner.dayShelf.signedOn(dayOf(Date.now()))?.root.bytes).toBe(now.get(h.pub)!.bytes); }
  }, 240_000);
});

describe('a file on no line', () => {
  const FREE = 1024 ** 3;
  /** The relays have kept lines for long; the devices offer less than two such files take. */
  const small = (h: World['owner'], bytes: number) => Object.assign((h.sm as unknown as { room: { deps: RoomDeps } }).room.deps, { linesKeptDays: () => 100, offered: () => bytes });
  const ten = async (w: Awaited<ReturnType<typeof stored>>, h: World['owner'], days: number) => { for (let i = 0; i < days; i++) { w.midnight(); await h.inner.dayShelf.round(); } };
  const used = (h: World['owner']) => (h.sm as unknown as { room: Room }).room.usedBytes();

  it('is kept while there is room and goes for one that needs it; one on a line stays, paid for or free', async () => {
    const w = await stored(), [h, other] = w.held as [World['owner'], World['owner']];
    small(h, w.bytes); small(other, w.bytes * 100);
    await ten(w, h, 5);
    expect([await h.store.hasLocalBlock(w.root), await (h.sm as unknown as { room: Room }).room.hasRoom()]).toEqual([true, false]);   // full of what counts
    // The owner hides who has its files.
    for (const r of w.relays) r.pay.clearDayPay();
    await ten(w, h, 2);
    expect(await used(h)).toBeGreaterThanOrEqual(w.bytes);
    await ten(w, h, 2); await ten(w, other, 4);
    expect([await h.store.hasLocalBlock(w.root), await other.store.hasLocalBlock(w.root)]).toEqual([false, true]);
    expect(await used(other)).toBeLessThan(w.bytes);
  }, 120_000);

  it('the free gigabyte has lines too, and they are on no shelf', async () => {
    const w = await stored(), [h] = w.held as [World['owner']];
    for (const r of w.relays) r.pay.clearDayPay();
    Object.assign(archive, { reservedOf: () => 0, paysOn: () => false });
    try {
      Object.assign((w.owner.inner.ownerLines as unknown as { deps: OwnerLinesDeps }).deps, { reservedOf: () => 0 });
      expect(await w.owner.inner.ownerLines.round()).toBe(10);
      expect(w.bytes).toBeLessThan(FREE);
      small(h, w.bytes);
      await ten(w, h, 6);
      expect(h.inner.dayShelf.signedOn(dayOf(Date.now()))).toBeUndefined();
      expect([await h.store.hasLocalBlock(w.root), await used(h) >= w.bytes]).toEqual([true, true]);
      vi.setSystemTime(Date.now() + 181 * 24 * HOUR);
      expect(await w.owner.inner.ownerLines.round()).toBeGreaterThan(0);                  // signed anew before the relays forget them
      expect(await w.owner.inner.ownerLines.round()).toBe(0);
    } finally { Object.assign(archive, { reservedOf: () => 10 * GB, paysOn: () => true }); }
  }, 120_000);
});

describe('whom a device believes', () => {
  it('an answer counts with the signature of a referee under it, to this question; one that is missing leaves the device without any', async () => {
    const w = await stored(), [h] = w.held, relays = (h!.sm as unknown as { payRelays: PayRelays }).payRelays, through = globalThis.fetch;
    expect(await relays.mine(h!.pub)).toHaveLength(2);
    const bent = (change: (text: string, headers: Headers) => [string, Headers]) => vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const r = await through(url, init);
      if (!url.startsWith('http://r1/my-pay')) return r;
      const [text, headers] = change(await r.text(), new Headers(r.headers));
      return new Response(text, { headers });
    });
    bent((t, x) => [t, x]);
    expect(await relays.mine(h!.pub)).toHaveLength(2);
    bent((t, x) => [t.replace(/"bytes":\d+/, '"bytes":1'), x]);
    expect(await relays.mine(h!.pub)).toBeUndefined();
    bent((t, x) => { x.set('x-referee', w.others[0]!.pub); return [t, x]; });
    expect(await relays.mine(h!.pub)).toBeUndefined();
    let old: [string, Headers] | undefined;
    bent((t, x) => (old ??= [t, x]));
    expect(await relays.mine(h!.pub)).toHaveLength(2);
    vi.setSystemTime(Date.now() + 1000);
    expect(await relays.mine(h!.pub)).toBeUndefined();                      // an answer to an earlier question
  }, 120_000);

  it('a holder tells nobody but the owner which files are on a line', async () => {
    const w = await stored(), [h, other] = w.held, part = w.relays[0]!.pay.linesFor(N, h!.pub, archive).held[0]!.part;
    const q = (by: World['owner'], over: Partial<LineAsk> = {}) => {
      const ask = { owner: by.pub, part, holder: h!.pub, to: h!.addr, ts: Date.now(), files: [] as string[], words: '', ...over };
      return { ...ask, sig: signStorageMsg(lineAskPayload(N, ask), by.app) };
    };
    const list = async (ask: unknown) => { const a = await h!.store.onLineAsk!(ask); return a && JSON.parse(new TextDecoder().decode(a)) as string[]; };
    vi.setSystemTime(Date.now() + HOUR);
    expect(await list({ ...q(other!), owner: w.owner.pub })).toBeUndefined();
    expect(await list(q(w.owner, { to: other!.addr }))).toBeUndefined();
    expect(await list(q(w.owner, { ts: Date.now() - 2 * HOUR }))).toBeUndefined();
    expect(await list(q(other!))).toEqual([]);
    expect(await list(q(w.owner))).toEqual([w.root]);
  }, 120_000);
});

describe('a message to the relays', () => {
  it('has only the lines every one of them takes: two accounts that each came first at another relay both get what fits, and nothing is taken away', () => {
    const l = (holder: string, bytes: number, stands = bytes) => ({ holder, part: 'p', number: 1, filesRoot: '', bytes, stands }), x = (holder: string, bytes: number) => ({ holder, filesRoot: '', bytes });
    const mine = [l('a', 3), l('b', 4)], t = new Takes([{ lines: mine, list: 10 }, { lines: [], list: 6 }]);
    expect([t.take('p', x('a', 3)), t.take('p', x('b', 4)), t.take('p', x('c', 3)), t.take('p', x('b', 0))]).toEqual([true, false, true, true]);
    const over = new Takes([{ lines: [l('a', 3), l('b', 0, 5)], list: 4 }]);                       // one the relay ended, which still counts
    expect([over.take('p', x('b', 1)), over.take('p', x('a', 3)), over.take('p', x('a', 2))]).toEqual([false, true, true]);
  });
});

describe('who is on the lines', () => {
  const file = (cid: string, holders: string[], bytes = 10) => ({ file: { cid, holders }, bytes });
  const who = (live: string, lined: string, unpaid = '') => ({ live: (h: string) => live.includes(h), lined: (h: string) => lined.includes(h), paid: (h: string) => !unpaid.includes(h) });
  const all = [...'abcdefghijklm'];
  it('ten a file, those that are there first, of them who has a line; one away keeps its line until ten others have the file', () => {
    expect([...planLines([file('f', all)], 1000, who('abcdefghijklm', 'klm')).keys()].join('')).toBe('klmabcdefg');
    expect([...planLines([file('f', all)], 1000, who('', 'abc')).keys()].join('')).toBe('abc');
    const sliced = { ...file('f', all), file: { ...file('f', all).file, numbers: new Map(all.map((h, i) => [h, i])) } };
    expect([...planLines([sliced], 1000, who(all.join(''), '')).keys()].join('')).toBe(all.join(''));   // each of them has another part of it
    // Ten more than the fee counts, for they came back: the next file must not go without.
    const many = Array.from({ length: 60 }, (_, i) => `h${i}`), filed = (cid: string) => ({ file: { cid, holders: many, numbers: new Map(many.map((h, i) => [h, i])) }, bytes: 1 });
    // Over what may be listed nothing grows, also not a line the relays ended and still count; the oldest files have the room there is.
    const over = planLines([file('old', ['a', 'b'], 60), file('new', ['a', 'b'], 60)], -5, who('a', 'b'), new Map([['a', 200], ['b', 200]]), h => (h === 'a' ? 100 : 0));
    expect([...over].map(([h, fs]) => `${h} ${fs.map(f => f.cid).join()}`)).toEqual(['a old']);
    const shared = [...planLines([filed('old'), filed('new')], 100, { lined: () => true, live: () => true, paid: () => true }).values()].flat().map(f => f.cid);
    expect(['old', 'new'].map(c => shared.filter(x => x === c).length)).toEqual([50, 50]);
    expect([...planLines([file('f', all)], 1000, who('defghijk', 'abc')).keys()].join('')).toBe('defghijkab');
    expect([...planLines([file('f', all)], 1000, who('defghijklm', 'abc')).keys()].join('')).toBe('defghijklm');
    expect([...planLines([file('f', all)], 1000, who('abcdefghijklm', '', 'ab')).keys()].join('')).toBe('cdefghijkl');
  });
  it('never more than what is reserved: the newest files go without', () => {
    const plan = planLines([file('old', all), file('big', all, 1000), file('new', all)], 150, who(all.join(''), ''));
    expect([...plan].map(([h, f]) => h + f.map(x => x.cid)).join(' ')).toBe('aold,new bold,new cold,new dold,new eold,new fold gold hold iold jold');
  });
});

describe('room on the lines', () => {
  it('a line given up still takes its own, and only what comes on top of a line needs more', () => {
    const file = (cid: string, holders: string[], bytes: number) => ({ file: { cid, holders }, bytes }), any = { live: () => true, lined: () => false, paid: () => true };
    const who = (p: Map<string, Array<{ cid: string }>>) => [...p].map(([h, f]) => h + f.map(x => x.cid)).join(' ');
    const files = [file('x', ['a', 'b'], 40), file('y', ['a', 'c'], 30)];
    expect(who(planLines(files, 100, any))).toBe('ax bx');                                       // 100 to give: the newer file no longer fits
    expect(who(planLines(files, 100, any, new Map([['gone', 60]])))).toBe('ax');                 // 40 are free
    expect(who(planLines(files, 100, any, new Map([['gone', 60], ['a', 40]])))).toBe('ax');      // a has its room already; nothing for b
    expect(who(planLines(files, 100, any, new Map([['a', 70], ['b', 30]])))).toBe('ax,y');
  });
});

describe('a referee behind another address', () => {
  it('is reached where the app was built to reach it, though somebody else passes its answers on faster', async () => {
    const w = await stored(), pay = (w.held[0]!.inner.ownCheck as unknown as { deps: { relays: PayRelays } }).deps.relays, real = fetch;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.startsWith('http://proxy')) return real(url.replace('http://proxy', 'http://r1'), init);
      await new Promise(r => setImmediate(r));
      return real(url, init);
    });
    w.held[0]!.sm.setPayBases(() => ['http://r0', 'http://r1', 'http://proxy']);
    expect(await pay.mine(w.held[0]!.pub)).toHaveLength(2);
    expect(['http://r0', 'http://r1', 'http://proxy'].map(b => pay.keyAt(b))).toEqual([TEST_ATTESTERS[0]!.pub, TEST_ATTESTERS[1]!.pub, undefined]);
  }, 120_000);
});

describe('a drawn person checks holders, between complete devices', () => {
  /** A world with a file on ten devices; `checker` is told by a relay that it is drawn for `holders()`. */
  async function drawn() {
    const w = await stored(), { held } = w, checker = held[0]!, results: CheckResult[] = [], gave: string[] = [];
    const rest = held.slice(1, 4);
    const seat = (holder: string, to = checker.pub, day = dayOf(Date.now())) => signSeat({ network: 'testnet', day, holder, checker: to, person: to }, TEST_ATTESTERS[0]!);
    const relay = { seats: () => rest.map(h => seat(h.pub)) as unknown[] };
    checker.sm.setSeatsTransport({
      seats: async (ask) => { expect(verify(ask.sig, mySeatsPayload('testnet', ask.pub, ask.ts), checker.pub)).toBe(true); return [relay.seats(), 'junk', [null, { day: 1 }]]; },
      report: async (r) => { results.push(parseResult(structuredClone(r), 'testnet')!); return true; },
    });
    const deps = (checker.inner.dayChecker as unknown as { deps: DayCheckDeps }).deps, number = deps.number;
    Object.assign(deps, { random: () => 0, number: (s: Parameters<typeof number>[0], me: string) => { gave.push(s.holder); return number(s, me); } });
    return { ...w, rest, checker, results, gave, relay, seat, deps };
  }

  it('each holder signs one shelf a day and is walked once, with proofs; a restart opens the same shelf again', async () => {
    const w = await drawn(), day = dayOf(Date.now());
    expect(await w.checker.inner.dayChecker.round()).toBe(0);            // no shelf laid yet: asked again later, no number given
    expect(w.gave).toEqual([]);
    await w.lay();
    const roots = w.rest.map(d => d.inner.dayShelf.signedOn(day)!);
    expect(roots.map(r => r.root)).toEqual(roots.map(r => ({ hash: r.root.hash, people: 1, bytes: w.bytes })));
    expect(new Set(roots.map(r => r.root.hash)).size).toBe(3);           // each hides the names in its own way
    const again = await w.restart(w.rest[0]!);
    await again.inner.dayShelf.round();
    expect(again.inner.dayShelf.signedOn(day)).toEqual(roots[0]);

    expect(await w.checker.inner.dayChecker.round()).toBe(3);
    expect(w.results.map(r => [r.holder, r.verdict, r.why])).toEqual(w.rest.map(h => [h.pub, 'pass', '']));
    expect(w.results.map(r => r.shelf)).toEqual(roots.map(r => r.root.hash));
    vi.setSystemTime(Date.now() + HOUR);
    expect(await w.checker.inner.dayChecker.round()).toBe(0);
    expect(w.gave).toHaveLength(3);
  }, 120_000);

  it('a holder that lost a part of what it signed for does not pass, and gets no second number, also not after the checker restarted', async () => {
    const w = await drawn(), [loser] = w.rest;
    await w.lay();
    await lose(loser!, w.cids[1]!);
    w.relay.seats = () => [w.seat(loser!.pub)];
    expect(await w.checker.inner.dayChecker.round()).toBe(1);
    expect(w.results.map(r => [r.verdict, r.why])).toEqual([['nothing', 'no answer']]);
    vi.setSystemTime(Date.now() + HOUR);
    await loser!.inner.dayShelf.round();
    expect(loser!.inner.dayShelf.signedOn(dayOf(Date.now()))!.root.bytes).toBe(w.bytes);   // no new shelf that day
    expect(await w.checker.inner.dayChecker.round()).toBe(0);
    vi.setSystemTime(Date.now() + 24 * HOUR);
    await loser!.inner.dayShelf.round();
    expect(loser!.inner.dayShelf.signedOn(dayOf(Date.now()))).toBeUndefined();              // its line says more than it has
  }, 120_000);

  it('is walked once for each person a day, whoever asks how often, and its proof names no file', async () => {
    const w = await drawn(), [h] = w.rest, shelf = h!.inner.dayShelf;
    await w.lay();
    const q = { seat: w.seat(h!.pub), to: h!.addr, ts: Date.now() }, ask = { ...q, sig: signStorageMsg(dayAskPayload(q), w.checker.app) };
    const [one, two] = [(await shelf.admit(ask))!, (await shelf.admit(ask))!], pi = w.deps.number(one.tell, w.checker.pub);
    const read = async (cid: string, a: number, b: number) => (await h!.store.localRange(cid, a, b)) as Uint8Array;
    const walked = (await one.walk(pi, read, () => false))!, text = new TextDecoder('latin1').decode(await walked.proof());
    expect(text).toContain('"block"');
    for (const name of [...w.cids, w.owner.pub]) expect(text).not.toContain(name);
    expect(await two.walk(pi, read, () => false)).toBeUndefined();
    expect(await shelf.admit(ask)).toBeUndefined();
  }, 120_000);

  it('a shelf that cannot be laid again after a restart is not tried hour after hour, and there is no second one that day', async () => {
    const w = await drawn(), [h] = w.rest;
    await w.lay();
    await h!.store.notes.drop('pieces', w.cids[1]!);
    const again = await w.restart(h!), read = vi.spyOn(again.store.notes, 'read');
    await again.inner.dayShelf.round();
    expect(again.inner.dayShelf.signedOn(dayOf(Date.now()))).toBeUndefined();
    read.mockClear();
    await again.inner.dayShelf.round();
    expect(read.mock.calls.filter(([dir]) => dir !== 'pieces')).toEqual([]);
  }, 120_000);

  it('answers nobody without a seat of a referee for that checker, this device and this day', async () => {
    const w = await drawn(), [h, other] = w.rest;
    await w.lay();
    const today = dayOf(Date.now()), admit = (seat: object, over: object = {}, by = w.checker) => {
      const q = { seat, to: h!.addr, ts: Date.now(), ...over } as Parameters<typeof dayAskPayload>[0];
      return h!.inner.dayShelf.admit({ ...q, sig: signStorageMsg(dayAskPayload(q), by.app) });
    };
    expect((await admit(w.seat(h!.pub)))?.who).toBe(w.checker.pub);
    const stranger = signSeat({ network: 'testnet', day: today, holder: h!.pub, checker: w.checker.pub, person: w.checker.pub }, { pub: other!.pub, priv: other!.keys.priv });
    for (const [i, bad] of [
      admit(stranger), admit(w.seat(other!.pub)), admit(w.seat(h!.pub, w.checker.pub, today - 1)), admit(w.seat(h!.pub), {}, other!),
      admit(w.seat(h!.pub), { to: other!.addr }), admit(w.seat(h!.pub), { ts: Date.now() - 2 * HOUR }), admit({ ...w.seat(h!.pub), person: other!.pub }),
      h!.inner.dayShelf.admit(null), h!.inner.dayShelf.admit({ seat: 5 }),
    ].entries()) expect(await bad, `${i}`).toBeUndefined();
  }, 120_000);
});

describe('files nobody pays for', () => {
  it('are on a shelf of their own once a week, and each relay walks it; on other days there is none', async () => {
    const was = { ...archive }, w = await stored(), [h] = w.held as [World['owner']], day = () => dayOf(Date.now()), on = (r: Relay) => r.pay.shelfOn(N, h.pub, day(), 'free');
    try {
      let free: boolean | undefined;
      Object.assign(archive, { paysOn: () => false, freeDay: () => free });
      const asked = vi.spyOn((h.sm as unknown as { payRelays: PayRelays }).payRelays, 'mine'), round = async () => { await h.inner.dayShelf.round(); await h.inner.freeShelf.round(); };
      await round();
      expect([h.inner.dayShelf.signedOn(day()), h.inner.freeShelf.signedOn(day())]).toEqual([undefined, undefined]);
      free = false;
      await round();
      asked.mockClear();
      for (let i = 0; i < 5; i++) await h.inner.freeShelf.round();
      expect([asked.mock.calls.length, h.inner.freeShelf.signedOn(day())]).toEqual([0, undefined]);       // once it is told, it asks nobody again that day

      w.midnight();
      free = true;
      await round();
      const signed = h.inner.freeShelf.signedOn(day())!;
      expect(signed).toMatchObject({ kind: 'free', root: { people: 1, bytes: w.bytes } });
      for (const r of w.relays) expect(on(r)?.root).toEqual(signed.root);
      // A restart lays the same one again.
      const again = await w.restart(h), today = day();
      await again.inner.freeShelf.round();
      expect(again.inner.freeShelf.signedOn(today)).toEqual(signed);
      expect(again.inner.freeShelf.shownBytes(Infinity)).toBe(h.inner.freeShelf.shownBytes(Infinity));
      expect(h.inner.dayShelf.shownBytes(Infinity)).toBe(0);                   // free files are not counted before they are shown
      for (let i = 0; i < DAY_SLOTS - 3; i++) { await again.inner.freeCheck.round(); vi.setSystemTime(Date.now() + 24 * HOUR / DAY_SLOTS); }
      for (const r of w.relays) expect([r.own.ownPassed(N, today, h.pub, 'free'), r.own.ownPassed(N, today, h.pub)]).toEqual([signed.root.hash, undefined]);
    } finally { Object.assign(archive, was); delete (archive as { freeDay?: unknown }).freeDay; }
  }, 120_000);

  it('a drawn person walks that shelf with a seat for it, and the paid one with another', async () => {
    const was = { ...archive }, w = await stored(), [h, c] = w.held as [World['owner'], World['owner']], day = dayOf(Date.now());
    try {
      Object.assign(archive, { paysOn: () => false, freeDay: () => true });
      await h.inner.dayShelf.round(); await h.inner.freeShelf.round();
      const told: CheckResult[] = [], deps = (c.inner.dayChecker as unknown as { deps: DayCheckDeps }).deps, seat = (kind?: 'free') => signSeat({ network: N, day, holder: h.pub, checker: c.pub, person: c.pub, ...(kind ? { kind } : {}) }, TEST_ATTESTERS[0]!);
      Object.assign(deps, { seats: async () => [[seat(), seat('free')]], report: async (r: CheckResult) => { told.push(r); return true; }, random: () => 0 });
      await c.inner.dayChecker.round();
      vi.setSystemTime(Date.now() + 1);
      await c.inner.dayChecker.round();
      expect(told.map(r => parseResult(r, N))).toMatchObject([{ verdict: 'pass', kind: 'free', shelf: h.inner.freeShelf.signedOn(day)!.root.hash }]);       // there is no paid one to walk
    } finally { Object.assign(archive, was); delete (archive as { freeDay?: unknown }).freeDay; }
  }, 120_000);
});

describe('empty space', () => {
  it('a device fills it, each relay and a drawn person walk it, and filler that is none is told with its proof', async () => {
    const w = await stored(), [h, c] = w.held as [World['owner'], World['owner']], day = dayOf(Date.now()), blocks = new Map<string, Uint8Array>(), keeper = h.inner.filler;
    Object.assign((keeper as unknown as { deps: FillerKeeperDeps }).deps, {
      room: async () => ({ aim: 2, most: 2 }), make: makeFiller,
      files: { list: async () => [...blocks.keys()], read: async (n: string, a: number, b: number) => blocks.get(n)?.slice(a, b) ?? null, write: async (n: string, b: Uint8Array) => { blocks.set(n, b); }, drop: async (n: string) => { blocks.delete(n); } },
    });
    await keeper.fill();
    await keeper.round();
    const signed = keeper.signedOn(day)!;
    expect(signed).toMatchObject({ kind: 'filler', root: { people: 1, bytes: 16 * 1024 ** 2 } });
    for (const r of w.relays) expect(r.pay.shelfOn(N, h.pub, day, 'filler')?.root).toEqual(signed.root);
    for (let i = 0; i < DAY_SLOTS - 3; i++) { await h.inner.fillerCheck.round(); vi.setSystemTime(Date.now() + 24 * HOUR / DAY_SLOTS); }
    for (const r of w.relays) expect([r.own.ownPassed(N, day, h.pub, 'filler'), r.own.ownPassed(N, day, h.pub)]).toEqual([signed.root.hash, undefined]);

    // The next day its blocks are others', which cost nothing to make.
    w.midnight();
    const today = dayOf(Date.now()), { have } = keeper as unknown as { have: Map<number, string> };
    for (const [name, b] of blocks) {
      const other = b.slice().reverse();
      blocks.set(name, other);
      have.set(Number(name.slice(-6)), rootOfGroups(pieceGroups(other)));
      await h.store.notes.write('filler', name, pieceGroups(other));
    }
    await keeper.round();
    const told: ToldResult[] = [], deps = (c.inner.dayChecker as unknown as { deps: DayCheckDeps }).deps;
    const seat = signSeat({ network: N, day: today, holder: h.pub, checker: c.pub, person: c.pub, kind: 'filler' }, TEST_ATTESTERS[0]!);
    Object.assign(deps, { seats: async () => [[seat]], report: async (r: ToldResult) => { told.push(r); return true; }, random: () => 0 });
    const again = deps.memory.get('neuronchain_day_checks'), ask = deps.store.askWalk;
    // Hung up on: the holder heard the knock, so there is no second try that day.
    deps.store.askWalk = async () => { throw new Error('hung up'); };
    await c.inner.dayChecker.round();
    vi.setSystemTime(Date.now() + 1);
    await c.inner.dayChecker.round();
    deps.store.askWalk = ask;
    await c.inner.dayChecker.round();
    expect(told).toEqual([]);
    deps.memory.set('neuronchain_day_checks', again ?? 'null');
    await c.inner.dayChecker.round();
    vi.setSystemTime(Date.now() + 1);
    await c.inner.dayChecker.round();
    const proof = told[0]?.lie;
    expect(parseResult(told[0], N)).toMatchObject({ kind: 'filler', verdict: 'fail', shelf: keeper.signedOn(today)!.root.hash });
    expect(await isFillerLie(N, h.pub, keeper.signedOn(today)!.root, JSON.parse(JSON.stringify(proof)) as BlockProof, async () => {})).toBe(true);
  }, 120_000);
});
