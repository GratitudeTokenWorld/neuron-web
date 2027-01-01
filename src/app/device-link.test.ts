import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./attesters', () => ({ attesterHttpBases: () => [] }));

import { generateKeyPair } from '../core/crypto';
import { openBlobPin } from '../core/face-store';
import { testIdentity } from '../engine/core/test-identity';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { approveDevice, awaitDevice, joinAccount, LINK_MS, newDeviceCode, Notes, readLink, refuseDevice, whoseCode, writeLink } from './device-link';
import { Session } from './session';
import { memoryStore, testNode, testRelays } from './test-device';
import type { WalletAccount } from './wallet';

/** Three relays as relay/link.ts keeps notes: the first under an id stands. */
let relays: Array<Map<string, string>>, down: Set<number>, kept: ReturnType<typeof testRelays>;
const notes = (): Notes => new Notes(() => ['0', '1', '2'], (async (url: string, init?: RequestInit) => {
  const i = Number(url[0]), r = relays[i]!;
  if (down.has(i)) throw new Error('down');
  if (init?.method === 'POST') {
    const { id, box } = JSON.parse(String(init.body)) as { id: string; box: string };
    if (r.has(id) && r.get(id) !== box) return new Response('{}', { status: 409 });
    r.set(id, box);
    return new Response('{"ok":true}');
  }
  const box = r.get(new URL(url, 'http://x/').searchParams.get('id')!);
  return new Response(JSON.stringify(box ? { box } : {}));
}) as typeof fetch);

async function device(username?: string) {
  const node: ReturnType<typeof testNode> = Object.assign(testNode(kept), { relaysKnow: async () => true, nameOwnDevice: async () => {}, expectDevice: vi.fn(),
    resolveAccount: async (id: string) => { const r = kept.records.get(id); if (r) node.ledger.registerAccount(r as never, true); return r ? id : null; } }), s = new Session(node, memoryStore(), () => {});
  if (!username) return { s, pub: '' };
  const keys = await generateKeyPair(), own = engineKeysFromAppPrivate(keys.priv);
  await node.ledger.openAccount(own.pub, own, testIdentity(own.pub, `nid-${username}`));
  kept.records.set(own.pub, { pub: own.pub, username });
  node.ledger.registerAccount({ pub: own.pub, username } as never, true);
  await s.wallet.add({ username, pub: own.pub, keys, balance: 0, nonce: 0, createdAt: 1, faceMapHash: '' } as WalletAccount);
  return { s, pub: own.pub };
}
const newPin = async (): Promise<string> => '4821';
const join = (s: Session, code: string, o: Partial<Parameters<typeof joinAccount>[1]> = {}) => joinAccount(s, { code, name: 'Phone', person: { newPin }, onCode: () => {}, ...o }, notes());

beforeEach(() => { relays = [new Map(), new Map(), new Map()]; down = new Set(); kept = testRelays(); });

describe('adding another device', () => {
  it('both screens show one code; it joins with a key of its own and a PIN, and the relays saw nothing they can read', async () => {
    const { s: pc, pub } = await device('luci'), { s: phone } = await device(), c = await newDeviceCode(pc, pub, notes());
    let shown = '';
    const joined = join(phone, c.code, { onCode: x => { shown = x; } });
    const r = await awaitDevice(pc, c, undefined, notes());
    await vi.waitFor(() => expect(shown).not.toBe(''));
    expect([r.name, r.code]).toEqual(['phone', shown]);
    for (const box of relays.flatMap(x => [...x.values()])) expect(atob(box)).not.toMatch(/neuron|phone/);
    down.add(0);                                                     // one relay goes: the others have it
    await approveDevice(pc, c, r, notes());
    const done = await joined;
    const acc = phone.wallet.get(done.pub);
    expect(done.username).toBe('phone.luci');
    expect(pc.node.expectDevice).toHaveBeenCalledWith(pub, done.pub);   // the owner's node goes and looks for it
    expect([phone.node.ledger.isSubAccount(done.pub), pc.wallet.find(done.pub), acc.openBlock?.parent]).toEqual([true, undefined, pub]);
    expect(pc.node.ledger.addBlock(acc.openBlock!).success).toBe(true);                                 // the owner's own ledger takes it as their device
    expect(pc.node.ledger.subAccountsOf(pub).map(d => d.label)).toEqual(['phone']);
    expect([!!await openBlobPin({ pinSalt: acc.pinSalt!, pinVerifier: acc.pinVerifier! }, '4821'), await openBlobPin({ pinSalt: acc.pinSalt!, pinVerifier: acc.pinVerifier! }, '1111')]).toEqual([true, null]);
  });

  it('says no: the other device stops waiting, and has no account', async () => {
    const { s: pc, pub } = await device('luci'), { s: phone } = await device(), c = await newDeviceCode(pc, pub, notes()), joined = join(phone, c.code);
    joined.catch(() => {});
    await awaitDevice(pc, c, undefined, notes());
    await refuseDevice(pc, c, notes());
    await expect(joined).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(phone.wallet.accounts).toEqual([]);
  });

  it('whoever else saw the code: the second to ask is told, and two that reached different relays are seen by the owner', async () => {
    const { s: pc, pub } = await device('luci'), { s: thief } = await device(), { s: phone } = await device(), c = await newDeviceCode(pc, pub, notes()), end = new AbortController();
    const first = join(thief, c.code, { signal: end.signal, name: 'phone' });
    first.catch(() => {});
    await awaitDevice(pc, c, undefined, notes());
    await expect(join(phone, c.code)).rejects.toMatchObject({ code: 'NOT_PERMITTED' });
    const d = await newDeviceCode(pc, pub, notes());
    down = new Set([1, 2]); const a = join(thief, d.code, { signal: end.signal }); a.catch(() => {});
    await vi.waitFor(() => expect(relays[0]!.size).toBe(4));
    down = new Set([0]); const b = join(phone, d.code, { signal: end.signal }); b.catch(() => {});
    await vi.waitFor(() => expect(relays[1]!.size).toBe(3));
    down.clear();
    await expect(awaitDevice(pc, d, undefined, notes())).rejects.toThrow('This code has been used already');
    end.abort();
    await expect(first).rejects.toMatchObject({ code: 'USER_REJECTED' });
  });

  it('a relay that puts something else under the id is passed over, and an answer of another account is refused', async () => {
    const { s: pc, pub } = await device('luci'), { s: other, pub: otherPub } = await device('mallory'), { s: phone } = await device(), c = await newDeviceCode(pc, pub, notes()), joined = join(phone, c.code);
    joined.catch(() => {});
    const r = await vi.waitFor(async () => { expect(relays[2]!.size).toBe(2); return awaitDevice(pc, c, undefined, notes()); });
    const id = [...relays[0]!.keys()].at(-1);
    relays[0]!.set(id!, btoa('something else of a fair length'));
    expect(await awaitDevice(pc, c, undefined, notes())).toEqual(r);
    // Somebody who saw the code answers first, with an account of their own.
    await notes().put(readLink(c.code), 'answer', other.node.ledger.answerJoinRequest(otherPub, engineKeysFromAppPrivate(other.wallet.get(otherPub).keys.priv), r.request).answer!);
    await expect(joined).rejects.toMatchObject({ code: 'NOT_PERMITTED' });
    expect(phone.wallet.accounts).toEqual([]);
  });

  it('the code has one form, needs the PIN and a main account, and runs out', async () => {
    const { s: pc, pub } = await device('luci'), { s: phone } = await device(), c = await newDeviceCode(pc, pub, notes());
    expect([writeLink(readLink(c.code)), c.code.length, readLink(c.code).pub]).toEqual([c.code, 66, pub]);
    for (const bad of ['', c.code.slice(1), `${c.code}A`, `${c.code.slice(0, 65)}!`, `B${c.code.slice(1)}`]) expect(() => readLink(bad)).toThrow('not a code');
    expect(await whoseCode(phone, c.code, notes())).toEqual({ pub, username: 'luci', taken: [] });
    await expect(join(phone, c.code, { name: 'My Phone!' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(join(pc, c.code)).rejects.toMatchObject({ code: 'NOT_PERMITTED' });                       // it is here already
    await expect(join(phone, c.code, { person: { newPin: async () => null } })).rejects.toMatchObject({ code: 'USER_REJECTED' });
    await vi.waitFor(() => expect(relays.map(r => r.size)).toEqual([1, 1, 1]));           // the names only: nothing was asked
    await expect(awaitDevice(pc, { ...c, until: Date.now() - 1 }, undefined, notes())).rejects.toThrow('no longer good');
    expect(c.until - Date.now()).toBeLessThanOrEqual(LINK_MS);
    vi.spyOn(pc.pins, 'state').mockResolvedValue({ is: 'needed' });
    await expect(newDeviceCode(pc, pub, notes())).rejects.toMatchObject({ code: 'PIN_REQUIRED' });
    down = new Set([0, 1, 2]);
    await expect(join(phone, c.code)).rejects.toMatchObject({ code: 'NOT_ENOUGH_RELAYS' });
  });

  /** One relay of three that answers every note with "taken". */
  const withLiar = (): Notes => new Notes(() => ['0', '1', '2'], (async (url: string, init?: RequestInit) => {
    if (url[0] === '0') return new Response('{}', { status: init?.method === 'POST' ? 409 : 200 });
    return (notes() as unknown as { ask: typeof fetch }).ask(url, init);
  }) as typeof fetch);

  it('one relay that says every code is used stops nobody', async () => {
    const { s: pc, pub } = await device('luci'), { s: phone } = await device(), c = await newDeviceCode(pc, pub, withLiar());
    const joined = joinAccount(phone, { code: c.code, name: 'phone', person: { newPin }, onCode: () => {} }, withLiar());
    await approveDevice(pc, c, await awaitDevice(pc, c, undefined, withLiar()), withLiar());
    expect((await joined).username).toBe('phone.luci');
  });

  it('a name the account has is refused before anything is asked, and the same code still serves', async () => {
    const { s: pc, pub } = await device('luci'), { s: a } = await device(), { s: b } = await device(), c = await newDeviceCode(pc, pub, notes());
    const first = join(a, c.code);
    await approveDevice(pc, c, await awaitDevice(pc, c, undefined, notes()), notes());
    pc.node.ledger.addBlock(a.wallet.get((await first).pub).openBlock!);
    const d = await newDeviceCode(pc, pub, notes());
    await vi.waitFor(async () => expect((await whoseCode(b, d.code, notes())).taken).toEqual(['phone']));
    await expect(join(b, d.code)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const second = join(b, d.code, { name: 'tablet' });
    await approveDevice(pc, d, await awaitDevice(pc, d, undefined, notes()), notes());
    expect((await second).username).toBe('tablet.luci');
  });

  it('an approval that fails is told to the other device; one that comes too late signs nothing', async () => {
    const { s: pc, pub } = await device('luci'), { s: phone } = await device(), c = await newDeviceCode(pc, pub, notes()), joined = join(phone, c.code);
    joined.catch(() => {});
    const r = await awaitDevice(pc, c, undefined, notes()), signs = vi.spyOn(pc.node.ledger, 'answerJoinRequest');
    await expect(approveDevice(pc, { ...c, until: Date.now() - 1 }, r, notes())).rejects.toThrow('no longer good');
    expect(signs).not.toHaveBeenCalled();
    signs.mockReturnValue({ error: 'at most 16 sub-accounts' });
    await expect(approveDevice(pc, c, r, notes())).rejects.toThrow();
    await expect(joined).rejects.toMatchObject({ code: 'USER_REJECTED' });
  });

  it('stopped, or unable to keep its key: no account is left, and no key the node would publish for', async () => {
    const { s: pc, pub } = await device('luci'), { s: phone } = await device(), { s: full } = await device(), c = await newDeviceCode(pc, pub, notes()), stop = new AbortController();
    const first = join(phone, c.code, { signal: stop.signal, onCode: () => { stop.abort(); } });
    await expect(first).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect([phone.wallet.accounts, phone.node.ledger.subAccountsOf(pub)]).toEqual([[], []]);
    const d = await newDeviceCode(pc, pub, notes());
    vi.spyOn(full.wallet, 'save').mockRejectedValue(new Error('disk full'));
    const second = join(full, d.code);
    second.catch(() => {});
    await approveDevice(pc, d, await awaitDevice(pc, d, undefined, notes()), notes());
    await expect(second).rejects.toThrow('disk full');
    expect([full.wallet.accounts, full.node.ledger.subAccountsOf(pub), full.node.localKeys.size]).toEqual([[], [], 0]);
  });

  it('an account no relay knows is not joined: the device would have no name', async () => {
    const { s: pc, pub } = await device('luci'), { s: phone } = await device(), c = await newDeviceCode(pc, pub, notes());
    kept.records.clear();
    await expect(join(phone, c.code)).rejects.toMatchObject({ code: 'NOT_ENOUGH_RELAYS' });
  });
});
