import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Thousands of questions are signed here: a hash of the key and the text stands for the signature, real ones are in stand-in.test.ts.
vi.mock('../storage-signing', async () => {
  const { sha512 } = await import('@noble/hashes/sha2');
  const { bytesToHex, utf8ToBytes } = await import('@noble/hashes/utils');
  const { engineAccountId: idOf } = await import('../../ledger/key-bridge');
  const ids = new Map<string, string>(), sig = (payload: string, pub: string) => bytesToHex(sha512(utf8ToBytes(`${pub}|${payload}`)));
  const id = (priv: string) => ids.get(priv) ?? ids.set(priv, idOf(priv)).get(priv)!;
  return {
    signStorageMsg: (payload: string, keys: { priv: string }) => sig(payload, id(keys.priv)),
    verifyStorageMsg: (s: string, payload: string, pub: string) => s === sig(payload, pub),
  };
});

import { generateKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { holderListPayload, partsHash, type HolderList } from '../../engine/content/holder-list';
import { signStorageMsg } from '../storage-signing';
import { PeerBusy } from '../smoke-store';
import { GONE, localShelfWord, shelfAnswerer, shelfPayload, type ShelfQuestion } from '../smoke/shelf';
import { claimOf, withList, type ClaimSet } from './claims';
import { mayAskShelf } from './shelf-gate';
import { callPayload, callAgainMs, MISSING_NAMED, stillCounted, Watch, type RelayWord } from './watch';
import { slicesOf } from '../../engine/content/slices';
import { numbersIn } from '../../engine/content/holder-list';
import { computeCID } from '../smoke/cid';
import { encodeSliceList, type SliceList } from '../smoke/slice-list';
import { partOfRow, type ListedPart } from './slice-checks';
import { listIsSigned, lookAgainMs, secondLookMs, StandIn } from './stand-in';

/**
 * A file's holders and stand-ins, with the owner gone. Real: the list, the shelf question and its gate, the round and the
 * stand-in's own look. Faked: the disks, the wire, the relays and the signature scheme.
 */

const DAY = 86_400_000, HOUR = DAY / 24, T0 = 1_800_000_000_000, NET = 'testnet';
const PARTS = ['p1', 'p2', 'p3'];
const made = new Map<string, Uint8Array>();
const bytesOf = (cid: string) => made.get(cid) ?? new TextEncoder().encode(`the bytes of ${cid}`);
let pool: Array<{ keys: KeyPair; pub: string }>;
beforeAll(async () => {
  pool = await Promise.all(Array.from({ length: 71 }, async () => { const keys = await generateKeyPair(); return { keys, pub: engineAccountId(keys.priv) }; }));
});
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: T0 }); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

interface Device { pub: string; keys: KeyPair; on: boolean; blocks: Map<string, Uint8Array>; claims: Map<string, ClaimSet>; watch: Watch; standIn: StandIn; roomy: boolean; asked: number; taking?: boolean }

/** `holders` devices hold the file; `standIns` more are named in the owner's list, in the order of `pool`. */
function world(holders = 10, standIns = 20, over: Partial<HolderList> = {}, sliced?: Sliced) {
  const shared = sliced ? [sliced.list] : PARTS;
  const owner = pool[70]!, relays: { word: RelayWord | undefined; persons: boolean } = { word: {}, persons: true };
  const list = (at = T0, o: Partial<HolderList> = {}): HolderList => {
    const l = {
      cid: 'root', owner: owner.pub, timestamp: at, holders: pool.slice(0, holders).map(p => p.pub).sort(),
      standIns: pool.slice(holders, holders + standIns).map(p => p.pub), parts: partsHash(shared), private: true as const, ...over, ...o,
    };
    if (sliced) Object.assign(l, { slices: { lists: [sliced.list], numbers: [...l.holders, ...l.standIns].map(p => pool.findIndex(o => o.pub === p)) } });
    return { ...l, signature: signStorageMsg(holderListPayload(l, NET), owner.keys) };
  };
  const devices = new Map<string, Device>(), calls: string[] = [], pending: Array<Promise<unknown>> = [];
  const memories = new Map<string, Map<string, string>>();

  const start = ({ keys, pub }: { keys: KeyPair; pub: string }, was?: Device): Device => {
    const blocks = was?.blocks ?? new Map<string, Uint8Array>(), claims = was?.claims ?? new Map<string, ClaimSet>();
    const disk = { size: async (c: string) => blocks.get(c)?.length, read: async (c: string, a = 0, b?: number) => blocks.get(c)?.slice(a, b) ?? null };
    const kv = memories.get(pub) ?? new Map<string, string>();
    memories.set(pub, kv);
    const answer = shelfAnswerer(disk);
    const store = {
      isStarted: () => true, listCached: async () => [...claims.keys()], getClaims: async (c: string) => claims.get(c) ?? null, isCached: async (c: string) => blocks.has(c) && claims.has(c),
      readClaims: async (c: string) => claims.get(c) ?? null, partsOf: async (r: string) => (r === 'root' ? [...claims.keys()].filter(c => c !== 'root' && c !== 'second') : []),
      localShelfWord: (nonce: string, c: string) => localShelfWord(disk, nonce, c), getBlock: async (c: string) => blocks.get(c) ?? null,
      verifyBlockIntegrity: async (c: string, b: Uint8Array) => String(b) === String(bytesOf(c)), getSmokeHostname: async () => pub,
      askShelf: async (addr: string, q: ShelfQuestion) => {
        const at = devices.get(addr);
        if (!at?.on || !me.on) throw new Error('timeout');
        at.asked++;
        const words = await at_shelf(at, q);
        if (!words) throw new PeerBusy('503');
        return words;
      },
      fetchBlockFromProvider: async (addr: string, c: string) => {
        const b = devices.get(addr);
        if (!b?.on || !b.blocks.has(c)) throw new Error('404');
        return b.blocks.get(c)!;
      },
      recordList: async (l: HolderList) => { const s = withList(claims.get(l.cid), l); if (s) claims.set(l.cid, s); return !!s; },
    };
    const common = {
      store: store as never, addrOf: (p: string) => (devices.get(p)?.on ? p : undefined), findAddresses: async () => {},
      sign: (q: Omit<ShelfQuestion, 'sig'>) => ({ ...q, sig: signStorageMsg(shelfPayload(q), keys) }), relayWord: async () => relays.word,
      drawSlices: async (): Promise<ListedPart[]> => { const i = sliced!.draw ?? Math.floor(Math.random() * sliced!.rows.length); return [partOfRow(sliced!.list, i, sliced!.rows[i]!)]; },
    };
    const me: Device = {
      pub, keys, on: was?.on ?? true, blocks, claims, roomy: true, asked: 0,
      watch: new Watch({
        ...common, me: () => pub, memory: { get: k => kv.get(k) ?? null, set: (k, v) => { kv.set(k, v); } },
        withdrawn: async () => { claims.clear(); blocks.clear(); }, keepList: l => store.recordList(l),
        showList: (to, l) => {
          const at = devices.get(to)!, here = claimOf(at.claims.get(l.cid), l.owner)?.list;
          if (here && here.timestamp > l.timestamp) void store.recordList(here);
          else { const s = withList(at.claims.get(l.cid), l); if (s) at.claims.set(l.cid, s); }
        },
        call: (to, c) => {
          const call = { ...c, from: pub, addr: pub, to, ts: Date.now() };
          calls.push(to);
          pending.push(devices.get(to)!.standIn.called(JSON.parse(JSON.stringify({ ...call, sig: signStorageMsg(callPayload(NET, call), keys) }))));
        },
      }),
      standIn: new StandIn({
        ...common, network: () => NET, me: async () => ({ pub, addr: pub }), hasRoom: async () => me.roomy, isPerson: async () => relays.persons, graceMs: 0,
        takeIn: async (l, parts, sources, slices) => {
          for (const c of [l.cid, ...parts, ...slices?.keys() ?? []]) {
            const of = slices?.get(c), there = (s: string, b: string) => devices.get(s)?.on && String(devices.get(s)!.blocks.get(b)) === String(bytesOf(b));
            if (of ? [...of.from!.at].filter(([n, [s]]) => there(s!, sliced!.rows[of.part]!.slices[n]!.cid)).length < 10 : !sources.some(s => there(s, c))) return false;
            blocks.set(c, bytesOf(c));
            claims.set(c, { claims: [{ uploaderPub: l.owner, publishedAt: l.timestamp, attested: true }] });
          }
          return true;
        },
        taken: c => me.watch.noteFile(c),
      }),
    };
    const at_shelf = async (at: Device, q: ShelfQuestion) => answers.get(at.pub)!(q);
    answers.set(pub, async (q) => {
      const pass = await mayAskShelf(q, {
        address: pub, claims: async c => claims.get(c) ?? null, partsOf: store.partsOf, ownerAsked: o => me.watch.ownerAsked(o), takingIn: () => !!me.taking,
        outdated: (asker, l) => {
          const a = devices.get(asker)!;
          if (a.standIn.wants(l) && listIsSigned(l, NET)) a.standIn.heard(l);
          const s = withList(a.claims.get(l.cid), l);
          if (s) a.claims.set(l.cid, s);
        },
      });
      const out = pass && await answer(q, pass.human, pass.mine);
      return out && Array.from({ length: q.blocks.length }, (_, i) => Array.from(out.subarray(i * 8, i * 8 + 8), x => x.toString(16).padStart(2, '0')).join(''));
    });
    devices.set(pub, me);
    return me;
  };
  const answers = new Map<string, (q: ShelfQuestion) => Promise<string[] | undefined>>();
  const blocksOf = (d: Device, l = list()) => ['root', ...shared, ...sliced?.rows.map(r => r.slices[numbersIn(l)!.get(d.pub)!]!.cid) ?? []];
  const give = (d: Device, l: HolderList) => {
    for (const c of blocksOf(d, l)) {
      d.blocks.set(c, bytesOf(c));
      d.claims.set(c, { claims: [{ uploaderPub: owner.pub, publishedAt: T0, attested: true, ...(c === 'root' ? { list: l } : {}) }] });
    }
  };
  const all = pool.slice(0, holders + standIns).map(p => start(p));
  for (const d of all.slice(0, holders)) give(d, list());

  const has = (d: Device) => blocksOf(d).every(c => String(d.blocks.get(c)) === String(bytesOf(c)));
  const copies = () => all.filter(d => d.on && has(d)).length;
  /** One hour, in which every device that is on looks once. */
  const hour = async () => {
    vi.setSystemTime(Date.now() + HOUR);
    for (const p of pool.slice(0, holders + standIns)) { const d = devices.get(p.pub)!; if (d.on) await d.watch.round(); await Promise.all(pending.splice(0)); }
  };
  const hours = async (n: number) => { for (let i = 0; i < n; i++) await hour(); };
  const restart = (i: number) => { const d = start(pool[i]!, all[i]); all[i] = d; return d; };
  return { blocksOf, owner, list, all, devices, relays, calls, copies, hour, hours, give, restart };
}

/** A file of two parts in slices. `draw`: the part everybody asks about, or one at random. */
interface Sliced { list: string; rows: SliceList; draw?: number }
async function inSlices(): Promise<Sliced> {
  const rows = await Promise.all([50_001, 9_000].map(async (size, p) => ({
    size, slices: await Promise.all(slicesOf(Uint8Array.from({ length: size }, (_, i) => (i * (p + 3) + (i >> 8)) & 255), Array.from({ length: 70 }, (_, i) => i)).map(async s => {
      const cid = await computeCID(s);
      made.set(cid, s);
      return { cid, pieces: '0'.repeat(64) };
    })),
  })));
  const bytes = encodeSliceList(rows), list = await computeCID(bytes);
  made.set(list, bytes);
  return { list, rows };
}

describe('the owner of a file in slices is gone', () => {
  const sliced = async (holders = 50, standIns = 12) => world(holders, standIns, {}, await inSlices());

  it('nobody is called for the first nine lost; at the tenth a stand-in makes its own slice, and one for each that goes after that', async () => {
    const w = await sliced();
    for (const d of w.all.slice(1, 6)) { d.blocks.clear(); d.claims.clear(); }
    for (const d of w.all.slice(6, 10)) d.blocks.delete(w.blocksOf(d)[3]!);      // the second part's alone
    await w.hours(48);
    expect(w.calls).toEqual([]);
    for (const n of [10, 11, 12]) {
      w.all[n]!.blocks.clear();
      await w.hours(14);
      expect(w.copies(), String(n)).toBe(41);
    }
    expect(w.all.slice(50).filter(d => d.blocks.size > 0)).toEqual(w.all.slice(50, 53));
    await w.hours(48);
    expect(w.copies()).toBe(41);
  }, 300_000);

  it('a holder with somebody else\'s slice, or a spoiled one, does not count, and nobody is counted out by one whose own is spoiled', async () => {
    const w = await sliced();
    for (const d of w.all.slice(1, 11)) { const own = w.blocksOf(d).slice(2), of = w.blocksOf(w.all[40]!).slice(2); own.forEach((c, i) => d.blocks.set(c, i ? bytesOf(of[i]!) : bytesOf(c).map(x => x ^ 1))); }
    await w.hours(25 + 14);
    expect(w.copies()).toBe(41);

    const x = await sliced(), bad = x.all[0]!;
    for (const c of x.blocksOf(bad).slice(2)) bad.blocks.set(c, bytesOf(c).map(b => b ^ 1));
    x.devices.forEach(d => { if (d !== bad) d.watch.round = async () => 0; });
    for (const d of x.all.slice(1, 9)) d.blocks.clear();
    await x.hours(48);
    expect(x.calls).toEqual([]);
  }, 300_000);

  it('a fifth of the holders a night off moves nothing; gone for days, they are made up for', async () => {
    const w = await sliced();
    await w.hours(25);
    for (const d of w.all.slice(0, 12)) d.on = false;
    await w.hours(12);
    expect(w.calls).toEqual([]);
    await w.hours(4 * 24);
    expect(w.copies()).toBe(41);
  }, 300_000);

  it('a stand-in believes no caller: with forty-one it takes nothing, and not without a part that is in the list', async () => {
    const call = async (w: Awaited<ReturnType<typeof sliced>>, o: { part?: number; missing?: string[] } = { part: 1 }) => {
      const c = { list: w.list(), parts: [w.blocksOf(w.all[0]!)[1]!], missing: [], from: w.all[0]!.pub, addr: w.all[0]!.pub, to: w.all[50]!.pub, ts: Date.now(), ...o };
      await w.all[50]!.standIn.called({ ...c, sig: signStorageMsg(callPayload(NET, c), w.all[0]!.keys) });
      return w.blocksOf(w.all[50]!).every(c => w.all[50]!.blocks.has(c));
    };
    const w = await sliced();
    for (const d of w.all.slice(1, 10)) d.blocks.clear();
    expect(await call(w)).toBe(false);
    vi.setSystemTime(Date.now() + 2 * lookAgainMs());
    w.all[10]!.blocks.delete(w.blocksOf(w.all[10]!)[3]!);
    expect(await call(w, { part: 0 })).toBe(false);                            // it lost the other part
    vi.setSystemTime(Date.now() + 2 * lookAgainMs());
    for (const o of [{}, { part: 2 }, { part: -1 }, { part: 1.5 }, { part: 1e9 }]) { expect(await call(w, o), JSON.stringify(o)).toBe(false); vi.setSystemTime(Date.now() + 2 * lookAgainMs()); }
    expect(await call(w)).toBe(true);
    expect(w.copies()).toBe(41);

    const few = await sliced();                                                // nine slices make nothing
    for (const d of few.all.slice(9)) d.blocks.clear();
    expect(await call(few)).toBe(false);
    few.give(few.all[9]!, few.list());                                         // and what it has of it by then does not keep it from going on
    vi.setSystemTime(Date.now() + 2 * lookAgainMs());
    expect(await call(few)).toBe(true);
  }, 120_000);
});

describe('the owner is gone', () => {
  it('nobody watches in the first day, nor while its own questions come; then those that lost the file are replaced within two hours', async () => {
    const w = world();
    w.all[3]!.blocks.clear(); w.all[3]!.claims.clear();
    w.all[4]!.blocks.clear();                                   // this one still knows that it should have it: "not here"
    await w.hours(23);
    expect(w.all.reduce((n, d) => n + d.asked, 0)).toBe(0);
    for (const d of w.all) d.watch.ownerAsked(w.owner.pub);
    await w.hours(23);
    expect(w.calls).toEqual([]);
    await w.hours(2);
    expect(w.calls[0]).toBe(w.all[10]!.pub);
    expect(w.copies()).toBe(10);                                // also for the one that lost its records with the file
    await w.hours(48);
    expect(w.copies()).toBe(10);                                // and then it is quiet
  });

  it('holders that go silent are replaced after days, not at once; ten leave one by one and the file lives on', async () => {
    const w = world();
    await w.hours(25);
    w.all[0]!.on = false;
    await w.hours(3 * 24 - 2);
    expect(w.calls).toEqual([]);
    await w.hours(24);
    expect(w.copies()).toBe(10);
    for (let i = 1; i < 10; i++) { w.all[i]!.on = false; await w.hours(4 * 24 + 14); expect(w.copies(), `after ${i + 1} left`).toBe(10); }
    expect(w.all.slice(0, 10).every(d => !d.on)).toBe(true);
  }, 60_000);

  it('an owner that left with three copies: the stand-ins make it ten', async () => {
    const w = world(3, 20);
    await w.hours(25);
    await w.hours(10);
    expect(w.copies()).toBe(10);
    expect(w.all.filter(d => d.blocks.size > 0)).toEqual(w.all.slice(0, 10));   // in the owner's order
  });

  it('a night in which half are off makes no copy', async () => {
    const w = world();
    await w.hours(30);
    for (let night = 0; night < 5; night++) {
      for (const d of w.all.slice(0, 5)) d.on = false;
      await w.hours(9);
      for (const d of w.all.slice(0, 5)) d.on = true;
      await w.hours(15);
    }
    expect(w.calls).toEqual([]);
  });

  it('a stand-in still fetching is waited for, half a day at most; with four copies left nobody waits', async () => {
    for (const [lost, waits] of [[1, true], [6, false]] as const) {
      const w = world();
      for (const d of w.all.slice(0, lost)) { d.blocks.clear(); d.claims.clear(); }
      w.all[10]!.standIn.called = async () => {};                // it never gets done
      w.all[10]!.taking = true;
      await w.hours(24 + 6);
      expect(new Set(w.calls).has(w.all[11]!.pub)).toBe(!waits);
      await w.hours(9);
      expect(w.copies()).toBe(10);
      await w.hours(48);
      expect(w.copies()).toBe(10);
    }
  });

  it('holders that answer "cannot say" for ever are replaced like silent ones, also when they do answer about another file', async () => {
    for (const other of [false, true]) {
      const w = world();
      for (const d of w.all.slice(1, 5)) { d.blocks.clear(); d.claims.clear(); d.taking = true; }
      if (other) {
        const l = w.list(T0, { cid: 'second', parts: partsHash([]) });
        for (const d of w.all.slice(0, 10)) {
          d.blocks.set('second', bytesOf('second'));
          d.claims.set('second', { claims: [{ uploaderPub: w.owner.pub, publishedAt: T0, attested: true, list: l }] });
        }
      }
      await w.hours(24 + 12);
      expect(w.copies()).toBe(6);
      await w.hours(6 * 24);
      expect(w.copies()).toBe(10);
    }
  }, 60_000);

  it('the last holder left still gets the file copied', async () => {
    const w = world(2, 20);
    w.all[1]!.on = false;
    await w.hours(25 + 14 + 14);
    expect(w.copies()).toBe(9);          // eight answer again: the silent one is given its three days
    await w.hours(3 * 24);
    expect(w.copies()).toBe(10);
  });

  it('a device without a connection blames nobody and calls nobody', async () => {
    const w = world();
    await w.hours(25);
    for (const d of w.all.slice(1)) d.on = false;
    await w.hours(10 * 24);
    expect(w.calls).toEqual([]);
    expect(w.copies()).toBe(1);
  });

  it('a holder whose own copy is damaged judges nobody by it', async () => {
    const w = world();
    w.all[0]!.blocks.set('root', new TextEncoder().encode('something else, damaged'));
    w.devices.forEach(d => { if (d !== w.all[0]) d.watch.round = async () => 0; });
    await w.hours(30);
    expect(w.calls).toEqual([]);
  });

  it('what is remembered of silent devices outlives a restart', async () => {
    const w = world(5, 10);
    await w.hours(25);
    for (const d of w.all.slice(3, 5)) d.on = false;
    for (let i = 0; i < 14; i++) { await w.hour(); for (let k = 0; k < 3; k++) w.restart(k); }
    expect(w.copies()).toBeGreaterThan(3);
  });
});

describe('with many files', () => {
  /** One device and two thousand files of ten people each, nobody in two of them: a pass over all takes ninety rounds. */
  async function hoursUntilCalled(dead: (file: number) => boolean, rounds: number) {
    const N_FILES = 2_000, me = 'me', called = new Map<string, number>(), claims = new Map<string, ClaimSet>(), off = new Set<string>();
    for (let f = 0; f < N_FILES; f++) {
      const holders = [me, ...Array.from({ length: 9 }, (_, i) => `h${f}-${i}`)], list = { cid: `f${f}`, owner: `o${f}`, timestamp: T0 - 2 * DAY, holders, standIns: [`s${f}`], parts: partsHash([]), signature: '' } as HolderList;
      claims.set(list.cid, { claims: [{ uploaderPub: list.owner, publishedAt: 0, list }] });
      if (dead(f)) off.add(`h${f}-0`);
    }
    const store = {
      isStarted: () => true, listCached: async () => [...claims.keys()], readClaims: async (c: string) => claims.get(c)!, partsOf: async () => [], localShelfWord: async (_: string, b: string) => `word ${b}`,
      getBlock: async () => new Uint8Array(1), verifyBlockIntegrity: async () => true,
      askShelf: async (addr: string, q: ShelfQuestion) => { if (off.has(addr)) throw new Error('timeout'); return q.blocks.map(b => (addr.startsWith('s') ? GONE : `word ${b}`)); },
    };
    const watch = new Watch({
      store: store as never, addrOf: p => p, findAddresses: async () => {}, sign: q => ({ ...q, sig: '' }), relayWord: async () => ({}), drawSlices: async () => [], me: () => me, memory: { get: () => null, set: () => {} },
      withdrawn: async () => {}, keepList: async () => {}, showList: () => {}, call: (_, c) => { if (!called.has(c.list.cid)) called.set(c.list.cid, (Date.now() - T0) / HOUR); },
    });
    for (let i = 0; i < rounds; i++) { await watch.round(); vi.setSystemTime(Date.now() + HOUR); }
    return { called, due: (watch as unknown as { due: Map<string, number> }).due.size };
  }

  it('one that went silent is asked again in the next rounds, and made up for three days after it was first missed', async () => {
    const { called, due } = await hoursUntilCalled(f => f % 200 === 0, 90 + 72 + 4);
    expect([called.size, due]).toEqual([10, 0]);
  }, 60_000);

  it('when half of them are off, the other files still get their turn', async () => {
    const { called } = await hoursUntilCalled(f => f % 2 === 0, 30);
    expect(called.size).toBe(0);                                              // an outage
  }, 60_000);
});

describe('a deletion looks like a loss', () => {
  it('a file its owner withdrew is dropped, not copied', async () => {
    const w = world();
    for (const d of w.all.slice(0, 6)) { d.blocks.clear(); d.claims.clear(); }
    w.relays.word = { withdrawnAt: T0 + 5 };
    await w.hours(40);
    expect(w.calls).toEqual([]);
    expect(w.copies()).toBe(0);
  });

  it('while one relay is silent nobody is called; a withdrawal older than the list is none', async () => {
    const w = world();
    for (const d of w.all.slice(0, 3)) d.blocks.clear();
    w.relays.word = undefined;
    await w.hours(40);
    expect(w.calls).toEqual([]);
    w.relays.word = { withdrawnAt: T0 - 5 };
    await w.hours(4);
    expect(w.copies()).toBe(10);
  });

  it('a year after the owner last signed, nobody watches any more', async () => {
    const w = world();
    for (const d of w.all.slice(0, 3)) d.blocks.clear();
    vi.setSystemTime(T0 + 365 * DAY);
    await w.hours(3);
    expect(w.calls).toEqual([]);
  });
});

describe('a list is as good as the newest one', () => {
  it('a holder that missed the newer list gets it from another, and goes by it', async () => {
    const w = world();
    const newer = w.list(T0 + 1_000, { standIns: [w.all[20]!.pub] });
    for (const d of w.all.slice(1, 10)) w.give(d, newer);
    w.all[9]!.blocks.clear();
    await w.hours(27);
    expect(claimOf(w.all[0]!.claims.get('root'), w.owner.pub)!.list!.timestamp).toBe(T0 + 1_000);
    expect(w.all[20]!.blocks.size).toBe(4);
    expect(w.all[10]!.blocks.size).toBe(0);
  });

  it('a holder the owner has replaced learns it from those that refuse it, and calls nobody', async () => {
    const w = world();
    const newer = w.list(T0 + 1_000, { holders: w.all.slice(1, 11).map(d => d.pub).sort(), standIns: [w.all[20]!.pub] });
    for (const d of w.all.slice(1, 11)) w.give(d, newer);
    await w.hours(100);
    expect(w.calls).toEqual([]);
    expect(claimOf(w.all[0]!.claims.get('root'), w.owner.pub)!.list!.timestamp).toBe(T0 + 1_000);
  });
});

describe('a stand-in looks for itself', () => {
  /** `from` calls the first stand-in, whatever it knows; returns whether the file was taken. */
  const call = async (w: ReturnType<typeof world>, o: { list?: HolderList; from?: number; missing?: string[]; parts?: string[]; to?: number; signedBy?: number; ts?: number } = {}) => {
    const from = w.all[o.from ?? 0]!, to = w.all[o.to ?? 10]!;
    const c = { list: o.list ?? w.list(), parts: o.parts ?? PARTS, missing: o.missing ?? [], from: from.pub, addr: from.pub, to: to.pub, ts: o.ts ?? Date.now() };
    await to.standIn.called({ ...c, sig: signStorageMsg(callPayload(NET, c), w.all[o.signedBy ?? o.from ?? 0]!.keys) });
    return to.blocks.size === 4;
  };

  it('a call without need takes nothing, and is not looked into again within the hour', async () => {
    const w = world(11, 19);
    expect(await call(w, { to: 11 })).toBe(false);
    const asked = w.all[1]!.asked;
    expect(asked).toBe(1);
    for (let i = 0; i < 5; i++) await call(w, { to: 11, from: i });
    expect(w.all[1]!.asked).toBe(asked);
    vi.setSystemTime(Date.now() + lookAgainMs());
    await call(w, { to: 11 });
    expect(w.all[1]!.asked).toBe(asked + 1);
  });

  it('with nine right answers it takes it; also when only one part is missing somewhere', async () => {
    const w = world(11, 19);
    w.all[1]!.blocks.clear(); w.all[2]!.blocks.clear();
    expect(await call(w, { to: 11 })).toBe(true);
    const x = world(10);
    x.all[1]!.blocks.delete('p2');
    expect(await call(x, { missing: ['p2'] })).toBe(true);
  });

  it('refuses a call that is not what it says', async () => {
    const forged = (w: ReturnType<typeof world>): HolderList => ({ ...w.list(), standIns: [w.all[10]!.pub, w.all[25]!.pub] });
    const cases: Array<[string, (w: ReturnType<typeof world>) => Parameters<typeof call>[1]]> = [
      ['signed by another', () => ({ signedBy: 5 })],
      ['the caller is not named', w => ({ list: w.list(T0, { holders: w.all.slice(1, 9).map(d => d.pub).sort() }) })],
      ['a list its owner did not sign', w => ({ list: forged(w) })],
      ['other blocks than the owner\'s', () => ({ parts: [...PARTS, 'more'] })],
      ['a block left out', () => ({ parts: PARTS.slice(1) })],
      ['a block missing that is not the file\'s', () => ({ missing: ['other'] })],
      ['an old call', () => ({ ts: Date.now() - 2 * HOUR })],
      ['an expired list', w => ({ list: w.list(T0 - 366 * DAY) })],
    ];
    for (const [what, o] of cases) {
      const w = world();
      for (const d of w.all.slice(1, 9)) d.blocks.clear();
      expect(await call(w, o(w)), what).toBe(false);
    }
    const w = world();
    for (const d of w.all.slice(1, 9)) d.blocks.clear();
    expect(await call(w)).toBe(true);
    expect(MISSING_NAMED).toBeGreaterThan(0);
  });

  it('nor without room, for nobody\'s file, for a withdrawn one, or when a relay is silent', async () => {
    const without: Array<(w: ReturnType<typeof world>) => void> = [
      w => { w.all[10]!.roomy = false; }, w => { w.relays.persons = false; }, w => { w.relays.word = undefined; },
      w => { w.relays.word = { withdrawnAt: T0 }; }, w => { w.all[0]!.on = false; },
    ];
    for (const [i, change] of without.entries()) {
      const w = world();
      for (const d of w.all.slice(1, 5)) d.blocks.clear();
      change(w);
      expect(await call(w), String(i)).toBe(false);
    }
  });

  it('silence alone is looked at twice, half a day apart; with four left it waits no longer', async () => {
    const w = world();
    for (const d of w.all.slice(1, 4)) d.on = false;
    expect(await call(w)).toBe(false);
    vi.setSystemTime(Date.now() + secondLookMs() - 1);
    expect(await call(w)).toBe(false);
    vi.setSystemTime(Date.now() + lookAgainMs());
    expect(await call(w)).toBe(true);

    const few = world();
    for (const d of few.all.slice(4, 10)) d.on = false;
    expect(await call(few)).toBe(true);
  });

  it('a newer list that does not name it, held by one of those asked, stops it', async () => {
    const w = world();
    for (const d of w.all.slice(1, 5)) d.blocks.clear();
    w.give(w.all[6]!, w.list(T0 + 9, { standIns: [w.all[12]!.pub] }));
    expect(await call(w)).toBe(true);                    // that one answers nobody its own list does not name…
    const x = world();
    for (const d of x.all.slice(1, 5)) d.blocks.clear();
    x.relays.word = { list: x.list(T0 + 9, { standIns: [x.all[12]!.pub] }) };
    expect(await call(x)).toBe(false);                   // …but the relays have the list of a public file
  });

  it('lying callers cannot make more copies than the list has names, nor any while ten are good', async () => {
    const w = world();
    vi.setSystemTime(T0 + 2 * DAY);
    for (let h = 0; h < 48; h++) {
      vi.setSystemTime(Date.now() + HOUR);
      for (let to = 10; to < 30; to++) await call(w, { to, from: h % 10 });
    }
    expect(w.copies()).toBe(10);
  });
});

describe('stillCounted', () => {
  const s = (age: number, misses = 3) => ({ since: T0 - age, misses, last: T0 });
  it('waits longer the more are left, and in an outage as long as six are', () => {
    expect(stillCounted(9, [s(3 * DAY - 1)], T0, false)).toBe(10);
    expect(stillCounted(9, [s(3 * DAY)], T0, false)).toBe(9);
    expect(stillCounted(9, [s(3 * DAY, 2)], T0, false)).toBe(10);
    expect(stillCounted(7, [s(DAY), s(DAY - 1)], T0, false)).toBe(8);
    expect(stillCounted(5, [s(DAY / 2), s(DAY / 2 - 1)], T0, false)).toBe(6);
    expect(stillCounted(6, [s(9 * DAY)], T0, true)).toBe(7);
    expect(stillCounted(5, [s(9 * DAY)], T0, true)).toBe(5);
    expect(stillCounted(9, [undefined], T0, false)).toBe(10);
    expect([36, 30, 22].map(n => stillCounted(n, [s(3 * DAY - 1), s(DAY), s(DAY / 2)], T0, false, true))).toEqual([39, 31, 22]);
    expect([21, 20].map(n => stillCounted(n, [s(9 * DAY)], T0, true, true))).toEqual([22, 20]);
  });
  it('a stand-in is called again only after it may have looked twice', () => expect(callAgainMs()).toBeGreaterThanOrEqual(secondLookMs()));
});
