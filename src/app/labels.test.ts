import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./attesters', () => ({ attesterHttpBases: () => [0, 1, 2].map(i => `https://r${i}.example`) }));

import { generateKeyPair, sign } from '../engine/core/keys';
import { defaultFilter, LABEL_DAYS, labelsPayload, readLabel, signLabel, type SignedLabel } from '../engine/core/label';
import { DAY_MS } from '../engine/core/vote';
import { Labels, loadFilter, saveFilter } from './labels';
import { memoryStore } from './test-device';

const N = 'testnet', D = 20_006, NOW = (D + 0.5) * DAY_MS, relays = [generateKeyPair(), generateKeyPair(), generateKeyPair()], bad = generateKeyPair(), me = generateKeyPair(), phone = generateKeyPair(), x = generateKeyPair();
const OPEN = `bafkrei${'a'.repeat(52)}`, SECRET = `bafkrei${'b'.repeat(52)}`, UNKNOWN = `bafkrei${'c'.repeat(52)}`, OWN = `bafkrei${'d'.repeat(52)}`, account = { account: x.pub }, s = `a:${x.pub}`;
/** What each relay says of every subject; undefined: it is away. */
let says: Array<number | undefined>, as: typeof relays, asked: string[], got: Array<[number, SignedLabel]>, refuse: string | undefined, kept: SignedLabel[][], day: number, knows: boolean, twist: (text: string) => string, trusted: typeof relays;

const device = () => new Labels({
  ledger: { network: N, identityPolicy: { get trustedAttesters() { return new Set(trusted.map(r => r.pub)); } }, rootOf: (p: string) => (p === phone.pub ? me.pub : p) },
  storage: { getFileIndex: () => new Map([[OWN, { public: true }], [SECRET, { public: false }]]) },
  store: { isStarted: () => true, hasLocalBlock: async (c: string) => c !== UNKNOWN, checkAvailability: async (c: string) => (c === OPEN ? { meta: { encrypted: false } } : {}) },
} as never, (async (url: string, init?: RequestInit) => {
  const u = new URL(url), i = Number(/r(\d)/.exec(u.host)![1]), n = says[i];
  asked.push(url + String(init?.body ?? ''));
  if (n === undefined) throw new Error('down');
  if (init?.method === 'POST') { got.push([i, (JSON.parse(String(init.body)) as { label: SignedLabel }).label]); return refuse ? new Response(JSON.stringify({ error: refuse }), { status: 400 }) : new Response('{"ok":true}'); }
  if (u.pathname === '/my-labels') return new Response(JSON.stringify({ of: kept[i] }));
  const text = JSON.stringify({ day, of: knows ? u.searchParams.getAll('of').map(o => [o, n > 0 ? [{ label: 'scam', people: n, lately: 0, self: false }] : []]) : [] });
  return new Response(twist(text), { headers: { 'x-referee': as[i]!.pub, 'x-referee-sig': sign(labelsPayload(N, Number(u.searchParams.get('ts')), text), as[i]!.priv) } });
}) as typeof fetch);
const people = async (...n: typeof says): Promise<number | null> => { says = n; const [r] = await device().of([account], NOW); return r ? r[0]?.people ?? 0 : null; };
const mine = (on: boolean, at: number, key = me, subject = s) => signLabel(N, { subject, label: 'scam', on, at }, key);

beforeEach(() => { says = [7, 7, 7]; as = [...relays]; trusted = [...relays]; asked = []; got = []; refuse = undefined; kept = [[], [], []]; day = D; knows = true; twist = t => t; });

describe('what the relays say', () => {
  it('is the middle number: one relay alone neither hides nor invents, of two the lower, and one is not enough', async () => {
    expect([await people(7, 9, 900), await people(0, 9, 8), await people(7, 900, undefined), await people(0, 900, undefined), await people(900, undefined, undefined), await people(undefined, undefined, undefined)]).toEqual([9, 8, 7, 0, null, null]);
  });
  it('a forged answer, one of a stranger, one relay at three addresses, and one of long ago are none', async () => {
    twist = t => t.replace('"people":900', '"people":901');
    expect(await people(900, 900, 900)).toBe(null);
    twist = t => t; as = [bad, bad, relays[2]!];
    expect(await people(900, 900, 7)).toBe(null);
    as = [relays[0]!, relays[0]!, relays[0]!];
    expect(await people(7, 7, 7)).toBe(null);
    as = [...relays]; day = D - 3;
    expect(await people(7, 7, 7)).toBe(null);
  });
  it('that they do not know it is not "no labels"; with one relay in all, as on a developer\'s computer, one is enough', async () => {
    knows = false;
    expect(await people(0, 0, 0)).toBe(null);
    knows = true; trusted = [relays[0]!];
    expect(await people(7, undefined, undefined)).toBe(7);
  });
  it('is asked fifty at a time, in the order asked, and once a day', async () => {
    const l = device(), many = Array.from({ length: 60 }, () => ({ account: generateKeyPair().pub }));
    expect(await l.of([...many, many[0]!], NOW)).toHaveLength(61);
    expect(asked).toHaveLength(6);
    await l.of(many, NOW + 1000);
    expect(asked).toHaveLength(6);
    day = D + 1; await l.of([many[0]!], NOW + DAY_MS);
    expect(asked).toHaveLength(9);
    await expect(l.of([{ account: 'luci' }], NOW)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('a private file', () => {
  it('is asked about and labelled by nobody: its address leaves for no relay', async () => {
    const l = device();
    for (const [cid, code] of [[SECRET, 'NOT_PERMITTED'], [UNKNOWN, 'NOT_FOUND']] as const) {
      await expect(l.of([account, { file: cid }], NOW)).rejects.toMatchObject({ code });
      await expect(l.say(me, { file: cid }, 'scam', true, NOW)).rejects.toMatchObject({ code });
      expect(asked.join()).not.toContain(cid);
    }
    expect(got).toEqual([]);
    expect((await l.of([{ file: OPEN }], NOW))[0]).toMatchObject([{ people: 7 }]);
    expect((await l.of([{ file: OWN }], NOW))[0]).toMatchObject([{ people: 7 }]);   // shown to be public by this device's own record alone
    await l.say(me, { file: OPEN }, 'spam', true, NOW);
    expect(got.map(([i, g]) => [i, g.subject, g.label])).toEqual([0, 1, 2].map(i => [i, `f:${OPEN}`, 'spam']));
  });
});

describe('what a person says', () => {
  it('goes signed to every relay; taken back it is later than what was said, also with a clock set back', async () => {
    const l = device();
    await l.say(me, account, 'scam', true, NOW);
    expect(readLabel(got[0]![1], N)).toMatchObject({ subject: s, label: 'scam', on: true, at: NOW, by: me.pub });
    kept = [[mine(true, NOW, phone)], [], []];
    await l.say(me, account, 'scam', false, NOW - DAY_MS);
    expect(got.at(-1)![1]).toMatchObject({ on: false, at: NOW + 1 });
  });
  it('a relay cannot keep it from being taken back by showing a later one of somebody else', async () => {
    kept = [[mine(true, NOW + 9 * DAY_MS, bad)], [], []];
    await device().say(me, account, 'scam', false, NOW);
    expect(got[0]![1].at).toBe(NOW);
  });
  it('one relay that takes it is enough; a refusal is told, and so is that nobody answered', async () => {
    says = [undefined, undefined, 1];
    await device().say(me, account, 'scam', true, NOW);
    refuse = 'no such account is known here';
    await expect(device().say(me, account, 'scam', true, NOW)).rejects.toMatchObject({ code: 'NOT_PERMITTED', message: 'Refused: no such account is known here' });
    says = [undefined, undefined, undefined];
    await expect(device().say(me, account, 'scam', true, NOW)).rejects.toMatchObject({ code: 'NOT_ENOUGH_RELAYS' });
    await expect(device().say(me, account, 'criminal' as never, true, NOW)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
  it('is listed by what the relays have, the newest of each, without what was taken back, has ended or is somebody else\'s', async () => {
    const old = mine(true, NOW - LABEL_DAYS * DAY_MS, me, `f:${OPEN}`), on = mine(true, NOW - 5), off = mine(false, NOW - 4), { sig: _, ...rest } = on;
    kept = [[on, old, mine(true, NOW, bad, `f:${SECRET}`), { ...rest, label: 'fake', sig: on.sig }], [on], [null as never]];
    expect(await device().mine(me, NOW)).toEqual([{ account: x.pub, label: 'scam', endsAt: NOW - 5 + LABEL_DAYS * DAY_MS }]);
    kept[2] = [off];
    expect(await device().mine(me, NOW)).toEqual([]);
    says = [undefined, undefined, undefined];
    await expect(device().mine(me, NOW)).rejects.toMatchObject({ code: 'NOT_ENOUGH_RELAYS' });
  });
});

it('the filter stays on this device, and a broken one is as for everybody', () => {
  const store = memoryStore(), f = defaultFilter();
  expect(loadFilter(store)).toEqual(f);
  f.labels.scam = { action: 'hide', from: 9 }; f.accounts = [x.pub];
  saveFilter(store, f);
  expect(loadFilter(store)).toEqual(f);
  for (const v of ['{', 'null', '{"labels":5}']) { store.setItem('neuronchain_label_filter', v); expect(loadFilter(store)).toEqual(defaultFilter()); }
});
