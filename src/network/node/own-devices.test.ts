import { describe, expect, it } from 'vitest';
import { ASK_AGAIN_MS, OwnDevices } from './own-devices';
import { testLedger } from '../../ledger/test-ledger';
import { testIdentity } from '../../engine/core/test-identity';
import { generateKeyPair, sign, type KeyPair } from '../../engine/core/keys';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { createBlock, GENESIS_PREV } from '../../engine/core/block';
import { blockToBase64 } from '../../engine/core/block-codec';
import { getShard } from '../../engine/core/partition';
import { createSubOpenBlock, delegationPayload } from '../../engine/core/sub-accounts';

const deviceOf = (parent: KeyPair, label: string, network = 'testnet') => {
  const child = generateKeyPair();
  return { child, block: createSubOpenBlock({ network, child, parent, label, timestamp: 2_000 }, new AccountAccumulator()) };
};

/** An account recovered on a new computer: its ledger holds the main account's chain and nothing of its devices. */
async function recovered(answers: (pubs: string[]) => string[][]) {
  const ledger = testLedger(), main = generateKeyPair(), local = new Set([main.pub]), followed: string[] = [];
  let asked = 0;
  await ledger.openAccount(main.pub, main, testIdentity(main.pub, 'nid-owner'));
  const devices = new OwnDevices({
    ledger, isLocal: p => local.has(p), genesis: async pubs => { asked++; return answers(pubs); },
    take: async b => { ledger.addBlock(b); }, follow: p => { followed.push(p); },
  });
  return { ledger, main, local, followed, devices, asks: () => asked };
}

describe('the devices of an account, learnt from relays', () => {
  it('an owner who has only the main account lists its lost phone, and can cut it off', async () => {
    const served: string[] = [];
    const w = await recovered(() => [['rubbish'], served]);
    const phone = deviceOf(w.main, 'phone');
    served.push(blockToBase64(phone.block));
    expect(w.ledger.subAccountsOf(w.main.pub)).toEqual([]);
    await w.devices.learn(w.main.pub, [phone.child.pub]);
    expect(w.ledger.subAccountsOf(w.main.pub)).toMatchObject([{ pub: phone.child.pub, label: 'phone' }]);
    expect(w.followed).toEqual([phone.child.pub]);
    await w.devices.learn(w.main.pub, [phone.child.pub]);      // every minute from then on: nothing more is asked
    expect(w.asks()).toBe(1);
    expect(w.followed).toHaveLength(1);
  });

  it('a relay cannot pass off a stranger\'s device, a forged one, one of another network, or one nobody asked about', async () => {
    const served: string[] = [], stranger = generateKeyPair();
    const w = await recovered(() => [served]);
    const theirs = deviceOf(stranger, 'theirs'), elsewhere = deviceOf(w.main, 'else', 'mainnet'), unasked = deviceOf(w.main, 'unasked'), child = generateKeyPair();
    const forged = createBlock({
      accountId: child.pub, index: 0, type: 'sub-open', previousHash: GENESIS_PREV, shard: getShard(child.pub), timestamp: 2_000, balance: 0n,
      parent: w.main.pub, label: 'evil', delegation: sign(delegationPayload('testnet', w.main.pub, child.pub, 'evil'), stranger.priv),
    }, child.priv, new AccountAccumulator());
    const resigned = { ...deviceOf(w.main, 'swap').block, signature: theirs.block.signature };
    served.push(...[theirs.block, forged, elsewhere.block, unasked.block, resigned].map(blockToBase64));
    const named = [theirs.child.pub, child.pub, elsewhere.child.pub, resigned.accountId];
    await w.devices.learn(w.main.pub, named);
    expect(w.ledger.subAccountsOf(w.main.pub)).toEqual([]);
    for (const p of [...named, unasked.child.pub]) expect(w.ledger.getAccountHead(p)).toBeNull();   // and nothing of theirs is kept here
    expect(w.followed).toEqual([]);
  });

  it('a stranger\'s device already held here is not followed as one\'s own; one with its key here is left alone', async () => {
    const w = await recovered(() => []), stranger = generateKeyPair(), theirs = deviceOf(stranger, 'theirs'), here = deviceOf(w.main, 'here');
    w.ledger.addBlock(theirs.block); w.ledger.addBlock(here.block); w.local.add(here.child.pub);
    await w.devices.learn(w.main.pub, [theirs.child.pub, here.child.pub]);
    expect([w.asks(), w.followed]).toEqual([0, []]);
  });

  it('names a relay makes up are not asked about every minute; a device approved here just now is', async () => {
    const served: string[] = [], w = await recovered(() => [served]), phone = deviceOf(w.main, 'phone'), d = [phone.child.pub];
    await w.devices.learn(w.main.pub, d, true, 0);
    await w.devices.learn(w.main.pub, d, true, 5_000);
    expect(w.asks()).toBe(2);
    await w.devices.learn(w.main.pub, d, false, 10_000);
    await w.devices.learn(w.main.pub, d, false, 70_000);
    expect(w.asks()).toBe(3);
    served.push(blockToBase64(phone.block));
    await w.devices.learn(w.main.pub, d, false, 10_000 + ASK_AGAIN_MS);
    expect(w.followed).toEqual(d);
  });
});
