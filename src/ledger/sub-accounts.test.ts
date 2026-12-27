import { describe, it, expect } from 'vitest';

import { MINT } from './engine/types.js';
import { generateKeyPair, sign, type KeyPair } from '../engine/core/keys.js';
import { deriveCommitment } from '../engine/core/identity.js';
import { createOpenBlock, createBlock, GENESIS_PREV, type Block } from '../engine/core/block.js';
import { AccountAccumulator } from '../engine/core/accumulator.js';
import { attestAt, testIdentityPolicy, TEST_ATTESTERS } from '../engine/core/test-identity.js';
import { createSubOpenBlock, delegationPayload, MAX_SUBS_PER_PARENT } from '../engine/core/sub-accounts.js';
import { encodeJoinRequest, newJoinRequest } from '../engine/core/join-request.js';
import { checkpointToHex, cosign } from '../engine/core/checkpoint.js';
import { cosignSubCut, subCutToHex, type SubCutRecord } from '../engine/core/sub-cut.js';
import { getShard } from '../engine/core/partition.js';
import { EngineLedger } from './engine-ledger.js';

/**
 * Sub-accounts on chain, attacked (Lucian 2026-12-20: per-device accounts,
 * `home.luci`, the main has full authority): a sub is delegated by its main's
 * key, mints nothing, counts as its main's human, and is cut off and swept by
 * a main-key-signed `sub-revoke` on the MAIN's chain — never by a timestamp.
 */
const T0 = Date.now() - 30 * 24 * 3600_000;
const ledger = () => new EngineLedger('testnet', undefined, testIdentityPolicy('testnet'));

interface Chain { keys: KeyPair; acc: AccountAccumulator; blocks: Block[] }
function open(ts = T0): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub);
  return { keys, acc, blocks: [createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, ts), timestamp: ts, balance: MINT }, keys.priv, acc)] };
}
function sub(main: Chain, label = 'home', ts = T0 + 1000): Chain {
  const keys = generateKeyPair();
  const acc = new AccountAccumulator();
  return { keys, acc, blocks: [createSubOpenBlock({ network: 'testnet', child: keys, parent: main.keys, label, timestamp: ts }, acc)] };
}
const head = (c: Chain) => c.blocks[c.blocks.length - 1]!;
const pub = (c: Chain) => c.keys.pub;
function append(c: Chain, fields: Partial<Block> & { type: Block['type']; balance: bigint }, dt = 1000): Block {
  const h = head(c);
  const b = createBlock({ accountId: pub(c), index: h.index + 1, previousHash: h.hash, shard: h.shard, timestamp: h.timestamp + dt, ...fields } as Parameters<typeof createBlock>[0], c.keys.priv, c.acc);
  c.blocks.push(b);
  return b;
}
const send = (c: Chain, to: Chain, amount: bigint) => append(c, { type: 'send', recipient: pub(to), amount, balance: head(c).balance - amount });
const receive = (c: Chain, src: Block) => append(c, { type: 'receive', sourceHash: src.hash, amount: src.amount!, balance: head(c).balance + src.amount! });
/** The referees' record of a cut (D25): every designated key over it, in a window at `at`. */
const cutRecord = (main: string, child: string, cut: Block, at: number): SubCutRecord => {
  const statement = { network: 'testnet', main, sub: child, cutIndex: cut.index, cutHash: cut.hash };
  return { statement, cosigs: TEST_ATTESTERS.map(a => cosignSubCut(statement, a, at)) };
};
const revoke = (main: Chain, child: Chain, cut: Block) =>
  append(main, { type: 'sub-revoke', outcome: subCutToHex(cutRecord(pub(main), pub(child), cut, head(main).timestamp + 1000)), recipient: pub(child), sourceHash: cut.hash, cutIndex: cut.index, amount: cut.balance, balance: head(main).balance + cut.balance });
function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  let s = seed || 1;
  for (let i = out.length - 1; i > 0; i--) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; const j = Math.abs(s) % (i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

describe('a sub-account genesis — delegated, no mint, one human', () => {
  it('a delegated sub opens with 0, counts as its main\'s human, and claims no UBI share', () => {
    const luci = open(), home = sub(luci);
    const l = ledger();
    expect(l.replayPersisted([...luci.blocks, ...home.blocks]).failed).toBe(0);
    expect(l.getAccountBalance(pub(home))).toBe(0);
    expect(l.rootOf(pub(home))).toBe(pub(luci));
    expect(l.rootOf(pub(luci))).toBe(pub(luci));
    expect(l.subAccountsOf(pub(luci)).map(s => s.label)).toEqual(['home']);
    // A sub's checkpoint crediting a UBI share is refused (one human, one share).
    const st = l.checkpointStatement(pub(home), undefined, { ubiThrough: Math.floor(Date.now() / (365 * 864e5)) - 1, ubi: 5n, pooled: [] })!;
    const at = head(home).timestamp + 1000;
    append(home, { type: 'checkpoint', balance: 5n, checkpoint: checkpointToHex({ statement: st, cosigs: TEST_ATTESTERS.map(a => cosign(st, a, at)) }) });
    expect(ledger().replayPersisted([...luci.blocks, ...home.blocks]).failed).toBe(1);
  });

  it('refused: a delegation by another key, for another network, for another label, or minting', () => {
    const luci = open(), mal = generateKeyPair();
    const genesis = (over: Partial<Block>, signer: KeyPair, label = 'home', network = 'testnet') => {
      const child = generateKeyPair();
      return createBlock({
        accountId: child.pub, index: 0, type: 'sub-open', previousHash: GENESIS_PREV, shard: getShard(child.pub), timestamp: T0, balance: 0n,
        parent: pub(luci), label: 'home', delegation: sign(delegationPayload(network, pub(luci), child.pub, label), signer.priv), ...over,
      } as Parameters<typeof createBlock>[0], child.priv, new AccountAccumulator());
    };
    const refused = (b: Block) => ledger().addBlock(b).error;
    expect(refused(genesis({}, luci.keys))).toBeUndefined();
    expect(refused(genesis({}, mal))).toMatch(/not signed by its main/);
    expect(refused(genesis({}, luci.keys, 'home', 'mainnet'))).toMatch(/not signed by its main/);
    expect(refused(genesis({}, luci.keys, 'work'))).toMatch(/not signed by its main/);
    expect(refused(genesis({ balance: MINT }, luci.keys))).toMatch(/mints nothing/);
    expect(refused(genesis({ label: 'Home!' }, luci.keys))).toMatch(/label/);
  });

  it('a sub of a sub still collapses to the one human; the author path refuses to make one', async () => {
    const luci = open(), home = sub(luci);
    const deep: Chain = (() => {
      const keys = generateKeyPair(); const acc = new AccountAccumulator();
      return { keys, acc, blocks: [createSubOpenBlock({ network: 'testnet', child: keys, parent: home.keys, label: 'deep', timestamp: T0 + 2000 }, acc)] };
    })();
    const l = ledger();
    expect(l.replayPersisted([...luci.blocks, ...home.blocks, ...deep.blocks]).failed).toBe(0);
    expect(l.rootOf(pub(deep))).toBe(pub(luci));
    expect(l.createSubAccount(pub(home), home.keys, generateKeyPair(), 'x').error).toMatch(/depth one/);
  });
});

describe('the main\'s authority — sub-revoke on the main\'s chain', () => {
  it('a thief\'s writes after the cut back nothing; the sweep is shown once the cut is held; every replay order agrees', () => {
    const luci = open(), home = sub(luci), bob = open(), carol = open();
    receive(home, send(luci, home, 500n));               // the device is funded…
    const honest = send(home, bob, 100n);                // …spends honestly…
    receive(bob, honest);
    revoke(luci, home, honest);                          // …is lost: cut at its last honest block, 400 swept
    const stolen = send(home, carol, 400n);              // the thief writes on the lost key
    receive(carol, stolen);
    const blocks = [...luci.blocks, ...home.blocks, ...bob.blocks, ...carol.blocks];
    const snap = (l: EngineLedger) => [luci, home, bob, carol].map(c => [l.getAccountBalance(pub(c)), l.getPendingCredit(pub(c))]);
    const ref = ledger();
    const rr = ref.replayPersisted(blocks);
    expect(rr.failed).toBe(0);
    const want = snap(ref);
    expect(want[0]).toEqual([Number(MINT - 500n + 400n), 0]);   // the main got the device's 400 back, shown
    expect(want[2]![1]).toBe(0);                                // bob's honest 100 stands
    expect(want[3]![1]).toBe(400);                              // carol's credit from the thief is never shown
    for (let i = 0; i < 30; i++) {
      const l = ledger();
      expect(l.replayPersisted(shuffled(blocks, i + 3)).failed).toBe(0);
      expect(snap(l)).toEqual(want);
    }
  });

  it('a revoke arriving after the thief\'s send was released re-derives D16', () => {
    const luci = open(), home = sub(luci), carol = open();
    receive(home, send(luci, home, 500n));
    const cut = head(home);
    const stolen = send(home, carol, 400n);
    receive(carol, stolen);
    const l = ledger();
    expect(l.replayPersisted([...luci.blocks, ...home.blocks, ...carol.blocks]).failed).toBe(0);
    expect(l.getPendingCredit(pub(carol))).toBe(0);
    expect(l.addBlock(revoke(luci, home, cut)).success).toBe(true);
    expect(l.getPendingCredit(pub(carol))).toBe(400);
    // The sweep (500 at the cut) is not shown: the thief spent past it, but the main swept the CUT balance —
    // shown, since the chain through the cut holds 500 with nothing pending.
    expect(l.getPendingCredit(pub(luci))).toBe(0);
  });

  it('a sub cannot act for its main; a stranger\'s revoke cuts nothing and its sweep is never shown', () => {
    const luci = open(), home = sub(luci), mal = open(), carol = open();
    receive(home, send(luci, home, 500n));
    // A sub writing a revoke on its own chain (of a sibling, or of itself) is refused: only a main revokes.
    const sibling = sub(luci, 'work');
    const h2: Chain = { keys: home.keys, acc: new AccountAccumulator(), blocks: [] };
    for (const b of home.blocks) { h2.blocks.push(b); h2.acc.append(b); }
    revoke(h2, sibling, sibling.blocks[0]!);
    expect(ledger().replayPersisted([...luci.blocks, ...sibling.blocks, ...h2.blocks]).failed).toBe(1);
    // Mallory "revokes" luci's device, claiming its 500.
    revoke(mal, home, head(home));
    const stolen = send(home, carol, 100n);
    receive(carol, stolen);
    const l = ledger();
    expect(l.replayPersisted([...luci.blocks, ...home.blocks, ...mal.blocks, ...carol.blocks]).failed).toBe(0);
    expect(l.getPendingCredit(pub(mal))).toBe(500);    // never shown: home is not mal's sub
    expect(l.getPendingCredit(pub(carol))).toBe(0);    // and home is not cut
    // A main revokes a sub once.
    const l2 = ledger();
    revoke(luci, home, head(home));
    revoke(luci, home, head(home));
    expect(l2.replayPersisted([...luci.blocks, ...home.blocks]).failed).toBe(1);
  });
});

describe('the author path', () => {
  it('createSubAccount then createSubRevoke: the device\'s balance comes home', async () => {
    const l = ledger();
    const main = generateKeyPair();
    const c = deriveCommitment('m#0', main.pub);
    await l.openAccount(main.pub, main, { nullifier: 'm#0', attestations: attestAt(main.pub, c) });
    const device = generateKeyPair();
    const r = l.createSubAccount(main.pub, main, device, 'phone');
    expect(r.error).toBeUndefined();
    expect(l.isSubAccount(device.pub)).toBe(true);
    const s = await l.createSend(main.pub, device.pub, 250, main);
    expect(s.error).toBeUndefined();
    const rcv = await l.createReceive(device.pub, s.block!.hash, device);
    expect(rcv.error).toBeUndefined();
    expect(l.createSubAccount(main.pub, main, generateKeyPair(), 'Bad Label').error).toBeDefined();
    const before = l.getAccountBalance(main.pub);
    const cut = cutRecord(main.pub, device.pub, l.getAccountHead(device.pub)!, Date.now());
    const rv = l.createSubRevoke(main.pub, main, cut);
    expect(rv.error).toBeUndefined();
    expect(l.getAccountBalance(main.pub)).toBe(before + 250);
    expect(l.getPendingCredit(main.pub)).toBe(0);
    expect(l.subAccountsOf(main.pub)[0]).toMatchObject({ label: 'phone', cutIndex: 1 });
    expect(l.createSubRevoke(main.pub, main, cut).error).toMatch(/already revoked/);
  });
});

describe('joining a device whose key is elsewhere (join-request.ts)', () => {
  async function opened(l: EngineLedger) {
    const main = generateKeyPair();
    const c = deriveCommitment(`m-${main.pub.slice(0, 8)}#0`, main.pub);
    await l.openAccount(main.pub, main, { nullifier: `m-${main.pub.slice(0, 8)}#0`, attestations: attestAt(main.pub, c) });
    return main;
  }

  it('the owner\'s ledger answers, the server\'s ledger opens: each holds only its own key', async () => {
    const browser = ledger(), server = ledger();
    const main = await opened(browser);
    const device = generateKeyPair();
    const request = newJoinRequest('testnet', device.pub, 'rack1');
    const a = browser.answerJoinRequest(main.pub, main, encodeJoinRequest(request));
    expect(a.error).toBeUndefined();
    const r = server.openFromJoinAnswer(device, request, a.answer!);
    expect(r.error).toBeUndefined();
    // The owner's node accepts the server's genesis, and it counts as the owner's human.
    expect(browser.addBlock(r.block!).success).toBe(true);
    expect(browser.rootOf(device.pub)).toBe(main.pub);
    expect(browser.subAccountsOf(main.pub).map(s => s.label)).toEqual(['rack1']);
  });

  it('refuses a seventeenth device, a sub answering, and an answer for another key', async () => {
    const l = ledger();
    const main = await opened(l);
    for (let i = 0; i < MAX_SUBS_PER_PARENT; i++) expect(l.createSubAccount(main.pub, main, generateKeyPair(), `d${i}`).error).toBeUndefined();
    const req = encodeJoinRequest(newJoinRequest('testnet', generateKeyPair().pub, 'one-more'));
    expect(l.answerJoinRequest(main.pub, main, req).error).toMatch(/at most 16/);
    expect(l.createSubAccount(main.pub, main, generateKeyPair(), 'one-more').error).toMatch(/at most 16/);
    const sub = l.subAccountsOf(main.pub)[0]!.pub;
    expect(l.answerJoinRequest(sub, main, req).error).toMatch(/depth one/);
    const l2 = ledger();
    const main2 = await opened(l2);
    const request = newJoinRequest('testnet', generateKeyPair().pub, 'rack1');
    const answer = l2.answerJoinRequest(main2.pub, main2, encodeJoinRequest(request)).answer!;
    expect(l2.openFromJoinAnswer(generateKeyPair(), request, answer).error).toMatch(/another device key/);
  });

  it('refuses a second device under a name the main already uses, locally or from a pasted request', async () => {
    const l = ledger();
    const main = await opened(l);
    expect(l.createSubAccount(main.pub, main, generateKeyPair(), 'home').error).toBeUndefined();
    expect(l.createSubAccount(main.pub, main, generateKeyPair(), 'home').error).toMatch(/already has a device named home/);
    const req = encodeJoinRequest(newJoinRequest('testnet', generateKeyPair().pub, 'home'));
    expect(l.answerJoinRequest(main.pub, main, req).error).toMatch(/already has a device named home/);
    expect(l.subAccountsOf(main.pub).map(s => s.label)).toEqual(['home']);
  });

  it('refuses a key that is already one of its devices, under any name: it could sign two geneses', async () => {
    const l = ledger();
    const main = await opened(l);
    const device = generateKeyPair();
    expect(l.createSubAccount(main.pub, main, device, 'home').error).toBeUndefined();
    const req = encodeJoinRequest(newJoinRequest('testnet', device.pub, 'other'));
    expect(l.answerJoinRequest(main.pub, main, req)).toEqual({ error: expect.stringMatching(/needs a new key/) });
  });
});
