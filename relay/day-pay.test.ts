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
import { shelfRootOf } from '../src/engine/content/shelf-root.js';
import type { Closing } from './day-pay.js';

/**
 * Two relays, each a copy of the module with a disk of its own, close a period together: from owners' lines and holders' shelves to what a checkpoint collects.
 */
const PART = 'aa'.repeat(4), N = 'testnet', DAY = STORAGE_EPOCH_MS, P = 700, D = P * PERIOD_DAYS, FEE = 1000n, GB = 100;
type Key = ReturnType<typeof generateKeyPair>;
type Mod = typeof import('./day-pay.js');
interface Relay { key: Key; file: string; mod: Mod; down?: boolean; storers: (day: number) => Storer[]; passed: Closing['passed'] }
const owner = generateKeyPair(), other = generateKeyPair(), h1 = generateKeyPair(), h2 = generateKeyPair();
let relays: [Relay, Relay], n = 0;

async function start(key: Key, file: string): Promise<Mod> {
  vi.resetModules();
  process.env.DAY_PAY_FILE = file;
  const mod = await import('./day-pay.js');
  delete process.env.DAY_PAY_FILE;
  await mod.loadDayPay();
  mod.setOwnKey(key.pub);
  return mod;
}
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
  const make = async (): Promise<Relay> => { const key = generateKeyPair(), file = path.join(TEST_DATA_DIR, `pay-${++n}.json`); return { key, file, mod: await start(key, file), storers: () => [{ owner: owner.pub, person: owner.pub, fee: FEE, reserved: GB }], passed: () => true }; };
  relays = [await make(), await make()];
});
afterEach(() => { vi.restoreAllMocks(); });

/** What a relay answers on a path for relays. */
async function get(r: Relay, url: string): Promise<unknown> {
  let status = 0, body = '';
  const res = { writeHead: (s: number) => { status = s; }, end: (b: string) => { body = b; } }, req = { url, headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  (url.startsWith('/day-pay') ? r.mod.handleDayPay : r.mod.handleShelfDay)(req as never, res as never);
  return status === 200 ? JSON.parse(body) : null;
}
const archive = { personOf: (p: Hex) => p as Hex | undefined, humanOf: (p: Hex) => p as Hex | undefined, reservedOf: () => GB };
const tick = async (now: number, which: Relay[] = relays): Promise<void> => {
  for (const r of which) if (!r.down) {
    const peers = relays.filter(x => x !== r);
    await r.mod.dayPayTick(N, { ...archive, me: r.key, referees: relays.map(x => x.key.pub), passed: r.passed, storers: r.storers, now,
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
    expect((await fs.readFile(relays[0].file, 'utf8')).length).toBeLessThan(3000);     // the period's shelves and statements are gone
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
    relays[1].file += '.new';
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
    relays[1].mod = await start(relays[1].key, relays[1].file + '.new');
    await tick(after(D + 30)); await tick(after(D + 30) + 60_000);
    expect(pay(relays[1], h1)).toEqual({ paid: 2700n, paidThrough: P });
  });

  it('one that lost its disk after the last day of a period signs nothing of days the other has not been asked about', async () => {
    await tick(D * DAY); lines(D * DAY);
    await days(D, D + 30);                                    // the second one closed the period; the first has not heard so
    relays[0].mod = await start(relays[0].key, relays[0].file + '.new');
    for (let i = 1; i < 6; i++) await tick(after(D + 29) + i * 60_000);
    for (const r of relays) expect([pay(r, h1), pay(r, owner)]).toEqual([{ paid: 2700n, paidThrough: P }, { paid: 30n * 850n, paidThrough: P }]);
  });

  it('lines whose bytes no number adds up exactly hold up nobody\'s pay', async () => {
    const big = 2 ** 49, huge = { ...archive, reservedOf: () => big }, sizes = [big, big - 1, big - 3, 7];
    await tick(D * DAY); lines(D * DAY);
    const devices = sizes.map(() => generateKeyPair());
    for (const r of relays) {
      r.storers = () => [{ owner: owner.pub, person: owner.pub, fee: FEE, reserved: GB }, { owner: other.pub, person: other.pub, fee: 1n, reserved: big }];
      expect(r.mod.acceptLines(N, give(devices.map((d, i) => [d, sizes[i]!]), D * DAY, other), huge, D * DAY)).toBe('stored');
      expect(r.mod.acceptLines(N, give([[devices[0]!, big + 1]], D * DAY + 1, other), huge, D * DAY + 1)).toBe('malformed');
    }
    await days(D, D + 30, day => { morning(day); morning(day, relays, devices); });
    for (let i = 0; i < 3; i++) await tick(after(D + 30) + i * 60_000);
    for (const r of relays) expect(pay(r, h1)).toEqual({ paid: 2700n, paidThrough: P });
  });

  it('a restart in between changes nothing', async () => {
    await tick(D * DAY); lines(D * DAY);
    await days(D, D + 7);
    for (const r of relays) r.mod = await start(r.key, r.file);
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
    const write = vi.spyOn(fs, 'rename').mockRejectedValue(new Error('disk full'));
    await expect(tick(after(D) + 60_000, [a])).rejects.toThrow('disk full');
    expect(await get(a, `/day-pay?network=${N}&from=${D}&closed=${P}`)).toMatchObject({ statements: [] });
    write.mockRestore();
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
  const at = D * DAY, put = (post: unknown, now = at, a: Partial<typeof archive> = {}) => relays[0].mod.acceptLines(N, post, { ...archive, ...a }, now);
  it('say no more than ten copies of what is reserved, or real holders would be left with nothing', () => {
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
    const said = Array.from({ length: 100 }, (_, i) => put(give([[h1, i % 2]], at + 2 + i), at + 2 + i));
    expect([said.filter(s => s === 'stored').length, said.at(-1)]).toEqual([78, 'not-now']);
    expect(put(give([[h2, 5]], at + 200), at + 200)).toBe('stored');                                    // the others' lines go on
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

describe('who got files lately', () => {
  const MB = 1024 ** 2, at = D * DAY, rich = { ...archive, reservedOf: () => 100 * MB };
  const put = (to: Array<[Key, number]>, now: number, of = owner, a = rich) => relays[0].mod.acceptLines(N, give(to, now, of), a, now);
  const got = (now = at, a = rich, r = relays[0].mod) => Object.fromEntries(r.intakesOf(N, [h1.pub, h2.pub, other.pub], a, now).map(([p, b]) => [p, Math.round(b / MB)]));

  it('is counted from the line an owner put up, by what it grew, halved every week', () => {
    put([[h1, 40 * MB]], at); put([[h1, 40 * MB]], at + 1); put([[h1, 10 * MB]], at + 2); put([[h1, 30 * MB]], at + 3);
    expect(got()).toEqual({ [h1.pub]: 60 });
    expect(got(at + 7 * DAY)).toEqual({ [h1.pub]: 30 });
    expect(relays[0].mod.intakesOf('mainnet', [h1.pub], rich, at)).toEqual([]);
  });

  it('belongs to the person, whichever device got it; nobody sends themselves to the back, and a stranger\'s key is not counted', () => {
    const one = { ...rich, personOf: (p: Hex) => (p === h2.pub ? h1.pub : p === other.pub ? undefined : p) };
    put([[h2, 40 * MB], [other, 50 * MB]], at, owner, one);
    expect(got(at, one)).toEqual({ [h1.pub]: 40, [h2.pub]: 40 });
    put([[h1, 90 * MB]], at, h2, one);
    expect(got(at, one)).toEqual({ [h1.pub]: 40, [h2.pub]: 40 });
  });

  it('an owner that puts lines up and takes them down again sends others back by no more than it pays to have kept', () => {
    for (let i = 0; i < 40; i++) { put([[h1, 500 * MB]], at + 4 * i); put([[h1, 0]], at + 4 * i + 1); put([[h2, 500 * MB]], at + 4 * i + 2); put([[h2, 0]], at + 4 * i + 3); }
    const g = got();
    expect(g[h1.pub]! + g[h2.pub]!).toBe(1000);
    put([[h1, 1]], at, other, { ...rich, reservedOf: () => 0 });
    expect(got()).toEqual(g);
  });

  it('outlives a restart, and is forgotten once it is nothing', async () => {
    put([[h1, 40 * MB]], at);
    await relays[0].mod.saveDayPay();
    relays[0].mod = await start(relays[0].key, relays[0].file);
    expect(got()).toEqual({ [h1.pub]: 40 });
    await tick(at + 50 * DAY, [relays[0]]);
    await relays[0].mod.saveDayPay();
    const disk = JSON.parse(await fs.readFile(relays[0].file, 'utf8')) as Array<[string, { got: unknown[]; gave: unknown[] }]>;
    expect([disk[0]![1].got, disk[0]![1].gave]).toEqual([[], []]);
  });
});

describe('what a relay tells anybody about who got files', () => {
  it('is signed, to the question it was asked, by a referee that has counted something', () => {
    const at = D * DAY, r = relays[0], refs = relays.map(x => x.key.pub), asked = [h2.pub, h1.pub];
    expect(r.mod.gotAnswer(N, asked, archive, refs, r.key, at)).toBeUndefined();
    r.mod.acceptLines(N, give([[h1, 40 * 1024 ** 2]], at), { ...archive, reservedOf: () => 1024 ** 3 }, at);
    const a = r.mod.gotAnswer(N, asked, archive, refs, r.key, at)!;
    expect(a).toMatchObject({ by: r.key.pub, ts: at, of: [[h1.pub, 40 * 1024 ** 2]] });
    expect([verify(a.sig, gotPayload(N, asked, at, a.of), a.by), verify(a.sig, gotPayload(N, [h1.pub], at, a.of), a.by)]).toEqual([true, false]);
    expect(r.mod.gotAnswer(N, asked, archive, refs, other, at)).toBeUndefined();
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
    const req = Object.assign(Readable.from([JSON.stringify(give([[h1, 70]], now))]), { headers: {}, socket: { remoteAddress: '198.51.100.8' } });
    let status = 0;
    await r.handleLines(req as never, { writeHead: (s: number) => { status = s; }, end: () => {} } as never, () => archive);
    expect(status).toBe(200);
    expect(ask(h1.pub, now, h1)).toMatchObject({ status: 200, held: [{ owner: owner.pub, bytes: 70 }], pay: { closed: [] } });
    expect(ask(owner.pub, now, owner)).toMatchObject({ status: 200, given: [{ holder: h1.pub, bytes: 70 }] });
    expect([ask(h1.pub, now, h2).status, ask(h1.pub, now - 3_600_000, h1).status]).toEqual([403, 403]);
  });
});
