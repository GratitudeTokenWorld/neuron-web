import { beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { parseShelfQuestion, SHELF_ROOTS, shelfPayload, type ShelfQuestion } from '../smoke/shelf';
import { timedPayload, type TimedQuestion } from '../smoke/timed';
import { signStorageMsg } from '../storage-signing';
import { LISTS_A_QUESTION, mayAskShelf, mayAskTimed, SHELF_CLOCK_MS, type ShelfGateDeps } from './shelf-gate';
import type { Claim } from './claims';
import type { HolderList } from '../../engine/content/holder-list';

let alice: KeyPair, pub: string, mallory: KeyPair;
beforeAll(async () => { alice = await generateKeyPair(); pub = engineAccountId(alice.priv); mallory = await generateKeyPair(); });

const NOW = 1_000_000_000;
const ask = (o: Partial<ShelfQuestion> = {}, keys = alice): ShelfQuestion => {
  const q = { owner: pub, to: 'me', ts: NOW, nonce: 'ab'.repeat(16), blocks: ['f1', 'p1'], ...o };
  return { ...q, sig: signStorageMsg(shelfPayload(q), keys) };
};
const here = (owner = pub, address: string | undefined = 'me'): ShelfGateDeps => ({
  address, now: NOW, partsOf: async () => [],
  claims: async (cid: string) => cid === 'f1' ? { claims: [{ uploaderPub: owner, publishedAt: 1 }] } : null,
});

describe('who gets a shelf answered', () => {
  it('the owner of a file here, for this address, now, about its own files only', async () => {
    const asked: string[] = [];
    const pass = await mayAskShelf(ask(), { ...here(), ownerAsked: o => asked.push(o) });
    expect(pass?.human).toBe(false);
    expect(await Promise.all(['f1', 'p1'].map(pass!.mine))).toEqual([true, false]);
    expect(asked).toEqual([pub]);
    const attested = { ...here(), claims: async () => ({ claims: [{ uploaderPub: pub, publishedAt: 1, attested: true }] }) };
    expect((await mayAskShelf(ask(), attested))?.human).toBe(true);
  });

  it('nobody else', async () => {
    expect(await mayAskShelf(ask({}, mallory), here())).toBeUndefined();                      // signed by another key
    expect(await mayAskShelf({ ...ask(), blocks: ['f1', 'p2'] }, here())).toBeUndefined();    // not what was signed
    expect(await mayAskShelf(ask({ to: 'another' }), here())).toBeUndefined();                // passed on by the holder it was meant for
    expect(await mayAskShelf(ask(), { ...here(), address: undefined })).toBeUndefined();
    for (const off of [-1, 1]) expect(await mayAskShelf(ask({ ts: NOW + off * (SHELF_CLOCK_MS + 1) }), here())).toBeUndefined();
  });

  it('who has no file here hears "not here" of all it asks, behind the people, and is not taken for an owner that is there', async () => {
    const asked: string[] = [];
    for (const d of [here('someone-else'), { ...here(), claims: async () => null }]) {
      const pass = await mayAskShelf(ask(), { ...d, ownerAsked: o => asked.push(o) });
      expect([pass!.human, ...await Promise.all(['f1', 'p1'].map(pass!.mine))]).toEqual([false, false, false]);
    }
    expect(asked).toEqual([]);
  });

  it('looks up only the first few names to tell a person, and a store that fails is no "not here"', async () => {
    const attested = { ...here(), claims: async (c: string) => (c === 'f1' ? { claims: [{ uploaderPub: pub, publishedAt: 1, attested: true }] } : null) };
    expect((await mayAskShelf(ask({ blocks: [...Array(SHELF_ROOTS).fill('x'), 'f1'] }), attested))?.human).toBe(false);
    expect(await mayAskShelf(ask(), { ...here(), claims: async () => { throw new Error('disk'); } })).toBeUndefined();
  });
});

describe('who may time this device', () => {
  const time = (o: Partial<TimedQuestion> = {}, keys = alice): TimedQuestion => {
    const q = { owner: pub, to: 'me', ts: NOW, blocks: ['f1', 'p1'], ...o };
    return { ...q, sig: signStorageMsg(timedPayload(q), keys) };
  };
  it('the owner of a file here, over its own, by a signature that is good for nothing else', async () => {
    const pass = await mayAskTimed(time(), here());
    expect([pass!.human, ...await Promise.all(['f1', 'p1'].map(pass!.mine))]).toEqual([false, true, false]);
    const attested = { ...here(), claims: async () => ({ claims: [{ uploaderPub: pub, publishedAt: 1, attested: true }] }) };
    expect((await mayAskTimed(time(), attested))?.human).toBe(true);
    const refused: Array<[TimedQuestion, ShelfGateDeps]> = [[time({}, mallory), here()], [{ ...time(), blocks: ['f1'] }, here()], [time({ to: 'another' }), here()], [time(), here('someone-else')],
      [time({ ts: NOW + SHELF_CLOCK_MS + 1 }), here()], [{ ...time(), sig: ask().sig }, here()], [time(), { ...here(), address: undefined }],
      [time(), { ...here(), claims: async () => { throw new Error('disk'); } }]];
    for (const [q, h] of refused) expect(await mayAskTimed(q, h)).toBeUndefined();
  });
});

describe('a holder that looks after a file while its owner is away', () => {
  const list = (at: number, o: Partial<HolderList> = {}): HolderList =>
    ({ cid: 'f1', owner: 'owner', timestamp: at, holders: [pub], standIns: [], parts: '', signature: '', ...o });
  /** f1 (parts p1, p2) and f2 are held for `owner`; f1's list is of time 50. */
  const holds = (f1: HolderList | undefined, over: Partial<ShelfGateDeps> = {}): ShelfGateDeps => ({
    address: 'me', now: NOW, partsOf: async root => (root === 'f1' ? ['p1', 'p2'] : []),
    claims: async cid => ['f1', 'f2', 'p1', 'p2'].includes(cid)
      ? { claims: [{ uploaderPub: 'owner', publishedAt: 1, attested: true, ...(cid === 'f1' && f1 ? { list: f1 } : {}) } as Claim] } : null,
    ...over,
  });
  const watch = (blocks: string[], lists: number[]) => ask({ blocks, lists });

  it('is answered about the file whose list names it, holder or stand-in, and that file\'s parts', async () => {
    for (const l of [list(50), list(50, { holders: ['x'], standIns: ['y', pub] })]) {
      const pass = await mayAskShelf(watch(['f1', 'p1', 'gone'], [50, 0, 9]), holds(l));
      expect(pass?.human).toBe(true);
      expect(await Promise.all(['f1', 'p1', 'gone'].map(pass!.mine))).toEqual([true, true, false]);
    }
  });

  it('of what it is not named for it hears "cannot say", never "not here" or an answer', async () => {
    const pass = await mayAskShelf(watch(['f1', 'x9', 'f2', 'p1'], [50, 0, 50, 0]), holds(list(50)));
    await expect(pass!.mine('f2')).rejects.toThrow();     // held here, and no list names the asker
    await expect(pass!.mine('p1')).rejects.toThrow();     // a part of f1, asked under f2
    await expect(pass!.mine('x9')).rejects.toThrow();     // no part of f1
  });

  it('hears "not here" from a device that lost everything, and "cannot say" from one that is taking the file in', async () => {
    const empty = { ...holds(undefined), claims: async () => null };
    const pass = await mayAskShelf(watch(['f1', 'p1', 'f2'], [50, 0, 50]), empty);
    expect(pass?.human).toBe(false);
    expect(await Promise.all(['f1', 'p1', 'f2'].map(pass!.mine))).toEqual([false, false, false]);
    const taking = await mayAskShelf(watch(['f1', 'p1', 'f2'], [50, 0, 50]), { ...empty, takingIn: r => r === 'f1' });
    await expect(taking!.mine('f1')).rejects.toThrow();
    expect(await taking!.mine('f2')).toBe(false);
    // A disk that does not answer has lost nothing yet.
    expect(await mayAskShelf(watch(['f1'], [50]), { ...empty, claims: async () => { throw new Error('disk'); } })).toBeUndefined();
  });

  it('is not answered when no list here names it, nor as the owner', async () => {
    expect(await mayAskShelf(watch(['f1'], [50]), holds(list(50, { holders: ['x'] })))).toBeUndefined();
    expect(await mayAskShelf(watch(['f1'], [50]), holds(undefined))).toBeUndefined();
    expect(await (await mayAskShelf(ask({ blocks: ['f1'] }), holds(list(50))))!.mine('f1')).toBe(false);
    expect(await mayAskShelf({ ...watch(['f1'], [50]), lists: [49] }, holds(list(50)))).toBeUndefined();   // the dates are signed
  });

  it('does not make the owner look present', async () => {
    const asked: string[] = [];
    await mayAskShelf(watch(['f1'], [50]), holds(list(50), { ownerAsked: o => asked.push(o) }));
    expect(asked).toEqual([]);
  });

  it('that goes by an older list is handed the newer one, once a file and a few a question', async () => {
    const told: string[] = [];
    const outdated = (asker: string, l: HolderList) => told.push(`${asker === pub} ${l.cid} ${l.timestamp}`);
    const pass = await mayAskShelf(watch(['f1', 'p1'], [49, 0]), holds(list(50), { outdated }));
    for (const b of ['f1', 'p1', 'f1']) await pass!.mine(b);
    expect(told).toEqual(['true f1 50']);

    const many = Array.from({ length: 20 }, (_, i) => `r${i}`), more: string[] = [];
    const all = await mayAskShelf(watch(many, many.map(() => 1)), holds(undefined, {
      claims: async cid => ({ claims: [{ uploaderPub: 'owner', publishedAt: 1, list: list(50, { cid }) }] }), outdated: (_, l) => more.push(l.cid),
    }));
    for (const b of many) await all!.mine(b);
    expect(more).toHaveLength(LISTS_A_QUESTION);
  });

  it('its question is well-formed only with one date a block, and a file first', () => {
    const ok = watch(['f1', 'p1'], [50, 0]);
    expect(parseShelfQuestion(JSON.stringify(ok))).toEqual(ok);
    for (const lists of [[50], [0, 50], [50, -1], [50, 1.5], 'x', [50, null]]) {
      expect(parseShelfQuestion(JSON.stringify({ ...ok, lists })), JSON.stringify(lists)).toBeNull();
    }
  });
});
