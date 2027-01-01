import './test-data-dir.js';
import './test-peer.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, sign } from '../src/engine/core/keys.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { checkMePayload, dayInput, dayValue, signAttendance, SLOTS_NEEDED, type Attendance, type Attendant } from '../src/engine/content/checker-draw.js';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { Readable } from 'stream';
import { decodeBlock, encodeBlock } from '../src/engine/core/block.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { createSubOpenBlock, MAX_SUBS_PER_PARENT } from '../src/engine/core/sub-accounts.js';
import { base64ToBytes, bytesToBase64 } from '../src/engine/core/block-codec.js';
import { presencePayload } from '../src/engine/content/presence.js';
import { askPeers } from './backfill.js';
import { archiveEngineBlock, clearEngineBlocks } from './engine-blocks.js';
import { handlePresencePost, onHeard } from './presence.js';
import { TestChain } from './test-chains.js';
import { attendanceTick, clearAttendance, humansOn, personsOf, handleDay, handleDayFirst, loadAttendance, noteHeard, numberOf, saveAttendance, type Taking } from './attendance.js';

const N = 'testnet', D = 20_000, DAY = STORAGE_EPOCH_MS, SLOT = DAY / 48;
const me = generateKeyPair(), peer = generateKeyPair(), referees = [me.pub, peer.pub];
const offer = (k: { priv: string; pub: string }, day = D) => sign(checkMePayload(N, day, k.pub), k.priv);
beforeEach(() => { clearAttendance(); clearEngineBlocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

/** Heard in the first `slots` parts of the day before D. */
function heard(k: { priv: string; pub: string }, slots: number, sig: unknown = offer(k)) {
  for (let s = 0; s < slots; s++) for (const at of [(D - 1) * DAY + s * SLOT, (D - 1) * DAY + s * SLOT + 5]) noteHeard(N, k.pub, at, sig, at);
}
/** What this relay shows of day D. */
async function shown(day = D): Promise<{ status: number; list?: Attendance; value?: string }> {
  let status = 0, body = '{}';
  handleDay({ url: `/day?network=${N}&day=${day}`, headers: {}, socket: { remoteAddress: '127.0.0.1' } } as never,
    { writeHead: (s: number) => { status = s; }, end: (b: string) => { body = b; } } as never);
  return { status, ...JSON.parse(body) as object };
}
/** The other referee, honest: it gives its value once it has seen this relay's list. */
function other(here: Attendant[] = [], twist: (a: { list: Attendance; value?: string }) => unknown = a => a) {
  const list = signAttendance(N, D, peer, here);
  return async () => {
    const mine = (await shown()).list, input = mine && dayInput(new Map([[me.pub, mine], [peer.pub, list]]), N, D, referees);
    return [twist({ list, ...(input ? { value: dayValue(peer.priv, input) } : {}) })];
  };
}
const take = (ask: Taking['ask'], o: Partial<Taking> = {}): Taking => ({ me, referees, persons: p => [p], ask, now: D * DAY + 1, ...o });

describe('a relay\'s day', () => {
  it('lists who was there 16 hours and offered to check, then gives its value, then has the number', async () => {
    const [long, short, silent, wrong, sub] = Array.from({ length: 5 }, generateKeyPair) as Array<ReturnType<typeof generateKeyPair>>;
    heard(long!, SLOTS_NEEDED); heard(short!, SLOTS_NEEDED - 1); heard(silent!, 48, null); heard(wrong!, 48, offer(wrong!, D + 1)); heard(sub!, 40);
    await attendanceTick(N, take(other(), { persons: p => [p === sub!.pub ? long!.pub : p] }));
    const s = await shown();
    expect(s.list!.here.map(h => [h.pub, h.person]).sort()).toEqual([[long!.pub, long!.pub], [sub!.pub, long!.pub]].sort());
    expect(s.value).toBeDefined();
    expect(numberOf(N, D)).toMatch(/^[0-9a-f]{64}$/);
    expect((await shown(D + 1)).status).toBe(404);
  });

  it('gives no value while a list is missing, and asks again', async () => {
    await attendanceTick(N, take(async () => []));
    expect(await shown()).toMatchObject({ status: 200, list: { day: D } });
    expect((await shown()).value).toBeUndefined();
    await attendanceTick(N, take(other()));
    expect(numberOf(N, D)).toBeDefined();
  });

  it('takes no list with a device that did not offer, from a stranger, or malformed', async () => {
    const k = generateKeyPair();
    const bad: Array<Taking['ask']> = [other([{ pub: k.pub, person: k.pub, sig: 'ab'.repeat(64) }]), other([], () => null), other([], () => ({ list: 5 })), async () => [{ list: signAttendance(N, D, k, []) }],
      other([], a => ({ ...a, list: { ...a.list, day: D + 1 } }))];
    for (const ask of bad) await attendanceTick(N, take(ask));
    expect((await shown()).value).toBeUndefined();
    expect(numberOf(N, D)).toBeUndefined();
  });

  it('a referee that shows a second list gets no second value: that day has no number', async () => {
    await attendanceTick(N, take(other([], a => ({ list: a.list }))));      // a list, and no value yet
    const first = (await shown()).value;
    await saveAttendance();
    clearAttendance();                                                    // restarted: the other's list is asked for again
    await loadAttendance();
    const k = generateKeyPair();
    await attendanceTick(N, take(other([{ pub: k.pub, person: k.pub, sig: offer(k) }])));
    expect((await shown()).value).toBe(first);
    expect(numberOf(N, D)).toBeUndefined();
  });

  it('a false value is asked for again', async () => {
    await attendanceTick(N, take(other([], a => ({ ...a, value: 'ab' }))));
    expect(numberOf(N, D)).toBeUndefined();
    await attendanceTick(N, take(other()));
    expect(numberOf(N, D)).toBeDefined();
  });

  it('counts and what it signed outlive a restart; old days go', async () => {
    const k = generateKeyPair();
    heard(k, SLOTS_NEEDED);
    await saveAttendance();
    clearAttendance();
    await loadAttendance();
    await attendanceTick(N, take(other()));
    expect((await shown()).list!.here).toHaveLength(1);
    await attendanceTick(N, take(async () => [], { now: (D + 3) * DAY }));
    expect((await shown()).status).toBe(404);
    expect(numberOf(N, D)).toBeUndefined();
  });

  it('beacons kept from before and posted later count for nothing', async () => {
    const k = generateKeyPair();
    for (let s = 0; s < 48; s++) { const now = (D - 1) * DAY + s * SLOT; noteHeard(N, k.pub, (D - 1) * DAY + (s < 24 ? 0 : 24 * SLOT) + s, offer(k), now); }
    await attendanceTick(N, take(other()));
    expect((await shown()).list!.here).toEqual([]);
  });

  it('takes no list with people a referee made up, or a device under a person it does not belong to', async () => {
    const [made, real, stranger] = [generateKeyPair(), generateKeyPair(), generateKeyPair()], known = new Map([[real.pub, [real.pub]]]), missing = vi.fn();
    const persons = (p: string) => known.get(p) ?? [];
    await attendanceTick(N, take(other([{ pub: made.pub, person: made.pub, sig: offer(made) }]), { persons, missing }));
    expect(missing).toHaveBeenCalledWith(made.pub);
    await attendanceTick(N, take(other([{ pub: real.pub, person: stranger.pub, sig: offer(real) }]), { persons, missing }));
    expect(numberOf(N, D)).toBeUndefined();
    expect((await shown()).value).toBeUndefined();
    // Its first block was only late: the same list stands once it is here.
    known.set(made.pub, [made.pub]);
    await attendanceTick(N, take(other([{ pub: made.pub, person: made.pub, sig: offer(made) }]), { persons, missing }));
    expect(numberOf(N, D)).toBeDefined();
  });

  it('a referee that signed one false list has none that day, and costs no more checking', async () => {
    const k = generateKeyPair(), bad: Attendant = { pub: k.pub, person: k.pub, sig: 'ab'.repeat(64) };
    await attendanceTick(N, take(other([bad])));
    const persons = vi.fn((p: string) => [p]);
    await attendanceTick(N, take(other([bad]), { persons }));
    await attendanceTick(N, take(other([{ ...bad, sig: offer(k) }]), { persons }));
    expect(persons).not.toHaveBeenCalled();
    expect(numberOf(N, D)).toBeUndefined();
  });

  it('a value that comes after this relay\'s midnight still finishes the day', async () => {
    await attendanceTick(N, take(other([], a => ({ list: a.list }))));
    expect(numberOf(N, D)).toBeUndefined();
    await attendanceTick(N, take(other(), { now: (D + 1) * DAY + 1 }));
    expect(numberOf(N, D)).toBeDefined();
    expect((await shown(D + 1)).status).toBe(200);
  });

  it('this relay lists no revoked device and no key with two first blocks; another\'s list with one stands, it may not have known', async () => {
    const [a, b, c] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    for (const k of [a, b, c]) heard(k, 48);
    await attendanceTick(N, take(other(), { revoked: p => p === a.pub, persons: p => (p === b.pub ? [p, a.pub] : [p]) }));
    expect((await shown()).list!.here.map(h => h.pub)).toEqual([c.pub]);
    clearAttendance();
    await attendanceTick(N, take(other([{ pub: a.pub, person: a.pub, sig: offer(a) }]), { revoked: () => true }));
    expect(numberOf(N, D)).toBeDefined();
  });

  it('one that is no referee takes no part, and a lone one is enough for itself', async () => {
    await attendanceTick(N, take(other(), { referees: [peer.pub] }));
    expect((await shown()).status).toBe(404);
    await attendanceTick(N, take(async () => [], { referees: [me.pub] }));
    expect(numberOf(N, D)).toBeDefined();
  });
});

describe('a device the other relay lists and this archive never took', () => {
  /** What the other relay's archive answers, holding these blocks. */
  const firstsOf = (blocks: Array<Parameters<typeof encodeBlock>[0]>) => async (path: string) => (path.startsWith('/day-first') ? [{ blocks: [5, 'junk', ...blocks.map(b => bytesToBase64(encodeBlock(b)))] }] : null);
  const subOf = (parent: { pub: string; priv: string }, label: string) => { const child = generateKeyPair(); return { child, block: createSubOpenBlock({ network: N, child, parent, label, timestamp: 2_000 }, new AccountAccumulator()) }; };
  const day = (here: Attendant[], firsts: (path: string) => Promise<unknown[] | null>): Promise<void> => {
    const list = other(here);
    return attendanceTick(N, take(async p => await firsts(p) ?? list(), { persons: p => personsOf(N, p) }));
  };

  it('is believed by its own first block: one person cannot show each relay another sixteenth device and stop the day', async () => {
    const main = new TestChain(), x = subOf(main.kp, 'x');
    for (const b of [main.blocks[0]!, ...Array.from({ length: MAX_SUBS_PER_PARENT }, (_, i) => subOf(main.kp, `d${i}`).block), x.block]) archiveEngineBlock(encodeBlock(b), N);
    expect(personsOf(N, x.child.pub)).toEqual([]);                     // refused here for good
    const here = [{ pub: x.child.pub, person: main.pub, sig: offer(x.child) }];
    await day(here, async () => null);
    expect(numberOf(N, D)).toBeUndefined();
    await day(here, firstsOf([x.block]));
    expect(numberOf(N, D)).toBeDefined();
  });

  it('and one of a person not known here either, by both blocks; but not for another person, nor with a main nobody attested', async () => {
    const main = new TestChain(), stranger = new TestChain(), x = subOf(main.kp, 'x'), made = generateKeyPair(), y = subOf(made, 'y');
    const of = (k: typeof made, person: string) => [{ pub: k.pub, person, sig: offer(k) }];
    for (const [here, blocks] of [[of(x.child, main.pub), [x.block]], [of(y.child, made.pub), [y.block]], [of(x.child, stranger.pub), [main.blocks[0]!, x.block]]] as const) {
      await day([...here], firstsOf([...blocks]));
      expect(numberOf(N, D)).toBeUndefined();
    }
    await day(of(x.child, main.pub), firstsOf([main.blocks[0]!, x.block]));
    expect(numberOf(N, D)).toBeDefined();
  });

  it('is told to the other relays only, with its main', () => {
    const main = new TestChain(), x = subOf(main.kp, 'x');
    for (const b of [main.blocks[0]!, x.block]) archiveEngineBlock(encodeBlock(b), N);
    const ask = (ip: string) => { let s = 0, body = ''; handleDayFirst({ url: `/day-first?network=${N}&pub=${x.child.pub}&pub=${peer.pub}`, headers: {}, socket: { remoteAddress: ip } } as never, { writeHead: (n: number) => { s = n; }, end: (b: string) => { body = b; } } as never); return [s, JSON.parse(body)] as [number, { blocks?: string[] }]; };
    expect(ask('198.51.100.7')).toEqual([403, {}]);
    expect(ask('127.0.0.1')[1].blocks!.map(b => decodeBlock(base64ToBytes(b)).accountId)).toEqual([main.pub, x.child.pub]);
  });
});

describe('what it is wired to', () => {
  it('counts the people who came before the day, so that two relays check by one rule while openings still come in', () => {
    const at = 18_000 * DAY, days = at / DAY;
    for (const ts of [at - 5, at - 4, at + 5]) archiveEngineBlock(encodeBlock(new TestChain(ts).blocks[0]!), N);
    expect([days - 1, days, days + 1].map(d => humansOn(N, d))).toEqual([0, 2, 3]);
    clearEngineBlocks();
    expect(humansOn(N, days + 1)).toBe(0);
  });
  it('and one who signed two openings, one before midnight and one after, counts from the earlier, whichever came first', () => {
    const at = 18_000 * DAY, days = at / DAY, early = new TestChain(at - 5), late = new TestChain(at + 5, early.kp), read = () => [days, days + 1].map(d => humansOn(N, d));
    for (const order of [[early, late], [late, early]]) {
      clearEngineBlocks();
      for (const c of order) archiveEngineBlock(encodeBlock(c.blocks[0]!), N);
      expect(read()).toEqual([1, 1]);
    }
  });

  it('a device\'s person is its main, by the archive; an unknown one has none', () => {
    const main = new TestChain(), child = generateKeyPair();
    archiveEngineBlock(encodeBlock(main.blocks[0]!), N);
    archiveEngineBlock(encodeBlock(createSubOpenBlock({ network: N, child, parent: main.kp, label: 'home', timestamp: 2_000 }, new AccountAccumulator())), N);
    expect([personsOf(N, main.pub), personsOf(N, child.pub), personsOf(N, peer.pub)]).toEqual([[main.pub], [main.pub], []]);
  });

  it('a posted beacon is told with its time and its offer; a refused one is not', async () => {
    const told: unknown[][] = [], main = new TestChain(), ts = Date.now();
    onHeard((...a) => { told.push(a); });
    archiveEngineBlock(encodeBlock(main.blocks[0]!), N);
    const post = async (body: unknown) => handlePresencePost(Object.assign(Readable.from([JSON.stringify(body)]), { headers: { 'x-network': N }, socket: { remoteAddress: '127.0.0.1' }, method: 'POST' }) as never,
      { writeHead: () => {}, end: () => {} } as never);
    const beacon = { pub: main.pub, ts }, env = { beacon, signature: sign(presencePayload(beacon), main.kp.priv) };
    for (const b of [null, 5, { ...env, signature: 'x' }, { ...env, checkMe: 'offer', kind: 'phone' }, env]) await post(b);
    expect(told).toEqual([[N, main.pub, ts, 'offer', 'phone']]);
    onHeard(() => {});
  });

  it('asks its peers, and takes nothing endless, broken or refused', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/ok') res.end('{"a":1}');
      else if (req.url === '/no') { res.writeHead(404); res.end('{}'); }
      else if (req.url === '/bad') res.end('{');
      else { const t = setInterval(() => res.write('x'.repeat(1000)), 1); res.on('close', () => clearInterval(t)); }
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const base = [`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'http://127.0.0.1:1'];
    expect(await askPeers('/ok', 100, base)).toEqual([{ a: 1 }]);
    for (const p of ['/no', '/bad', '/endless']) expect(await askPeers(p, 5_000, base)).toEqual([]);
    server.closeAllConnections(); server.close();
  });

  it('nobody but the relays is told who was there', () => {
    const ask = (ip: string, via?: string) => { let s = 0; handleDay({ url: `/day?network=${N}&day=1`, headers: via ? { 'x-forwarded-for': via } : {}, socket: { remoteAddress: ip } } as never, { writeHead: (n: number) => { s = n; }, end: () => {} } as never); return s; };
    expect(ask('198.51.100.7')).toBe(403);
    expect(ask('127.0.0.1', '198.51.100.7')).toBe(403);        // through this box's own TLS proxy
    expect(ask('127.0.0.1')).toBe(404);
    expect(ask('203.0.113.77')).toBe(404);
  });
});
