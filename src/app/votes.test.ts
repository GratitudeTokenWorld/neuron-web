import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./attesters', () => ({ attesterHttpBases: () => [0, 1, 2].map(i => `https://r${i}.example`) }));

import { generateKeyPair, sign } from '../engine/core/keys';
import { CountedTree, DAY_MS, signProposal, signTally, VOTE_DAYS, voteId, votesPayload, type VotesAnswer } from '../engine/core/vote';
import { generateKeyPair as appKeys } from '../core/crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { memoryStore } from './test-device';
import { Votes } from './votes';
import type { Wallet, WalletAccount } from './wallet';

const N = 'testnet', D = 20_006, NOW = (D + 0.5) * DAY_MS, relays = [generateKeyPair(), generateKeyPair(), generateKeyPair()], author = generateKeyPair(), bad = generateKeyPair();
const proposal = signProposal({ network: N, day: D, kind: 'version', release: 'ab'.repeat(20), name: 'Version 2', text: 'Faster.' }, author), id = voteId(proposal);
const nothing: VotesAnswer = { needed: 3, waiting: [], open: [], ended: [] }, open: VotesAnswer = { ...nothing, open: [{ proposal, from: D }] };
type Sent = { ballot?: { person: string; yes: boolean; at: number }; used?: { device: string; day: number }; backing?: { person: string } };
let counted: Array<{ tally: object; shown: object } | undefined> = [], says: Array<VotesAnswer | undefined>, got: Array<[number, Sent]>, refuse: string | undefined, as: typeof relays, me: WalletAccount, phone: WalletAccount, store: ReturnType<typeof memoryStore>;

const device = () => {
  const accounts = [me, phone], node = { ledger: { network: N, identityPolicy: { trustedAttesters: new Set(relays.map(r => r.pub)) }, isSubAccount: (p: string) => p === phone.pub } };
  return new Votes(node as never, { accounts, get: (p: string) => accounts.find(a => a.pub === p)! } as unknown as Wallet, store, (async (url: string, init?: RequestInit) => {
    const i = Number(/r(\d)\.example/.exec(url)?.[1] ?? 0), a = says[i], k = as[i]!;
    if (!a) throw new Error('down');
    if (init?.method === 'POST') { got.push([i, JSON.parse(String(init.body)) as Sent]); return refuse ? new Response(JSON.stringify({ error: refuse }), { status: 400 }) : new Response('{"ok":true}'); }
    if (url.includes('vote=')) return counted[i] ? new Response(JSON.stringify(counted[i])) : new Response('{}', { status: 404 });
    const text = JSON.stringify(a);
    return new Response(text, { headers: { 'x-referee': k.pub, 'x-referee-sig': sign(votesPayload(N, Number(new URL(url, 'http://x').searchParams.get('ts')), text), k.priv) } });
  }) as typeof fetch);
};
beforeEach(async () => {
  const acc = async (username: string) => { const keys = await appKeys(); return { username, pub: engineKeysFromAppPrivate(keys.priv).pub, keys } as WalletAccount; };
  [me, phone] = [await acc('luci'), await acc('phone.luci')]; store = memoryStore(); got = []; refuse = undefined; as = [...relays]; says = [open, open, open];
});

describe('a vote on a person\'s device', () => {
  it('is one that more than half of the trusted relays ask, and no other', async () => {
    const v = device();
    expect((await v.look(NOW)).open).toMatchObject([{ id, name: 'Version 2', release: 'ab'.repeat(20), until: (D + VOTE_DAYS) * DAY_MS, answers: {} }]);
    for (const s of [[open, open, undefined], [open, open, nothing]]) { says = s; expect((await v.look(NOW)).open).toHaveLength(1); }
    for (const s of [[open, nothing, nothing], [open, undefined, undefined], [undefined, undefined, undefined], [open, { ...open, open: [{ proposal, from: D - 7 }] }, nothing],
      [{ ...open, open: [...open.open, ...open.open] }, nothing, nothing]] as typeof says[]) { says = s; expect((await v.look(NOW)).open).toEqual([]); }
    says = [open, open, open]; as = [bad, bad, relays[2]!];                                                       // relays of somebody else
    expect((await v.look(NOW)).open).toEqual([]);
    as = [relays[0]!, relays[0]!, relays[0]!];                                                                    // one relay at three addresses
    expect((await v.look(NOW)).open).toEqual([]);
    as = [...relays]; says = [0, 1, 2].map(() => ({ ...nothing, open: [{ proposal: { ...proposal, text: 'Another.' }, from: D }] }));
    expect((await v.look(NOW)).open).toEqual([]);
    says = [open, open, open];
    expect((await v.look((D + VOTE_DAYS) * DAY_MS)).open).toEqual([]);
  });

  it('one relay that answers nonsense is passed over', async () => {
    for (const bad of [{ ...open, open: [null] }, { ...open, ended: [5] }, { ...open, waiting: undefined }]) {
      says = [bad as never, open, open];
      expect((await device().look(NOW)).open).toHaveLength(1);
    }
  });

  it('asks how it was counted under its own name, and believes only what fits the relay\'s signed count', async () => {
    const v = device(), tree = new CountedTree([{ person: me.pub, answer: true }, { person: author.pub }]), tally = signTally(N, id, tree, relays[1]!);
    counted = [undefined, { tally, shown: tree.show(me.pub)! }, undefined];
    expect(await v.howCounted(me.pub, id)).toBe('yes');
    counted[1] = { tally, shown: { ...tree.show(me.pub)!, answer: false } };
    await expect(v.howCounted(me.pub, id)).rejects.toMatchObject({ code: 'NOT_ENOUGH_RELAYS' });
    counted = [undefined, undefined, undefined];
    expect(await v.howCounted(me.pub, id)).toBe('not counted');
  });

  it('is answered once for each person, kept over a restart, and may be changed', async () => {
    const v = device();
    await expect(v.vote(me.pub, id, true, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });                      // not asked yet
    await v.look(NOW);
    await v.vote(me.pub, id, true, NOW);
    await v.vote(me.pub, id, false, NOW - 9);                                                                     // a clock set back: still the later one
    const ballots = got.filter(([i, b]) => i === 0 && b.ballot).map(([, b]) => b.ballot!);
    expect([ballots.at(-1)!.yes, ballots.at(-1)!.at > ballots.at(-2)!.at]).toEqual([false, true]);
    expect((await device().look(NOW)).open[0]!.answers).toEqual({ [me.pub]: false });
    await expect(v.vote(phone.pub, id, true, NOW)).rejects.toMatchObject({ code: 'NOT_PERMITTED' });
    says = [nothing, nothing, nothing];
    await v.look(NOW);
    expect(store.getItem('neuronchain_votes')).toContain(me.pub);                                                 // relays that do not list it may have been away
    await v.look((D + VOTE_DAYS) * DAY_MS);
    expect(store.getItem('neuronchain_votes')).toBeNull();
  });

  it('a relay that is away is enough of a reason to keep the answer, and none that took it to throw', async () => {
    const v = device();
    await v.look(NOW);
    says = [undefined, undefined, open];
    await v.vote(me.pub, id, true, NOW);
    await v.look(NOW);
    expect((await device().look(NOW)).open).toEqual([]);
    expect(store.getItem('neuronchain_votes')).toContain(me.pub);                                                 // too few to say that it is over
    says = [open, open, open]; refuse = 'that vote is not open';
    await v.look(NOW);
    await expect(v.vote(me.pub, id, false, NOW)).rejects.toMatchObject({ code: 'NOT_PERMITTED', message: 'Refused: that vote is not open' });
    says = [undefined, undefined, undefined];
    await expect(v.vote(me.pub, id, false, NOW)).rejects.toMatchObject({ code: 'NOT_ENOUGH_RELAYS' });
    expect(v.last.open[0]!.answers).toEqual({ [me.pub]: true });
  });

  it('once a day every key here says it was used, and answers are sent again; to a relay that was away, at the next look', async () => {
    const v = device(), day = (i: number) => got.filter(([r, b]) => r === i && b.used).map(([, b]) => [b.used!.device, b.used!.day]);
    await v.look(NOW); await v.look(NOW);
    expect(day(0)).toEqual([[me.pub, D], [phone.pub, D]]);
    await v.vote(me.pub, id, true, NOW);
    got = []; says = [open, open, undefined];
    await v.look(NOW + DAY_MS);
    says = [open, open, open];
    await v.look(NOW + DAY_MS);
    expect([day(2), got.filter(([i, b]) => i === 2 && b.ballot).length]).toEqual([[[me.pub, D + 1], [phone.pub, D + 1]], 1]);
    got = []; says = [nothing, nothing, nothing];
    await v.look(NOW + 2 * DAY_MS);
    expect(got).toEqual([]);                                                                                      // without a vote nobody is told who is there
  });

  it('shows how many back a proposal as more than half say, and a result only with every relay\'s count', async () => {
    const w = (backers: number): VotesAnswer => ({ ...nothing, waiting: [{ proposal, backers }] }), t = relays.map((r, i) => signTally(N, id, new CountedTree([{ person: generateKeyPair().pub, answer: i < 2 }]), r));
    says = [w(2), w(900), w(1)];
    expect((await device().look(NOW)).waiting).toMatchObject([{ id, backers: 2, needed: 3 }]);
    const e = (tallies: typeof t, differs: string[] = []): VotesAnswer => ({ ...nothing, ended: [{ proposal, from: D - 30, tallies, differs }] });
    says = [e(t), nothing, nothing];
    expect((await device().look(NOW)).ended).toEqual([]);                                                         // one relay alone ends nothing
    says = [e(t.slice(0, 2)), e([]), nothing];
    expect((await device().look(NOW)).ended[0]!.result).toBeUndefined();
    says = [e(t, [t[2]!.by]), e(t, [t[2]!.by]), e(t)];
    expect((await device().look(NOW)).ended[0]!.disputed).toBe(true);
    says = [e(t, [t[2]!.by]), e(t), e(t)];
    expect((await device().look(NOW)).ended[0]!.disputed).toBeUndefined();
    says = [e(t.slice(0, 2)), e([{ ...t[0]!, yes: 0 }, t[2]!]), nothing];
    expect((await device().look(NOW)).ended).toMatchObject([{ id, endedAt: D * DAY_MS, result: { group: 3, yes: 2, no: 1, passed: true } }]);
  });

  it('a proposal goes out with its maker behind it; one without a version does not', async () => {
    const v = device();
    await expect(v.propose(me.pub, { name: 'V3', text: 'x', release: 'latest' }, NOW)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(got).toEqual([]);
    const made = await v.propose(me.pub, { name: ' V3 ', text: 'x', release: 'CD'.repeat(32) }, NOW);
    expect(got[0]![1]).toMatchObject({ proposal: { name: 'V3', release: 'cd'.repeat(32), by: me.pub }, backing: { vote: made, person: me.pub } });
  });
});
