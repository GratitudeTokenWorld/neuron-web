import { describe, expect, it } from 'vitest';
import { buildAccount, generateAccountKeys } from '../core/account.js';
import { engineAccountId, engineKeysFromAppPrivate } from '../ledger/key-bridge.js';
import { testIdentity } from '../engine/core/test-identity.js';
import { memoryStore, testNode } from './test-device.js';
import { UNREADABLE_KEY, WALLET_KEY, Wallet, type WalletAccount } from './wallet.js';

async function account(username: string): Promise<WalletAccount> {
  const keys = await generateAccountKeys();
  return { ...buildAccount(username, engineAccountId(keys.priv), 'fmh', { pinSalt: 's', pinVerifier: 'v' }), keys };
}
const reopened = async (store: ReturnType<typeof memoryStore>) => { const w = new Wallet(testNode(), store); await w.load(); return w; };

describe('the accounts kept on a device', () => {
  it('come back after a restart, the signed first block with them, and no key is readable in the store', async () => {
    const node = testNode(), store = memoryStore(), w = new Wallet(node, store), a = await account('ana'), k = engineKeysFromAppPrivate(a.keys.priv);
    node.ledger.registerAccount(a);
    const openBlock = await node.ledger.openAccount(a.pub, k, testIdentity(a.pub, 'human'));
    await w.add({ ...a, openBlock });
    const back = await reopened(store);
    expect(back.get(a.pub).keys).toEqual(a.keys);
    expect(back.get(a.pub).openBlock).toEqual(openBlock);
    expect([...store.all.values()].join()).not.toContain(a.keys.priv.slice(0, 24));
  });

  it('a wallet that cannot be read is kept aside, not written over: it holds keys', async () => {
    const store = memoryStore();
    await new Wallet(testNode(), store).add(await account('ana'));
    const sealed = store.all.get(WALLET_KEY)!.replace(/^..../, 'AAAA');
    store.setItem(WALLET_KEY, sealed);
    const w = await reopened(store);
    expect(w.accounts).toEqual([]);
    await w.add(await account('bea'));
    expect(store.all.get(UNREADABLE_KEY)).toBe(sealed);
  });

  it('two saves at once end with the newer list, however long each takes', async () => {
    const store = memoryStore(), w = new Wallet(testNode(), store), [a, b] = [await account('ana'), await account('bea')];
    await Promise.all([w.add(a), w.add(b)]);
    expect((await reopened(store)).accounts.map(x => x.username)).toEqual(['ana', 'bea']);
  });

  it('is read once: reading again would undo what happened since', async () => {
    const store = memoryStore(), a = await account('ana');
    await new Wallet(testNode(), store).add(a);
    const w = await reopened(store);
    await w.remove(a.pub);
    await w.load();
    expect(w.accounts).toEqual([]);
  });

  it('an account that is here already takes what is new of it and keeps its first block', async () => {
    const w = new Wallet(testNode(), memoryStore()), a = await account('ana'), openBlock = { hash: 'x' } as never;
    w.accounts.push({ ...a, openBlock });
    w.save = async () => {};
    await w.add({ ...a, pinVerifier: 'v2' });
    expect(w.accounts).toHaveLength(1);
    expect(w.get(a.pub)).toMatchObject({ pinVerifier: 'v2', openBlock });
  });

  it('the record given to the ledger, which goes out to the network, has no key in it', async () => {
    const node = testNode(), w = new Wallet(node, memoryStore()), a = await account('ana');
    w.accounts.push(a);
    w.register();
    expect(node.localKeys.get(a.pub)).toBe(a.keys);
    expect(JSON.stringify(node.ledger.accounts.get(a.pub))).not.toContain(a.keys.priv);
  });

  it('the last one to go takes the filler with it that showed its space', async () => {
    const calls: string[] = [], node = Object.assign(testNode(), { storage: { forgetFiller: async () => { calls.push(`${node.localKeys.size} left`); } } }), w = new Wallet(node as never, memoryStore()), a = await account('ana');
    await w.add(a);
    await w.remove(a.pub);
    await w.clear();
    expect(calls).toEqual(['0 left', '0 left']);
  });

  it('clearing waits for a save under way, which would bring the keys back', async () => {
    const store = memoryStore(), node = testNode(), w = new Wallet(node, store);
    const adding = w.add(await account('ana'));
    await w.clear();
    await adding;
    expect(store.all.has(WALLET_KEY)).toBe(false);
    expect(node.localKeys.size).toBe(0);
  });
});
