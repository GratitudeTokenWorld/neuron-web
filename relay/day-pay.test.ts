import { TEST_DATA_DIR } from './test-data-dir.js';
import './test-peer.js';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, sign, verify } from '../src/engine/core/keys.js';
import { hashHex, utf8ToBytes, type Hex } from '../src/engine/core/hash.js';
import { signDayShelf } from '../src/engine/content/day-check.js';
import { myPayPayload, shelfLines, signLines, type HeldLine, type Storer } from '../src/engine/content/day-pay.js';
import { gotPayload } from '../src/engine/content/intake.js';
import { COLLECT_PERIODS, PERIOD_DAYS } from '../src/engine/content/escrow.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { FILLER_BYTES, FILLER_MOST, fillerShelf } from '../src/engine/content/filler.js';
import { shelfRootOf } from '../src/engine/content/shelf-root.js';
import type { Archive, Closing } from './day-pay.js';
import { PayRelays } from '../src/network/storage/pay-relays.js';

/**
 * Two relays, each a copy of the module with a disk of its own, close a period together: from owners' lines and holders' shelves to what a checkpoint collects.
 */
const PART = 'aa'.repeat(4), N = 'testnet', DAY = STORAGE_EPOCH_MS, P = 700, D = P * PERIOD_DAYS, FEE = 1000n, GB = 1000;
type Key = ReturnType<typeof generateKeyPair>;
type Mod = typeof import('./day-pay.js');
interface Relay { key: Key; file: string; mod: Mod; down?: boolean; storers: (day: number) => Storer[]; passed: Closing['passed']; failed?: Closing['failed']; there?: Closing['there'] }
const owner = generateKeyPair(), other = generateKeyPair(), h1 = generateKeyPair(), h2 = generateKeyPair();
let relays: [Relay, Relay], n = 0;

async function start(key: Key, file: string): Promise<Mod> {
  vi.resetModules();
  process.env.DAY_PAY_FILE = file;
  const mod = await import('./day-pay.js');
  (await import('./day-over.js')).setStartedAt(0);
  delete process.env.DAY_PAY_FILE;
  await mod.loadDayPay();
  mod.setOwnKey(key.pub);
  opened.push(mod);
  journals.set(mod, (await import('../src/storage-node/journal.js')).Journal);
  return mod;
}
const opened: Mod[] = [], journals = new Map<Mod, typeof import('../src/storage-node/journal.js').Journal>();
/** The relay stops, and starts on the same disk. */
const restart = (r: Relay): Promise<Mod> => { r.mod.closeDayPay(); return start(r.key, r.file); };
/** What is on a disk, records that were deleted since included. */
const onDisk = async (file: string): Promise<string> => (await Promise.all(['.snap', '.log'].map(e => fs.readFile(file.replace(/\.json$/, e), 'utf8').catch(() => '')))).join('');
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
  const make = async (): Promise<Relay> => { const key = generateKeyPair(), file = path.join(TEST_DATA_DIR, `pay-${++n}.json`); return { key, file, mod: await start(key, file), storers: () => [{ owner: owner.pub, person: owner.pub, fee: FEE, reserved: GB }], passed: () => true }; };
  relays = [await make(), await make()];
});
afterEach(() => { vi.restoreAllMocks(); for (const m of opened.splice(0)) m.closeDayPay(); });

/** What a relay answers on a path for relays. */
async function get(r: Relay, url: string): Promise<unknown> {
  let status = 0, body = '';
  const res = { writeHead: (s: number) => { status = s; }, end: (b: string) => { body = b; } }, req = { url, headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  (url.startsWith('/day-pay') ? r.mod.handleDayPay : r.mod.handleShelfDay)(req as never, res as never);
  return status === 200 ? JSON.parse(body) : null;
}
const archive = { personOf: (p: Hex) => p as Hex | undefined, humanOf: (p: Hex) => p as Hex | undefined, reservedOf: () => GB, paysOn: (_o: string, _d: number) => true, small: (_d: number, _p: Iterable<Hex>): Hex[] => [] };
const tick = async (now: number, which: Relay[] = relays): Promise<void> => {
  for (const r of which) if (!r.down) {
    const peers = relays.filter(x => x !== r);
    await r.mod.dayPayTick(N, { ...archive, me: r.key, referees: relays.map(x => x.key.pub), passed: r.passed, failed: r.failed ?? (() => false), there: r.there ?? (() => true), storers: r.storers, now,
      ask: async p => (await Promise.all(peers.filter(x => !x.down).map(x => get(x, p)))).filter(x => x !== null) });
  }
};
const root = (s: string) => hashHex(utf8ToBytes(s));
const give = (to: Array<[Key, number]>, now: number, of = owner) => signLines({ network: N, owner: of.pub, part: PART, number: now, lines: to.map(([h, bytes]) => ({ holder: h.pub, filesRoot: root(h.pub + of.pub), bytes })) }, p => sign(p, of.priv));
function shelf(h: Key, day: number, lines: HeldLine[]) {
  const salt = randomBytes(16).toString('hex'), sorted = [...lines].sort((a, b) => (a.owner < b.owner ? -1 : 1));
  return { shelf: signDayShelf({ network: N, day, holder: h.pub, root: shelfRootOf(shelfLines(N, h.pub, salt, sorted)) }, p => sign(p, h.priv)), salt, lines: sorted.map(l => [l.owner, l.part, l.number]) };
}
/** Both holders post the shelf of a day to the relays that are up. */
function morning(day: number, to = relays.filter(r => !r.down), holders = [h1, h2]): void {
  for (const h of holders) {
    const post = shelf(h, day, relays.find(r => !r.down)!.mod.linesFor(N, h.pub, archive).held);
    for (const r of to) expect(r.mod.acceptShelf(N, post, archive, day * DAY + 1000)).toBe('stored');
  }
}
const lines = (now: number, to = relays) => { for (const r of to) expect(r.mod.acceptLines(N, give([[h1, 100], [h2, 50]], now), archive, now)).toBe('stored'); };
/** An hour and a bit after midnight. */
const after = (day: number) => (day + 1) * DAY + DAY / 20;
const pay = (r: Relay, who: Key, through = P - 1, now = after(D + 30)) => r.mod.payOf(N, who.pub, through, relays.map(x => x.key.pub), now);
async function days(from: number, to: number, each: (day: number) => void = day => morning(day)): Promise<void> {
  for (let d = from; d < to; d++) { each(d); await tick(after(d)); }
}

describe('two relays close a period', () => {
  it('and a checkpoint collects from both the same: what each holder kept, and what nobody earned', async () => {
    await tick(D * DAY);
    lines(D * DAY);
    await days(D, D + 30);
    expect(pay(relays[0], h1)).toBeUndefined();                       // the first of them closed it, the other has yet to sign
    await tick(after(D + 29) + 60_000); await tick(after(D + 29) + 120_000);
    for (const r of relays) {
      expect(pay(r, h1)).toEqual({ paid: 30n * 100n * 9n / 10n, paidThrough: P });
      expect(pay(r, h2)).toEqual({ paid: 30n * 50n * 9n / 10n, paidThrough: P });
      expect(pay(r, owner)).toEqual({ paid: 30n * 850n, paidThrough: P });
      expect(pay(r, h1, P)).toBeUndefined();                          // once
      expect(pay(r, other)).toBeUndefined();
      expect(pay(r, h1, 0, (P + COLLECT_PERIODS) * 30 * DAY)).toMatchObject({ paid: 2700n });
      expect(pay(r, h1, 0, (P + COLLECT_PERIODS + 1) * 30 * DAY)).toBeUndefined();     // expired
      expect(r.mod.payView(N, h1.pub, relays.map(x => x.key.pub)).closed).toEqual([[P, '2700', '0']]);
    }
    relays[0].mod = await restart(relays[0]);
    expect([await get(relays[0], `/day-pay?network=${N}&from=0&closed=0`), await get(relays[0], `/shelf-day?network=${N}&day=${D + 3}&holder=${h1.pub}`)]).toMatchObject([{ statements: [] }, null]);   // gone with the period
    expect(pay(relays[0], h1)).toEqual({ paid: 2700n, paidThrough: P });
  });

  it('a shelf that reached one of them, or a storer they see differently, costs that one its day and nobody else', async () => {
    lines(D * DAY);
    relays[1].storers = day => [{ owner: owner.pub, person: owner.pub, fee: day === D + 3 ? 100n : FEE, reserved: GB }, { owner: other.pub, person: other.pub, fee: 5n, reserved: GB }];
    relays[1].passed = (day, h) => !(day === D + 5 && h === h2.pub);
    await days(D, D + 30, day => { morning(day, [relays[0]]); if (day !== D + 1) { /* the same post to the other */ copyShelves(day); } });
    for (let i = 0; i < 3; i++) await tick(after(D + 30) + i * 60_000);
    for (const r of relays) {
      expect(pay(r, h1)!.paid).toBe((28n * 100n + 10n) * 9n / 10n);
      expect(pay(r, h2)!.paid).toBe((27n * 50n + 5n) * 9n / 10n);
      expect(pay(r, other)).toBeUndefined();
    }
  });

  it('each says once a day how many storers the other names whose chains it lacks, or has an older part of', async () => {
    const third = generateKeyPair(), said: string[] = [], of = (who: Key, fee: bigint): Storer => ({ owner: who.pub, person: who.pub, fee, reserved: GB });
    relays[0].storers = () => [of(owner, FEE), of(other, 5n)];
    relays[1].storers = () => [of(owner, FEE), of(other, 7n), of(third, 3n)];
    vi.mocked(console.log).mockImplementation((s: string) => { said.push(s); });
    lines(D * DAY);
    morning(D);
    for (let i = 0; i < 4; i++) await tick(after(D) + i * 60_000);
    expect(said.filter(s => s.includes('the other relays name')).sort()).toEqual([
      `[Pay] ${N} ${D}: of 2 storer(s) the other relays name, 0 are not known here and 1 have another fee`,
      `[Pay] ${N} ${D}: of 3 storer(s) the other relays name, 1 are not known here and 1 have another fee`]);
    relays.forEach(r => { r.storers = () => []; });
    morning(D + 1);
    for (let i = 0; i < 4; i++) await tick(after(D + 1) + i * 60_000);
    expect(said.filter(s => s.includes('the other relays name'))).toHaveLength(2);       // nobody named, nothing to say
  });

  it('where the others differ among themselves, only the one behind says so', async () => {
    const key = generateKeyPair(), file = path.join(TEST_DATA_DIR, `pay-${++n}.json`), said: string[] = [], of = (fee: bigint): Storer[] => [{ owner: owner.pub, person: owner.pub, fee, reserved: GB }];
    relays.push({ key, file, mod: await start(key, file), storers: () => of(7n), passed: () => true });
    relays[0].storers = relays[1].storers = () => of(FEE);
    vi.mocked(console.log).mockImplementation((s: string) => { said.push(s); });
    lines(D * DAY);
    morning(D);
    for (let i = 0; i < 4; i++) await tick(after(D) + i * 60_000);
    expect(said.filter(s => s.includes('the other relays name')).map(s => Number(/ (\d+) have another fee/.exec(s)![1])).sort()).toEqual([0, 0, 1]);
  });

  it('one that was down for days pays nobody for them, the fees go back, and both close alike', async () => {
    await tick(D * DAY); lines(D * DAY);
    await days(D, D + 10);
    relays[1].down = true;
    await days(D + 10, D + 14);
    expect(relays[0].mod.payView(N, h1.pub, relays.map(x => x.key.pub)).open[0]![1]).toBe(9);       // it waits: the tenth day's other statement came to nobody
    relays[1].down = false;
    await days(D + 14, D + 30);
    for (let i = 0; i < 4; i++) await tick(after(D + 30) + i * 60_000);
    for (const r of relays) expect([pay(r, h1)!.paid, pay(r, owner)!.paid]).toEqual([26n * 90n, 26n * 850n + 4n * 1000n]);
  });

  it('one whose disk was lost takes back what it signed, and the shelves with it', async () => {
    await tick(D * DAY); lines(D * DAY);
    await days(D, D + 12);
    relays[1].file = relays[1].file.replace('.json', '-new.json');
    relays[1].mod = await start(relays[1].key, relays[1].file);
    await tick(after(D + 11) + 60_000); await tick(after(D + 11) + 120_000);
    expect(relays[1].mod.acceptLines(N, give([[h1, 100], [h2, 50]], (D + 12) * DAY), archive, (D + 12) * DAY)).toBe('stored');
    relays[0].mod.acceptLines(N, give([[h1, 100], [h2, 50]], (D + 12) * DAY), archive, (D + 12) * DAY);
    await days(D + 12, D + 30);
    for (let i = 0; i < 4; i++) await tick(after(D + 30) + i * 60_000);
    // But for the last day before: its statement of it had come to nobody, and the shelf was only on that disk.
    for (const r of relays) expect(pay(r, h1)).toEqual({ paid: 29n * 90n, paidThrough: P });
  });

  it('one that lost its disk after the close takes the rows from the other, under its own signature', async () => {
    await tick(D * DAY); lines(D * DAY);
    await days(D, D + 30);
    await tick(after(D + 29) + 60_000); await tick(after(D + 29) + 120_000);
    relays[1].mod = await start(relays[1].key, relays[1].file.replace('.json', '-new.json'));
    await tick(after(D + 30)); await tick(after(D + 30) + 60_000);
    expect(pay(relays[1], h1)).toEqual({ paid: 2700n, paidThrough: P });
  });

  it('one that lost its disk years later has every closed period back, or it would sign no checkpoint with pay in it', async () => {
    await tick(D * DAY); lines(D * DAY);
    await days(D, D + 30);
    for (let i = 0; i < 3; i++) await tick(after(D + 30) + i * 60_000);
    const late = (P + 10) * 30;
    for (let i = 0; i < 25; i++) await tick(after(late - 1) + i * 60_000);
    relays[1].mod = await start(relays[1].key, relays[1].file.replace('.json', '-new.json'));
    // It may be told anything: only a period all have signed moves it on.
    const honest = relays[0].mod.handleDayPay; let lies = 3;
    relays[0].mod = { ...relays[0].mod, handleDayPay: (q, r) => (lies-- > 0 ? void (r.writeHead(200), r.end(JSON.stringify({ first: P, statements: [], closed: [[P + 9, [], []]] }))) : honest(q, r)) } as Mod;
    for (let i = 0; i < 3; i++) await tick(after(late) + i * 60_000);
    for (let i = 0; i < 12; i++) await tick(after(late + 1) + i * 60_000);         // asked anew each day
    const both = relays.map(r => pay(r, h1, P - 1, late * DAY));
    expect(both[0]!.paid).toBe(2700n);
    expect(both[1]).toEqual(both[0]);
  });

  it('one that lost its disk after the last day of a period signs nothing of days the other has not been asked about', async () => {
    await tick(D * DAY); lines(D * DAY);
    await days(D, D + 30);                                    // the second one closed the period; the first has not heard so
    relays[0].mod = await start(relays[0].key, relays[0].file.replace('.json', '-new.json'));
    for (let i = 1; i < 6; i++) await tick(after(D + 29) + i * 60_000);
    for (const r of relays) expect([pay(r, h1), pay(r, owner)]).toEqual([{ paid: 2700n, paidThrough: P }, { paid: 30n * 850n, paidThrough: P }]);
  });

  it('lines whose bytes no number adds up exactly hold up nobody\'s pay', async () => {
    const big = 2 ** 49, huge = { ...archive, reservedOf: () => 10 * big }, had = archive.reservedOf, sizes = [big, big - 1, big - 3, 7];
    await tick(D * DAY); lines(D * DAY);
    const devices = sizes.map(() => generateKeyPair());
    for (const r of relays) {
      r.storers = () => [{ owner: owner.pub, person: owner.pub, fee: FEE, reserved: GB }, { owner: other.pub, person: other.pub, fee: 1n, reserved: 10 * big }];
      expect(r.mod.acceptLines(N, give(devices.map((d, i) => [d, sizes[i]!]), D * DAY, other), huge, D * DAY)).toBe('stored');
      expect(r.mod.acceptLines(N, give([[devices[0]!, big + 1]], D * DAY + 1, other), huge, D * DAY + 1)).toBe('malformed');
    }
    archive.reservedOf = huge.reservedOf;
    try {
      await days(D, D + 30, day => { morning(day); morning(day, relays, devices); });
      for (let i = 0; i < 3; i++) await tick(after(D + 30) + i * 60_000);
    } finally { archive.reservedOf = had; }
    for (const r of relays) expect(pay(r, h1)).toEqual({ paid: 2700n, paidThrough: P });
  });

  it('a restart in between changes nothing', async () => {
    await tick(D * DAY); lines(D * DAY);
    await days(D, D + 7);
    for (const r of relays) r.mod = await restart(r);
    await days(D + 7, D + 30);
    for (let i = 0; i < 3; i++) await tick(after(D + 30) + i * 60_000);
    for (const r of relays) expect(pay(r, h1)).toEqual({ paid: 2700n, paidThrough: P });
  });

  it('a period that is never closed does not hold up the later ones for ever', async () => {
    await tick(D * DAY); lines(D * DAY);
    relays[1].down = true;
    await days(D, D + 2);
    expect(pay(relays[0], h1, P - 1, (P + 2) * 30 * DAY)).toBeUndefined();
    relays[1].down = false;
    const late = (P + 3) * 30;
    for (let i = 0; i < 25; i++) await tick(after(late - 1) + i * 60_000);
    // Period P is given up; the two after it are closed, with nothing in them but the storer's own fees.
    for (const r of relays) expect(pay(r, owner, P - 1, late * DAY)).toEqual({ paid: 60n * FEE, paidThrough: P + 2 });
  });
});

function copyShelves(day: number): void {
  for (const h of [h1, h2]) {
    const url = `/shelf-day?network=${N}&day=${day}&holder=${h.pub}`;
    let body = '';
    relays[0].mod.handleShelfDay({ url, headers: {}, socket: { remoteAddress: '127.0.0.1' } } as never, { writeHead: () => {}, end: (b: string) => { body = b; } } as never);
    expect(relays[1].mod.acceptShelf(N, (JSON.parse(body) as { post: unknown }).post, archive, day * DAY + 1000)).toBe('stored');
  }
}

describe('a statement', () => {
  it('is not shown before it is on disk, and not made before the others were heard', async () => {
    const [a, b] = relays;
    b.down = true;
    lines(D * DAY); morning(D, [a]);
    await tick(after(D));
    expect(await get(a, `/day-pay?network=${N}&from=${D}&closed=${P}`)).toMatchObject({ statements: [] });      // the other may hold what this disk lost
    b.down = false;
    const write = vi.spyOn(journals.get(a.mod)!.prototype, 'put').mockRejectedValue(new Error('disk full'));
    await expect(tick(after(D) + 60_000, [a])).rejects.toThrow('disk full');
    expect(await get(a, `/day-pay?network=${N}&from=${D}&closed=${P}`)).toMatchObject({ statements: [] });
    expect(a.mod.acceptLines(N, give([[h1, 7]], after(D)), archive, after(D))).toBe('stored');                 // in memory; over HTTP it is told that it could not be kept
    write.mockRestore();
    await tick(after(D) + 60_000, [a]);
    expect(a.mod.linesFor(N, h1.pub, archive).held).toMatchObject([{ bytes: 100 }]);                          // what never was on the disk is not in memory either
    await tick(after(D) + 120_000, [a]);
    expect((await get(a, `/day-pay?network=${N}&from=${D}&closed=${P}`) as { statements: unknown[] }).statements).toHaveLength(1);
  });

  it('is for other relays only', () => {
    let status = 0;
    for (const handle of [relays[0].mod.handleDayPay, relays[0].mod.handleShelfDay]) {
      handle({ url: '/day-pay?from=0&closed=0', headers: {}, socket: { remoteAddress: '198.51.100.7' } } as never, { writeHead: (s: number) => { status = s; }, end: () => {} } as never);
      expect(status).toBe(403);
    }
  });
});

describe('an owner\'s lines', () => {
  const GB = 2 * 1024 ** 3, at = D * DAY, put = (post: unknown, now = at, a: Partial<typeof archive> = {}) => relays[0].mod.acceptLines(N, post, { ...archive, reservedOf: () => 10 * GB, ...a }, now);
  it('say no more than what is reserved, or real holders would be left with nothing', () => {
    expect(put(give([[h1, 10 * GB + 1]], at))).toBe('more-than-reserved');
    expect(put(give([[h1, 10 * GB]], at))).toBe('stored');
    expect(put(give([[h2, 1]], at + 1))).toBe('more-than-reserved');
    expect(put(give([[h1, 10 * GB - 1], [h2, 1]], at + 2))).toBe('more-than-reserved');                 // what was given up still counts
    expect(put(give([[h1, 10 * GB - 2]], at + 3), at, { reservedOf: () => 1 })).toBe('stored');       // less is always taken
    expect(put(give([[h2, 1]], at + 3 * DAY), at + 3 * DAY)).toBe('stored');                            // the days a shelf may name it are over
    expect(put(give([[h1, 1]], at), at, { personOf: () => undefined })).toBe('not-a-person');
  });
  it('handed round from friend to friend, the same room is taken once: those who keep the files are not left with a part', () => {
    const friends = [other, h2, ...Array.from({ length: 8 }, () => generateKeyPair())];
    expect(put(give([[h1, 10 * GB]], at))).toBe('stored');
    friends.forEach((f, i) => {
      expect(put(give([[h1, 0], [f, 10 * GB]], at + 2 * i + 1), at + 2 * i + 1)).toBe('more-than-reserved');
      expect(put(give([[h1, 10 * GB]], at + 2 * i + 2), at + 2 * i + 2)).toBe('stored');
    });
    expect(relays[0].mod.linesFor(N, owner.pub, archive, at).given).toMatchObject([{ holder: h1.pub, bytes: 10 * GB, stands: 10 * GB }]);
    expect(put(give([[h1, 0]], at + 50), at + 50)).toBe('stored');                                      // nor in two messages
    expect(put(give([[h2, 1]], at + 51), at + 51)).toBe('more-than-reserved');
  });
  it('says what still counts of a line given up, and changes a line only so often', () => {
    put(give([[h1, 100]], at)); put(give([[h1, 40]], at + 1), at + 1);
    const given = (now: number) => relays[0].mod.linesFor(N, owner.pub, archive, now).given;
    expect(given(at)).toMatchObject([{ bytes: 40, stands: 100 }]);
    expect(given(at + 3 * DAY)).toMatchObject([{ bytes: 40, stands: 40 }]);
  });
  it('a person changes so many lines a day, and has so many, over all their devices; an active one is far from it', () => {
    const devices = Array.from({ length: 200 }, () => generateKeyPair().pub).sort(), max = relays[0].mod.MAX_CHANGES_A_DAY, one = { personOf: () => owner.pub };
    const change = (i: number, by: Key, now: number, bytes = 1 + (i % 2)) => put(signLines({ network: N, owner: by.pub, part: PART, number: now, lines: devices.map(holder => ({ holder, filesRoot: root('x'), bytes })) }, p => sign(p, by.priv)), now, one);
    const said = Array.from({ length: max / 200 + 2 }, (_, i) => change(i, i % 2 ? owner : other, at + i));   // the first of each device are new lines
    expect(said.every(s => s === 'stored')).toBe(true);
    expect([change(0, owner, at + 100), change(0, h1, at + 100), put(give([[h2, 1]], at + 100, h1), at + 100)]).toEqual(['not-now', 'stored', 'stored']);
    expect(change(0, owner, at + 101, 0)).toBe('stored');                                              // nor is an end refused
    expect(change(0, owner, at + DAY)).toBe('stored');
  });
  it('after a restart it still knows how much a person changed today and has, or the relays would take different lines', async () => {
    const one = { ...archive, personOf: () => owner.pub }, far = (i: number, k: number) => Array.from({ length: k }, (_, j) => h1.pub.slice(0, -64) + hashHex(utf8ToBytes(`${i} ${j}`))).sort();
    const give200 = (by: Key, holders: string[], now: number, bytes: number) => relays[0].mod.acceptLines(N, signLines({ network: N, owner: by.pub, part: PART, number: now, lines: holders.map(holder => ({ holder, filesRoot: root('x'), bytes })) }, p => sign(p, by.priv)), { ...one, reservedOf: () => 1e6 }, now);
    const same = far(0, 200), rounds = relays[0].mod.MAX_CHANGES_A_DAY / 200;
    for (let i = 0; i <= rounds; i++) expect(give200(owner, same, at + i, 1 + (i % 2))).toBe('stored');
    for (let i = 1; i < 20; i++) expect(give200(i < 10 ? owner : other, far(i, 200), at + 100 + i, 1)).toBe('stored');   // 4,000 in all
    await new Promise(r => setTimeout(r, 50));
    relays[0].mod = await restart(relays[0]);
    expect(give200(owner, same, at + 200, 5)).toBe('not-now');
    expect(give200(h1, [h2.pub], at + 201, 1)).toBe('more-than-reserved');
  });
  it('a wipe while a step waits for the others leaves nothing of the old network, on disk or in memory', async () => {
    for (let d = D; d < D + 4; d++) await tick(after(d));
    const r = relays[0], shown = async () => ((await get(r, `/day-pay?network=${N}&from=0&closed=0`)) as { statements?: unknown[] } | null)?.statements ?? [];
    expect((await shown()).length).toBeGreaterThan(0);
    let answer!: (v: unknown[]) => void;
    const step = r.mod.dayPayTick(N, { ...archive, me: r.key, referees: [r.key.pub], passed: r.passed, failed: () => false, there: () => true, storers: r.storers, now: after(D + 4), ask: () => new Promise(res => { answer = res; }) });
    r.mod.clearDayPay();
    answer([]);
    await step;
    expect(await shown()).toEqual([]);
    r.mod = await restart(r);
    expect(await shown()).toEqual([]);
  });
  it('of one whose lock pays nothing are for the free gigabyte: ten copies of it, on no shelf, and gone after a year or once they are more', async () => {
    const FREE = 1024 ** 3, dry = { reservedOf: () => 0, paysOn: () => false }, r = relays[0], none = { ...archive, ...dry };
    const swept = async (now: number) => { await r.mod.dayPayTick(N, { ...none, me: r.key, referees: [r.key.pub], passed: () => true, failed: () => false, there: () => true, storers: () => [], now, ask: async () => [] }); return r.mod.linesFor(N, owner.pub, none, now).given.filter(l => l.bytes > 0).length; };
    expect([put(give([[h1, 9 * FREE]], at), at, dry), put(give([[h2, FREE + 1]], at + 1), at + 1, dry), put(give([[h2, FREE]], at + 2), at + 2, dry)]).toEqual(['stored', 'more-than-reserved', 'stored']);
    const held = r.mod.linesFor(N, h1.pub, none, at).held;
    expect(held).toMatchObject([{ bytes: 9 * FREE, free: true }]);
    expect(r.mod.acceptShelf(N, shelf(h1, D, held), none, at)).toBe('unknown-line');               // for nothing, a hundred friends would water every walk down
    expect(r.mod.acceptShelf(N, shelf(h1, D, held), archive, at)).toBe('stored');
    expect([await swept(at + DAY), await swept(at + 399 * DAY), await swept(at + 402 * DAY)]).toEqual([2, 2, 0]);
    put(give([[h1, 10 * GB]], at + 402 * DAY), at + 402 * DAY);                                       // paid for, and then the lock ran dry
    expect(await swept(at + 403 * DAY)).toBe(0);
  });
  it('are kept since the day the relay says, which a restart does not change', async () => {
    const ask = async () => { const ts = Date.now(); let body = ''; relays[0].mod.handleMyPay({ url: `/my-pay?network=${N}&pub=${h1.pub}&ts=${ts}&sig=${sign(myPayPayload(N, h1.pub, ts), h1.priv)}&held=0`, headers: {}, socket: { remoteAddress: '198.51.100.9' } } as never, { writeHead: () => {}, end: (b: string) => { body = b; } } as never, () => archive, () => [], relays[0].key); return JSON.parse(body) as { since?: number; held: unknown[] }; };
    put(give([[h1, 5]], at));
    expect((await ask()).since).toBeUndefined();
    await tick(at); await tick(at + 5 * DAY);
    expect(await ask()).toMatchObject({ since: at, held: [] });
    relays[0].mod = await restart(relays[0]);
    expect((await ask()).since).toBe(at);
  });
  it('a message writes what it changed, not all there is', async () => {
    const many = Array.from({ length: 60 }, () => generateKeyPair().pub).sort();
    put(signLines({ network: N, owner: owner.pub, part: PART, number: at, lines: many.map(holder => ({ holder, filesRoot: root('x'), bytes: 1 })) }, p => sign(p, owner.priv)));
    const grew = async (f: () => void) => { const before = (await onDisk(relays[0].file)).length; f(); await new Promise(r => setTimeout(r, 30)); return (await onDisk(relays[0].file)).length - before; };
    await grew(() => {});
    const more = await grew(() => put(give([[h1, 5]], at + 1), at + 1));
    expect(more).toBeGreaterThan(100);
    expect(more).toBeLessThan(800);
  });
  it('the newest of a holder counts; an old message brings nothing back', () => {
    const old = give([[h1, 100]], at);
    put(old); put(give([[h1, 0]], at + 5000), at + 5000);
    expect(put(old, at + 6000)).toBe('stored');
    expect(relays[0].mod.linesFor(N, h1.pub, archive).held).toEqual([]);
    expect(put(old, at + DAY)).toBe('not-now');
  });
  it('one that ended still counts for two days on a shelf, then it is gone', async () => {
    put(give([[h1, 100]], at));
    const [held] = relays[0].mod.linesFor(N, h1.pub, archive).held as [HeldLine];
    put(give([[h1, 0]], at + 1), at + 1);
    const shelve = (day: number) => relays[0].mod.acceptShelf(N, shelf(h1, day, [held]), archive, day * DAY);
    expect([shelve(D), shelve(D + 2), shelve(D + 3)]).toEqual(['stored', 'stored', 'unknown-line']);
    await tick((D + 4) * DAY);
    expect(relays[0].mod.linesFor(N, owner.pub, archive).given).toEqual([]);
  });
});

describe('a person who gives too little space', () => {
  const GiB = 1024 ** 3, second = generateKeyPair(), LESS = 1 * GiB;
  /** By each relay: whom it counts so. What each account's lock pays for. */
  let small: Hex[][], reserved: Map<Hex, number>;
  const a = { ...archive, personOf: (p: Hex): Hex => (p === second.pub ? owner.pub : p), humanOf: (p: Hex): Hex => (p === second.pub ? owner.pub : p), reservedOf: (o: Hex) => reserved.get(o) ?? 0, paysOn: (o: Hex) => reserved.has(o), lessFrom: () => D + 60 };
  const post = (to: Array<[Key, number]>, at: number, of = owner, part = PART) => relays.map(r => r.mod.acceptLines(N,
    signLines({ network: N, owner: of.pub, part, number: at, lines: to.map(([h, bytes]) => ({ holder: h.pub, filesRoot: root(h.pub + of.pub + part), bytes })) }, p => sign(p, of.priv)), a, at));
  const one = (x: Relay, d: number, i: number, alone = false) => { const k = relays.indexOf(x); return x.mod.dayPayTick(N, { ...a, me: x.key, referees: relays.map(y => y.key.pub), passed: () => true, failed: () => false, there: () => true, storers: () => [], small: (_, people) => [...people].filter(p => small[k]!.includes(p)),
      now: after(d) + i * 60_000, ask: async p => (alone ? [] : (await Promise.all(relays.filter(y => y !== x).map(y => get(y, p)))).filter(y => y !== null)) }); };
  const day = async (d: number) => { for (let i = 0; i < 2; i++) for (const x of relays) await one(x, d, i); };
  const given = (of = owner) => relays.map(r => r.mod.linesFor(N, of.pub, a).given.filter(l => l.bytes > 0).map(l => `${l.holder === h1.pub ? 'h1' : 'h2'} ${l.part === PART ? 'first' : 'rest'}`).sort());
  const both = (x: string) => [x, x];
  beforeEach(() => { small = [[owner.pub], [owner.pub]]; reserved = new Map(); });

  it('has 1 GB kept free and not 10, once both relays say so, also after a restart; one alone takes nothing', async () => {
    small = [[owner.pub], []];
    expect(post([[h1, 9 * GiB]], D * DAY)).toEqual(both('stored'));
    await day(D);
    expect(post([[h2, GiB]], (D + 1) * DAY + DAY / 2)).toEqual(both('stored'));
    small = [[owner.pub], [owner.pub]];
    expect(post([[h1, LESS], [h2, 0]], (D + 1) * DAY + DAY / 2 + 1)).toEqual(both('stored'));
    await day(D + 1); await day(D + 2); await day(D + 3); await day(D + 4);
    for (const r of relays) r.mod = await restart(r);
    const at = (D + 5) * DAY + DAY / 2;
    expect(post([[h2, 1]], at)).toEqual(both('more-than-reserved'));
    small = [[], [owner.pub]];
    await day(D + 5);
    expect(post([[h2, 1]], at + DAY)).toEqual(both('stored'));
  });

  it('keeps all its lines for a week; then those of its later files go, and giving them back at once brings nothing', async () => {
    const rest = `${PART}r`;
    expect([post([[h1, LESS / 2], [h2, LESS / 2]], D * DAY), post([[h1, 4 * GiB], [h2, 4 * GiB]], D * DAY, owner, rest)]).toEqual([both('stored'), both('stored')]);
    for (let d = D; d < D + 8; d++) await day(d);
    expect(given()).toEqual(both('').map(() => ['h1 first', 'h1 rest', 'h2 first', 'h2 rest']));
    await day(D + 8);
    expect(given()).toEqual(both('').map(() => ['h1 first', 'h2 first']));
    expect(post([[h1, 4 * GiB]], (D + 9) * DAY + DAY / 2, owner, rest)).toEqual(both('more-than-reserved'));
    expect(post([[h1, LESS / 4]], (D + 9) * DAY + DAY / 2)).toEqual(both('stored'));               // less is always taken
  });

  it('who pays for the rest keeps it: only as much goes as is not paid for, the newest first', async () => {
    const rest = `${PART}r`;
    reserved.set(owner.pub, 15 * GiB);                                                            // pays for 5
    expect(post([[h1, 4 * GiB]], D * DAY, owner, rest)).toEqual(both('stored'));
    expect(post([[h2, 4 * GiB]], D * DAY + 1, owner, rest)).toEqual(both('stored'));
    for (let d = D; d < D + 9; d++) await day(d);
    expect(given()).toEqual(both('').map(() => ['h1 rest']));
    reserved.set(owner.pub, 17 * GiB);
    expect(post([[h2, 4 * GiB]], (D + 9) * DAY + DAY / 2, owner, rest)).toEqual(both('stored'));
    await day(D + 9); await day(D + 10);
    expect(given()).toEqual(both('').map(() => ['h1 rest', 'h2 rest']));
  });

  it('with less free, two accounts are told what each of them keeps: together that is what is free, or both would pay for it', async () => {
    const M = GiB / 1024;
    expect([post([[h1, 600 * M]], D * DAY), post([[h1, 900 * M]], D * DAY, second)].map(x => x[0])).toEqual(['stored', 'stored']);
    await day(D);
    const free = (of: Key): number => {
      let body = '';
      const ts = Date.now(), q = new URLSearchParams({ network: N, pub: of.pub, ts: String(ts), sig: sign(myPayPayload(N, of.pub, ts), of.priv) });
      relays[0].mod.handleMyPay({ url: `/my-pay?${q}`, headers: {}, socket: { remoteAddress: '198.51.100.7' } } as never, { writeHead: () => {}, end: (b: string) => { body = b; } } as never, () => a, () => [], relays[0].key);
      return (JSON.parse(body) as { free: number }).free;
    };
    vi.spyOn(Date, 'now').mockReturnValue((D + 1) * DAY + DAY / 2);
    expect([free(owner), free(second)]).toEqual([600 * M, 424 * M]);
  });

  it('a relay that was away is shown no more days at once than the asker reads, and is told that there are more', async () => {
    const names = Array.from({ length: 20_000 }, (_, i) => `02${hashHex(utf8ToBytes(`p${i}`))}`), x = relays[0];
    for (let d = D; d < D + 4; d++) await x.mod.dayPayTick(N, { ...a, me: x.key, referees: [x.key.pub, relays[1].key.pub], passed: () => true, failed: () => false, there: () => true, storers: () => [], small: () => names, now: after(d), ask: async () => [{}] });
    const shown = await get(x, `/day-pay?network=${N}&from=0&closed=0`) as { upTo: number; statements: Array<{ day: number }> };
    expect([shown.upTo, shown.statements.map(s => s.day), JSON.stringify(shown).length < 4_000_000]).toEqual([D + 1, [D, D + 1], true]);
    expect(await get(x, `/day-pay?network=${N}&from=${D + 2}&closed=0`)).toMatchObject({ statements: [{ day: D + 2 }, { day: D + 3 }] });
  });

  it('each relay knows whom it named itself, also where the other spares them, and after a restart', async () => {
    small = [[owner.pub], []];
    expect(post([[h1, LESS]], D * DAY)).toEqual(both('stored'));
    const named = () => relays.map(r => r.mod.namedHere(N)(owner.pub));
    expect(named()).toEqual([false, false]);
    await day(D);
    expect(named()).toEqual([true, false]);
    for (const r of relays) r.mod = await restart(r);
    expect(named()).toEqual([true, false]);
    small = [[], []];
    await day(D + 1);
    expect(named()).toEqual([false, false]);
  });

  it('whoever takes all lines away and comes back does not begin with the large part again', async () => {
    expect(post([[h1, LESS]], D * DAY)).toEqual(both('stored'));
    await day(D);
    expect(post([[h1, 0]], (D + 1) * DAY + DAY / 2)).toEqual(both('stored'));
    for (let d = D + 1; d < D + 20; d++) await day(d);
    expect(given()).toEqual([[], []]);
    expect(post([[h1, 9 * GiB]], (D + 20) * DAY + DAY / 2)).toEqual(both('more-than-reserved'));
    for (let d = D + 20; d < D + 184; d++) await day(d);                                          // half a year later it is forgotten
    expect(post([[h1, 9 * GiB]], (D + 184) * DAY + DAY / 2)).toEqual(both('stored'));
  });

  it('a relay that was away for ten days does not take the week of grace from anybody', async () => {
    expect(post([[h1, 8 * GiB]], D * DAY, owner, `${PART}r`)).toEqual(both('stored'));
    const [x, y] = relays;
    for (let d = D; d < D + 10; d++) for (let i = 0; i < 2; i++) await one(x, d, i, true);
    await day(D + 10);
    expect(given()).toEqual(both('').map(() => ['h1 rest']));
    for (let d = D + 11; d < D + 20; d++) await day(d);
    expect([given(), y.down]).toEqual([[[], []], undefined]);
  });

  it('an account that stops paying does not cost the person\'s other one what is free', async () => {
    small = [[], []];
    reserved.set(second.pub, 30 * GiB);
    expect(post([[h1, 4 * GiB], [h2, 16 * GiB]], D * DAY, second)).toEqual(both('stored'));
    expect(post([[h1, 8 * GiB]], D * DAY + 1)).toEqual(both('stored'));                          // the newer one
    reserved.delete(second.pub);
    await day(D);
    expect([given(), given(second)]).toEqual([both('').map(() => ['h1 first']), [[], []]]);
  });

  it('what is free is so once for all accounts of a person, and the app is told what is left of it', async () => {
    small = [[], []];
    expect(post([[h1, 7 * GiB]], D * DAY)).toEqual(both('stored'));
    expect(post([[h1, 4 * GiB]], D * DAY + 1, second)).toEqual(both('more-than-reserved'));
    expect(post([[h1, 3 * GiB]], D * DAY + 2, second)).toEqual(both('stored'));
    const from = (r: Relay): typeof fetch => async url => {
      let status = 0, headers = {}, body = '';
      r.mod.handleMyPay({ url: String(url).slice(8), headers: {}, socket: { remoteAddress: '198.51.100.8' } } as never, { writeHead: (s: number, h: object) => { status = s; headers = h; }, end: (b: string) => { body = b; } } as never, () => a, () => relays.map(x => x.key.pub), r.key);
      return new Response(body, { status, headers });
    };
    vi.spyOn(Date, 'now').mockReturnValue(D * DAY + DAY / 2);
    const app = new PayRelays({ bases: () => ['http://0', 'http://1'], network: () => N, referees: () => new Set(relays.map(r => r.key.pub)), sign: p => sign(p, owner.priv), fetch: (url, init) => from(relays[Number(String(url)[7])]!)(url, init) });
    expect(app.freeOf(owner.pub)).toEqual({ bytes: 10 * GiB });
    await app.mine(owner.pub);
    expect(app.freeOf(owner.pub)).toEqual({ bytes: 7 * GiB, less: { from: D + 60, free: 0 } });
    expect([app.freeSoon(owner.pub, (D + 45) * DAY), app.freeSoon(owner.pub, (D + 46) * DAY)]).toEqual([7 * GiB, 0]);   // locked two weeks ahead
    // What the other one gave up two hours ago is not charged to this one, though no new line may have it yet.
    vi.spyOn(Date, 'now').mockReturnValue(D * DAY + DAY * 0.6);
    expect(post([[h1, 0]], D * DAY + DAY * 0.6, second)).toEqual(both('stored'));
    expect((await app.mine(owner.pub))!.map(m => [m.free, m.list])).toEqual([[10 * GiB, 7 * GiB], [10 * GiB, 7 * GiB]]);
    expect(post([[h1, 3 * GiB]], D * DAY + DAY * 0.6 + 1, second)).toEqual(both('stored'));
    reserved.set(second.pub, 13 * GiB);                                                          // the other one pays for its own now
    await app.mine(owner.pub);
    expect(app.freeOf(owner.pub)).toEqual({ bytes: 10 * GiB, less: { from: D + 60, free: LESS } });
  });
});

describe('a network that is too full', () => {
  const GiB = 1024 ** 3, people = Array.from({ length: 20 }, () => generateKeyPair());
  /** Kept of what is offered, in hundredths; and what the owner's lock pays for now, and paid for on a day. */
  let full = 95, now = 1000 * GiB, then: (day: number) => number = () => 20 * GiB;
  const a = { ...archive, reservedOf: () => now, reservedOn: (_: Hex, day: number) => then(day), offeredBy: () => Math.floor((100 * 100) / full) };
  const day = async (d: number, says = full, r = relays) => {
    full = says;
    for (const p of people) for (const x of r) expect(x.mod.acceptShelf(N, shelf(p, d, relays[0].mod.linesFor(N, p.pub, a, d * DAY).held), a, d * DAY + 1000)).toBe('stored');
    for (let i = 0; i < 2; i++) for (const x of r) await x.mod.dayPayTick(N, { ...a, me: x.key, referees: relays.map(y => y.key.pub), passed: () => true, failed: () => false, there: () => true, storers: x.storers, now: after(d) + i * 60_000,
      ask: async p => (await Promise.all(relays.filter(y => y !== x).map(y => get(y, p)))).filter(y => y !== null) });
  };
  const put = (to: Array<[Key, number]>, at: number, of = owner) => relays.map(r => r.mod.acceptLines(N, give(to, at, of), a, at));
  beforeEach(async () => { full = 95; now = 1000 * GiB; then = () => 20 * GiB; expect(put(people.map(p => [p, 100]), D * DAY)).toEqual(['stored', 'stored']); });

  it('takes from an owner no more than it paid for when that began, on both relays alike, until there is room again', async () => {
    expect(put([[other, 30 * GiB]], D * DAY + 1)).toEqual(['stored', 'stored']);
    expect(put([[other, 100]], D * DAY + 2)).toEqual(['stored', 'stored']);
    await day(D);
    const later = (d: number) => put([[h1, 21 * GiB]], d * DAY + DAY / 2);
    expect(later(D + 1)).toEqual(['more-than-reserved', 'more-than-reserved']);
    await day(D + 1, 87);                                                       // below the first mark is not yet room
    expect(later(D + 2)).toEqual(['more-than-reserved', 'more-than-reserved']);
    for (const r of relays) r.mod = await restart(r);
    expect(later(D + 2)).toEqual(['more-than-reserved', 'more-than-reserved']);
    await day(D + 2, 70);
    expect(later(D + 3)).toEqual(['stored', 'stored']);
  });

  it('refuses no lost copy made again, and nobody the free gigabyte, however new', async () => {
    expect(put([[h1, 10 * GiB]], D * DAY + 1)).toEqual(['stored', 'stored']);
    await day(D);
    expect(put([[h1, 0], [h2, 9 * GiB]], D * DAY + DAY + DAY / 2)).toEqual(['stored', 'stored']);
    then = () => 0;                                                              // one that came after it began
    expect(put([[h1, 10 * GiB]], (D + 1) * DAY + DAY / 2, other)).toEqual(['stored', 'stored']);
    expect(put([[h2, 1]], (D + 1) * DAY + DAY / 2 + 1, other)).toEqual(['more-than-reserved', 'more-than-reserved']);
  });

  it('counts what was paid for until the relays knew it: what was listed meanwhile can be repaired', async () => {
    then = d => (d >= D + 2 ? 40 * GiB : 0);                                       // a lock of the day after the one they stated
    await day(D);                                                                // stated an hour into D + 1
    expect(put([[h1, 39 * GiB]], (D + 1) * DAY + DAY / 2)).toEqual(['stored', 'stored']);
    expect(put([[h2, 2 * GiB]], (D + 1) * DAY + DAY / 2 + 1)).toEqual(['more-than-reserved', 'more-than-reserved']);
  });

  it('tells an owner how much it may have listed, or its app would send what is refused whole, repairs included', async () => {
    const from = (r: Relay): typeof fetch => async url => {
      let status = 0, headers = {}, body = '';
      r.mod.handleMyPay({ url: String(url).slice(8), headers: {}, socket: { remoteAddress: '198.51.100.9' } } as never, { writeHead: (s: number, h: object) => { status = s; headers = h; }, end: (b: string) => { body = b; } } as never, () => a, () => relays.map(x => x.key.pub), r.key);
      return new Response(body, { status, headers });
    };
    const app = new PayRelays({ bases: () => ['http://0', 'http://1'], network: () => N, referees: () => new Set(relays.map(r => r.key.pub)), sign: p => sign(p, owner.priv), fetch: (url, init) => from(relays[Number(String(url)[7])]!)(url, init) });
    expect((await app.mine(owner.pub))?.map(m => m.may)).toEqual([undefined, undefined]);
    expect(app.mayKeep(owner.pub)).toBeUndefined();
    await day(D);
    expect((await app.mine(owner.pub))?.map(m => m.may)).toEqual([20 * GiB, 20 * GiB]);
    expect(app.mayKeep(owner.pub)).toBe(20 * GiB);
    await day(D + 1, 70);
    await app.mine(owner.pub);
    expect(app.mayKeep(owner.pub)).toBeUndefined();
  });

  it('is so only when both say it: one relay alone stops nobody', async () => {
    full = 95;
    const honest = a.offeredBy; let who = 0;
    a.offeredBy = () => (who++ < people.length ? honest() : 1000);
    await day(D);
    a.offeredBy = honest;
    expect(who).toBeGreaterThan(people.length);
    expect(put([[h1, 500 * GiB]], (D + 1) * DAY + DAY / 2)).toEqual(['stored', 'stored']);
  });
});

describe('who got files lately', () => {
  const MB = 1024 ** 2, rich = { ...archive, reservedOf: () => 10_000 * MB };
  /** The owners' lines of a morning, and the shelves the holders sign over them. */
  const day = (d: number, to: Array<[Key, number]>, of = owner, a = rich, sign: Key[] = to.map(([h]) => h), r = relays[0].mod) => {
    expect(r.acceptLines(N, give(to, d * DAY, of), a, d * DAY)).toBe('stored');
    for (const h of sign) expect(r.acceptShelf(N, shelf(h, d, r.linesFor(N, h.pub, a, d * DAY).held), a, d * DAY)).toBe('stored');
  };
  const got = (d = D, a: typeof archive = rich) => Object.fromEntries(relays[0].mod.intakesOf(N, [h1.pub, h2.pub, other.pub], a, d * DAY).map(([p, b]) => [p, Math.round(b / MB)]));

  it('is what came onto a holder\'s shelf that was not on the one before, halved every week', () => {
    day(D, [[h1, 40 * MB]]); day(D + 1, [[h1, 40 * MB]]);
    expect(got()).toEqual({ [h1.pub]: 40 });
    day(D + 7, [[h1, 50 * MB]]); day(D + 7, [[h2, 1]], other);
    expect(got(D + 7)).toEqual({ [h1.pub]: 30 });
    expect(got(D + 14)).toEqual({ [h1.pub]: 15 });
    expect(relays[0].mod.intakesOf('mainnet', [h1.pub], rich, D * DAY)).toEqual([]);
  });

  it('a line alone sends nobody to the back: whoever was never sent the files signs for none', () => {
    for (let i = 0; i < 40; i++) day(D + 4 * i, [[h1, 900 * MB], [h2, 900 * MB]], owner, rich, []);
    expect(got(D + 160)).toEqual({});
  });

  it('belongs to the person, whichever device got it; one\'s own files count for nothing', () => {
    const one = { ...rich, personOf: (p: Hex) => (p === h2.pub ? h1.pub : p), humanOf: (p: Hex) => (p === h2.pub ? h1.pub : p) };
    day(D, [[h2, 40 * MB]], owner, one);
    expect(got(D, one)).toEqual({ [h1.pub]: 40, [h2.pub]: 40 });
    day(D, [[h1, 90 * MB]], h2, one);
    expect(got(D, one)).toEqual({ [h1.pub]: 40, [h2.pub]: 40 });
  });

  it('outlives a restart and the end of a period, and is forgotten once it is nothing', async () => {
    day(D + 29, [[h1, 40 * MB]]);
    await tick((D + 30) * DAY);
    relays[0].mod = await restart(relays[0]);
    expect(got(D + 29)).toEqual({ [h1.pub]: 40 });
    for (let i = 1; i < 9; i++) await tick(after(D + 56) + i * 60_000);                    // its period is over and its shelves are gone, but for the last
    day(D + 58, [[h1, 41 * MB]]);
    expect(got(D + 58)[h1.pub]).toBeLessThan(5);
    await tick((D + 200) * DAY, [relays[0]]);
    expect((relays[0].mod.intakesOf(N, [h1.pub], rich, D * DAY))).toEqual([]);
  });
});

describe('a holder that fails', () => {
  const refs = () => relays.map(x => x.key.pub), asked = [h1.pub, h2.pub, other.pub];
  const out = (day: number, r = relays[0], a = archive) => r.mod.gotAnswer(N, asked, a, refs(), r.key, after(day))?.out ?? [];
  /** Two people's files on both holders. */
  const twoOwners = () => { lines(D * DAY); for (const r of relays) expect(r.mod.acceptLines(N, give([[h1, 10], [h2, 10]], D * DAY, other), archive, D * DAY)).toBe('stored'); };
  const h1Fails = (from: number, to: number) => { for (const r of relays) r.passed = (d, h) => !(h === h1.pub && d >= D + from && d < D + to); };

  it('on seven days of a period, by wrong answers all relays saw, loses the pay of that period; on six it does not', async () => {
    for (const n of [6, 7]) {
      for (const r of relays) { r.file = r.file.replace('.json', `-${n}.json`); r.mod = await start(r.key, r.file); r.failed = (d, h) => h === h1.pub && d < D + n; }
      h1Fails(0, n);
      await tick(D * DAY); lines(D * DAY);
      await days(D, D + 15);
      relays[0].mod = await restart(relays[0]);                       // what it counted is on disk
      await days(D + 15, D + 30);
      for (let i = 0; i < 3; i++) await tick(after(D + 30) + i * 60_000);
      for (const r of relays) expect([pay(r, h1)?.paid ?? 0n, pay(r, h2)!.paid]).toEqual([n === 7 ? 0n : 24n * 90n, 30n * 45n]);
    }
  });

  it('by hanging up is to get nothing new after seven days of it, until they are a month old; also after a restart', async () => {
    await tick(D * DAY); twoOwners(); h1Fails(0, 7);
    await days(D, D + 6);
    expect(out(D + 6)).toEqual([]);
    await days(D + 6, D + 8);
    expect(out(D + 8)).toEqual([h1.pub]);
    expect(out(D + 8, relays[0], { ...archive, personOf: p => (p === other.pub ? h1.pub : p) })).toEqual([h1.pub, other.pub]);   // the person, on whichever device
    relays[0].mod = await restart(relays[0]);
    expect([out(D + 8), out(D + 8, relays[1])]).toEqual([[h1.pub], [h1.pub]]);
    expect(out(D + 31)).toEqual([]);
  });

  it('is not one that was away, or that has one owner\'s files only, or on days most did not pass', async () => {
    await tick(D * DAY); twoOwners(); h1Fails(0, 30);
    relays[0].there = (_d, h) => h !== h1.pub;                        // the second relay heard it all day
    await days(D, D + 9);
    expect([out(D + 9), out(D + 9, relays[1])]).toEqual([[], [h1.pub]]);
    for (const r of relays) { r.there = undefined; r.passed = () => false; }
    await days(D + 9, D + 18);
    expect(out(D + 18)).toEqual([]);
  });

  it('is not one whose other owner left its line standing alone', async () => {
    await tick(D * DAY); twoOwners();
    await days(D, D + 1);
    for (const r of relays) r.mod.acceptLines(N, give([[h1, 0], [h2, 0]], (D + 1) * DAY, other), archive, (D + 1) * DAY);
    h1Fails(1, 30);
    await days(D + 1, D + 12, () => {});
    expect(out(D + 12)).toEqual([]);
  });
});

describe('what a relay tells anybody about who got files', () => {
  it('is signed, to the question it was asked, by a referee that has counted something', () => {
    const at = D * DAY, r = relays[0], refs = relays.map(x => x.key.pub), asked = [h2.pub, h1.pub];
    expect(r.mod.gotAnswer(N, asked, archive, refs, r.key, at)).toBeUndefined();
    r.mod.acceptLines(N, give([[h1, 40 * 1024 ** 2]], at), { ...archive, reservedOf: () => 10 * 1024 ** 3 }, at);
    r.mod.acceptShelf(N, shelf(h1, D, r.mod.linesFor(N, h1.pub, archive).held), archive, at);
    const a = r.mod.gotAnswer(N, asked, archive, refs, r.key, at)!;
    expect(a).toMatchObject({ by: r.key.pub, ts: at, of: [[h1.pub, 40 * 1024 ** 2]] });
    expect([verify(a.sig, gotPayload(N, asked, a), a.by), verify(a.sig, gotPayload(N, [h1.pub], a), a.by)]).toEqual([true, false]);
    // Who is on most of the time, of those asked about only, and under the same signature; nothing before a week is watched.
    expect(a.steady).toBeNull();
    const on = r.mod.gotAnswer(N, asked, archive, refs, r.key, at, { people: 90, has: p => p === h1.pub || p === other.pub })!;
    expect([on.steady, verify(on.sig, gotPayload(N, asked, on), on.by), verify(on.sig, gotPayload(N, asked, { ...on, steady: { people: 91, of: [h1.pub] } }), on.by)]).toEqual([{ people: 90, of: [h1.pub] }, true, false]);
    expect(r.mod.gotAnswer(N, asked, archive, refs, other, at)).toBeUndefined();
  });

  const G = 1024 ** 3, shownTo = (day: number, a: Archive = archive, r = relays[0]) => r.mod.gotAnswer(N, [h1.pub, h2.pub], a, relays.map(x => x.key.pub), r.key, after(day))?.kept;
  const rich = { ...archive, reservedOf: () => 1000 * G };

  it('says what a person was shown to keep for others: by a passed check of the last two weeks, a gigabyte of one owner at most', async () => {
    for (const r of relays) {
      r.passed = (_, h) => h === h1.pub;
      for (const [of, b] of [[owner, 3 * G], [other, G / 2]] as const) expect(r.mod.acceptLines(N, give([[h1, b], [h2, b]], D * DAY, of), rich, D * DAY)).toBe('stored');
    }
    morning(D);
    expect(shownTo(D - 1)).toEqual([]);                               // signed for, not checked yet
    await tick(after(D));
    expect(shownTo(D)).toEqual([[h1.pub, 1.5 * G]]);
    // For what one gives, one customer's paid files count in full; free ones of one person never do.
    expect([...relays[0].mod.shownNow(N, rich, after(D))]).toEqual([[h1.pub, 3.5 * G]]);
    // One person's two devices: the same owner counts once, and what is their own not at all.
    const one = { ...archive, personOf: (p: Hex) => (p === h2.pub ? h1.pub : p) };
    for (const r of relays) r.passed = () => true;
    await days(D + 1, D + 2);
    relays[0].mod = await restart(relays[0]);
    expect(shownTo(D + 1, one)).toEqual([[h1.pub, 2 * G], [h2.pub, 2 * G]]);
    expect(shownTo(D + 2, { ...archive, personOf: p => (p === h1.pub ? owner.pub : p) })).toEqual([[h1.pub, G / 2], [h2.pub, 1.5 * G]]);
    for (let d = D + 2; d <= D + 15; d++) await tick(after(d));
    expect([shownTo(D + 14), shownTo(D + 15)]).toEqual([[[h1.pub, 1.5 * G], [h2.pub, 1.5 * G]], []]);
  });

  it('a relay that is away, and so stops every statement, makes nobody doubted', async () => {
    relays[1].down = true;
    for (let d = D; d < D + 20; d++) { if (d === D) expect(relays[0].mod.acceptLines(N, give([[h1, 100], [h2, 50]], d * DAY), archive, d * DAY)).toBe('stored'); morning(d); await tick(after(d)); }
    expect(shownTo(D + 19)).toEqual([[h1.pub, 100], [h2.pub, 50]]);
  });
});

describe('a holder\'s shelf', () => {
  it('counts for a line whose owner\'s device was revoked that morning', () => {
    const now = D * DAY; lines(now);
    const post = shelf(h1, D, relays[0].mod.linesFor(N, h1.pub, archive).held);
    expect(relays[0].mod.acceptShelf(N, post, { ...archive, personOf: p => (p === owner.pub ? undefined : p) }, now)).toBe('stored');
  });
  it('is one a day, of lines that are there, with the root they give', () => {
    const now = D * DAY, take = (post: unknown, a = archive) => relays[0].mod.acceptShelf(N, post, a, now);
    lines(now);
    const held = relays[0].mod.linesFor(N, h1.pub, archive).held, good = shelf(h1, D, held), made = generateKeyPair();
    expect(take(shelf(h1, D, [...held, { owner: made.pub, part: PART, person: made.pub, number: 1, filesRoot: root('x'), bytes: 5 }]))).toBe('unknown-line');
    expect(take({ ...shelf(h1, D, [{ ...held[0]!, bytes: 1 }]) })).toBe('other-root');
    expect(take(good, { ...archive, personOf: () => undefined })).toBe('not-a-person');
    expect([take(good), take(good), take(shelf(h1, D, held)), take(shelf(h1, D + 1, held))]).toEqual(['stored', 'known', 'second', 'malformed']);
  });
});

describe('a device asks for its lines and pay', () => {
  it('only when it signed the question itself, now', async () => {
    const now = Date.now(), r = relays[0].mod, ask = (pub: string, ts: number, by: Key) => {
      let status = 0, body = '';
      r.handleMyPay({ url: `/my-pay?network=${N}&pub=${pub}&ts=${ts}&sig=${sign(myPayPayload(N, pub, ts), by.priv)}`, headers: {}, socket: { remoteAddress: '198.51.100.8' } } as never,
        { writeHead: (s: number) => { status = s; }, end: (b: string) => { body = b; } } as never, () => archive, () => relays.map(x => x.key.pub), relays[0].key);
      return { status, ...JSON.parse(body) as object };
    };
    const given = JSON.stringify(give([[h1, 70]], now)), post = async () => {
      let status = 0;
      await r.handleLines(Object.assign(Readable.from([given]), { headers: {}, socket: { remoteAddress: '198.51.100.8' } }) as never, { writeHead: (s: number) => { status = s; }, end: () => {} } as never, () => archive);
      return status;
    };
    expect(await post()).toBe(200);
    expect(ask(h1.pub, now, h1)).toMatchObject({ status: 200, held: [{ owner: owner.pub, bytes: 70 }], pay: { closed: [] } });
    expect(ask(owner.pub, now, owner)).toMatchObject({ status: 200, given: [{ holder: h1.pub, bytes: 70 }] });
    expect([ask(h1.pub, now, h2).status, ask(h1.pub, now - 3_600_000, h1).status]).toEqual([403, 403]);
    // Asking too often is refused, and leaves what earns the pay alone (S89).
    for (let i = 0; i < 30; i++) ask(h1.pub, now, h1);
    expect([ask(h1.pub, now, h1).status, await post()]).toEqual([429, 200]);
  });
});

describe('a holder\'s shelf of files nobody pays for', () => {
  const unpaid = (o: Partial<Archive> = {}) => ({ ...archive, reservedOf: () => 0, paysOn: () => false, freeDay: () => true, ...o });
  const freeShelf = (h: Key, day: number, held: HeldLine[]) => { const p = shelf(h, day, held), { sig: _, ...s } = p.shelf; return { ...p, shelf: signDayShelf({ ...s, kind: 'free' }, x => sign(x, h.priv)) }; };

  it('is taken on its drawn day only, of lines nobody pays for only, beside the paid one; it pays nothing', async () => {
    const r = relays[0], now = D * DAY + 1000, mixed = unpaid({ paysOn: o => o === owner.pub });
    lines(D * DAY);
    expect(r.mod.acceptLines(N, give([[h1, 30]], D * DAY, other), unpaid(), D * DAY)).toBe('stored');
    const held = r.mod.linesFor(N, h1.pub, mixed, now).held, paid = held.filter(l => !l.free), free = held.filter(l => l.free), good = freeShelf(h1, D, free), take = (p: unknown, a: Archive = mixed) => r.mod.acceptShelf(N, p, a, now);
    expect([paid.length, free.length]).toEqual([1, 1]);
    expect([take(good, unpaid({ freeDay: () => false })), take(good, unpaid({ freeDay: () => undefined }))]).toEqual(['not-now', 'not-now']);
    expect([take(freeShelf(h1, D, held)), take(freeShelf(h1, D, paid)), take(shelf(h1, D, free))]).toEqual(['unknown-line', 'unknown-line', 'unknown-line']);
    expect([take(good), take(good), take(freeShelf(h1, D, free)), take(shelf(h1, D, paid))]).toEqual(['stored', 'known', 'second', 'stored']);
    expect([r.mod.shelfOn(N, h1.pub, D)?.root.bytes, r.mod.shelfOn(N, h1.pub, D, 'free')?.root.bytes]).toEqual([100, 30]);
    r.mod.noteFree(N, h1.pub, D, true);
    r.mod = await restart(r);
    expect(r.mod.freeShelvesOn(N, D)).toMatchObject([[h1.pub, { kept: 30, lines: 1, passed: true }]]);
  });

  it('counts one\'s own files for nothing, and is forgotten after a month without another', async () => {
    const r = relays[0], now = D * DAY + 1000, mine = unpaid({ personOf: p => (p === other.pub ? h1.pub : p), humanOf: p => (p === other.pub ? h1.pub : p) });
    for (const o of [owner, other]) expect(r.mod.acceptLines(N, give([[h1, 30]], D * DAY, o), mine, D * DAY)).toBe('stored');
    expect(r.mod.acceptShelf(N, freeShelf(h1, D, r.mod.linesFor(N, h1.pub, mine, now).held), mine, now)).toBe('stored');
    expect(r.mod.freeShelvesOn(N, D)).toMatchObject([[h1.pub, { kept: 30, lines: 2 }]]);
    await tick(after(D + 29));
    expect(r.mod.freeShelvesOn(N, D)).toHaveLength(1);
    await tick(after(D + 30));
    expect(r.mod.freeShelvesOn(N, D)).toEqual([]);
  });

  it('of yesterday is still there to be counted when today\'s came first, also after a restart', async () => {
    const r = relays[0], a = unpaid(), put = (day: number) => r.mod.acceptShelf(N, freeShelf(h1, day, r.mod.linesFor(N, h1.pub, a, day * DAY).held), a, day * DAY + 1000);
    const shown = (day: number) => r.mod.gotAnswer(N, [h1.pub], a, relays.map(x => x.key.pub), r.key, after(day))?.kept;
    expect(r.mod.acceptLines(N, give([[h1, 30]], D * DAY), a, D * DAY)).toBe('stored');
    expect([put(D), put(D + 1)]).toEqual(['stored', 'stored']);
    r.mod = await restart(r);
    expect([D, D + 1].map(d => r.mod.freeShelvesOn(N, d).length)).toEqual([1, 1]);
    expect(shown(D + 1)).toEqual([]);
    r.mod.noteFree(N, h1.pub, D, true);
    r.mod = await restart(r);
    expect(shown(D + 1)).toEqual([[h1.pub, 30]]);
    expect([D, D + 1].map(d => r.mod.freeShelvesOn(N, d)[0]![1].passed)).toEqual([true, undefined]);
    // One only, and none that is not of yesterday.
    expect([put(D + 2), put(D + 4)]).toEqual(['stored', 'stored']);
    expect([D, D + 1, D + 2, D + 4].map(d => r.mod.freeShelvesOn(N, d).length)).toEqual([0, 0, 0, 1]);
  });

  it('once passed says what was kept until the next one is counted, and not for longer than two weeks', async () => {
    const r = relays[0], a = unpaid(), put = (day: number) => r.mod.acceptShelf(N, freeShelf(h1, day, r.mod.linesFor(N, h1.pub, a, day * DAY).held), a, day * DAY + 1000);
    const shown = (day: number) => r.mod.gotAnswer(N, [h1.pub], a, relays.map(x => x.key.pub), r.key, after(day))?.kept;
    expect(r.mod.acceptLines(N, give([[h1, 30]], D * DAY), a, D * DAY)).toBe('stored');
    expect([put(D), shown(D)]).toEqual(['stored', []]);
    r.mod.noteFree(N, h1.pub, D, true);
    expect(shown(D)).toEqual([[h1.pub, 30]]);
    expect(put(D + 7)).toBe('stored');
    r.mod = await restart(r);
    expect(shown(D + 7)).toEqual([[h1.pub, 30]]);
    r.mod.noteFree(N, h1.pub, D + 7, false);
    expect([shown(D + 29), shown(D + 30)]).toEqual([[[h1.pub, 30]], []]);
  });

  it('says it only for lines that still stand: a gigabyte handed on to the next friend is not shown by both', () => {
    const r = relays[0], a = unpaid(), at = D * DAY, shown = (day: number) => r.mod.gotAnswer(N, [h1.pub, h2.pub], a, relays.map(x => x.key.pub), r.key, after(day))?.kept;
    expect(r.mod.acceptLines(N, give([[h1, 30]], at), a, at)).toBe('stored');
    expect(r.mod.acceptShelf(N, freeShelf(h1, D, r.mod.linesFor(N, h1.pub, a, at).held), a, at + 1000)).toBe('stored');
    r.mod.noteFree(N, h1.pub, D, true);
    expect(shown(D)).toEqual([[h1.pub, 30]]);
    expect(r.mod.acceptLines(N, give([[h1, 10], [h2, 30]], at + DAY), a, at + DAY)).toBe('stored');
    expect(shown(D + 1)).toEqual([[h1.pub, 10]]);
    expect(r.mod.acceptLines(N, give([[h1, 0]], at + 2 * DAY), a, at + 2 * DAY)).toBe('stored');
    expect(shown(D + 2)).toEqual([]);
  });
});

describe('a holder\'s shelf of empty space', () => {
  const filler = (h: Key, day: number, n: number) => ({ shelf: signDayShelf({ network: N, day, holder: h.pub, root: fillerShelf(h.pub, Array.from({ length: n }, (_, i) => hashHex(utf8ToBytes(`${i}`)))).root, kind: 'filler' }, x => sign(x, h.priv)), salt: 'ab'.repeat(16), lines: [] as never[] });

  it('is taken once a day, of whole blocks and no more than is asked of anybody; yesterday\'s is still there to be counted, also after a restart', async () => {
    const r = relays[0], take = (p: unknown, day = D, a: Archive = archive) => r.mod.acceptShelf(N, p, a, day * DAY + 1000), on = (day: number) => r.mod.fillerShelvesOn(N, day).map(([h, s]) => [h, s.root.bytes / FILLER_BYTES]);
    const odd = (() => { const p = filler(h1, D, 2), { sig: _, ...s } = p.shelf; return { ...p, shelf: signDayShelf({ ...s, root: { ...s.root, bytes: s.root.bytes - 1 } }, x => sign(x, h1.priv)) }; })();
    expect([take(odd), take(filler(h1, D, FILLER_MOST + 1)), take({ ...filler(h1, D, 2), lines: [[owner.pub, 'aa'.repeat(4), 1]] }), take(filler(h1, D, 2), D, { ...archive, personOf: () => undefined })]).toEqual(['malformed', 'malformed', 'malformed', 'not-a-person']);
    expect([take(filler(h1, D, 2)), take(filler(h1, D, 2)), take(filler(h1, D, 3))]).toEqual(['stored', 'known', 'second']);
    expect(take(filler(h1, D + 1, 3), D + 1)).toBe('stored');
    r.mod.noteFiller(N, h1.pub, D);
    r.mod = await restart(r);
    expect([on(D), on(D + 1)]).toEqual([[[h1.pub, 2]], [[h1.pub, 3]]]);
    expect(r.mod.emptyShown(N, archive, D).shown.get(h1.pub)).toBe(2 * FILLER_BYTES);
    await tick(after(D + 40));
    expect([on(D), on(D + 1)]).toEqual([[], []]);
  });
});
