import { describe, it, expect, vi, afterEach } from 'vitest';

/**
 * A storage server's forward reaching its owner (DECISIONS D33.1, ARCHITECTURE §10.7): the server, a sub-account,
 * sends its settled earnings to its main; the owner's browser, offline meanwhile, collects them through the real claim
 * paths (Claims) on a real EngineLedger. The relay is a full holder that replays everything (relay/checkpoints.ts →
 * replayPersisted); its archive queries are answered from it. A light (G2) claim of a device's send is refused, so the
 * owner pulls the device's chain and claims from it.
 */
const relay = vi.hoisted(() => ({ ledger: null as null | import('../../ledger/engine-ledger').EngineLedger, proofsAsked: 0 }));
vi.mock('../account-resolver', () => ({
  fetchPendingSends: async (_bases: string[], pub: string) => {
    const l = relay.ledger!;
    return {
      headIndex: l.getAccountHead(pub)?.index ?? -1,
      sends: l.getUnclaimedForAccount(pub).map(s => ({ sender: s.fromPub, blockHash: s.sendBlockHash, shard: 0, type: 'send' as const })),
    };
  },
  fetchHeadProof: async (_bases: string[], sender: string, hash: string) => { relay.proofsAsked++; return relay.ledger!.buildCounterpartyPacket(sender, hash); },
  fetchMintProof: async () => null,
}));

import { Claims, type ClaimHost } from './claims';
import { EngineLedger } from '../../ledger/engine-ledger';
import { testLedger } from '../../ledger/test-ledger';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { generateKeyPair, sign, type KeyPair } from '../../engine/core/keys';
import { testIdentity, testIdentityPolicy, TEST_ATTESTERS } from '../../engine/core/test-identity';
import { checkpointPolicyFrom, cosign } from '../../engine/core/checkpoint';
import { outcomeAnswerPayload, type OutcomeAnswer } from '../../engine/core/send-outcome';
import { receiptPayload, type ReadReceipt } from '../../engine/content/read-receipts';
import { periodIndexAt, settlementPeriodMs } from '../../engine/content/storage-settlement';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { encodeJoinRequest, newJoinRequest } from '../../engine/core/join-request';
import type { Block } from '../../engine/core/block';

const DAY = 24 * 3600_000;
const MiB = 1024 * 1024;
afterEach(() => { vi.useRealTimers(); relay.ledger = null; relay.proofsAsked = 0; });

const ok = (l: EngineLedger, b: Block) => { const r = l.addBlock(b); if (!r.success) throw new Error(`${b.type}#${b.index}: ${r.error}`); };
const account = (pub: string, username: string) => ({ pub, username, balance: 0, nonce: 0, createdAt: 1, faceMapHash: '' });

/** The world up to the server's forward: an owner with a main account, its server joined, registered, paid and forwarding. */
async function world(o: { checkpoint?: boolean } = {}) {
  relay.ledger = testLedger();
  const owner = testLedger(), server = testLedger();
  const app = await appKeyPair();
  const main = engineKeysFromAppPrivate(app.priv);
  ok(relay.ledger, await owner.openAccount(main.pub, main, testIdentity(main.pub, `nid-${main.pub.slice(0, 8)}`)));
  const bob = generateKeyPair();
  ok(relay.ledger, await relay.ledger.openAccount(bob.pub, bob, testIdentity(bob.pub, `nid-${bob.pub.slice(0, 8)}`)));
  owner.registerAccount(account(bob.pub, 'bob'));

  // The server's ledger writes its own chain, as ServerNode does.
  const device = generateKeyPair();
  const request = newJoinRequest('testnet', device.pub, 'rack1');
  const answer = owner.answerJoinRequest(main.pub, main, encodeJoinRequest(request));
  const chain: Block[] = [];
  const write = (b: Block | undefined, error?: string) => { if (!b) throw new Error(error); chain.push(b); ok(relay.ledger!, b); return b; };
  const opened = server.openFromJoinAnswer(device, request, answer.answer!);
  write(opened.block, opened.error);
  const reg = await server.createStorageRegister(device.pub, 10, device, 'rack1-device');
  write(reg.block, reg.error);
  const readers = [0, 1, 2].map(() => generateKeyPair());
  const envelopes = readers.map((k) => {
    const r: ReadReceipt = { reader: k.pub, provider: device.pub, counter: 1, bytesTotal: 400 * MiB, readsTotal: 4, lastLatencyMs: 10, ts: Date.now() };
    return { receipt: r, signature: sign(receiptPayload(r), k.priv) };
  });
  const settled = await server.createStorageSettle(device.pub, device, envelopes, periodIndexAt(Date.now(), settlementPeriodMs(STORAGE_EPOCH_MS)));
  write(settled.block, settled.error);
  if (o.checkpoint) {
    // The device's yearly checkpoint, cosigned by the referees over what their replay states.
    const at = Date.now();
    const st = relay.ledger.checkpointStatement(device.pub, undefined, { ubiThrough: 0, ubi: 0n, pooled: [] }, at)!;
    const cp = server.createCheckpoint(device.pub, device, st, TEST_ATTESTERS.map(a => cosign(st, a, at)), at);
    write(cp.block, cp.error);
  }
  // The forward: everything spendable, to the parent its genesis names (program-forward.ts → forwardPlan).
  server.registerAccount(account(main.pub, 'luci'));
  const amount = server.getAccountBalance(device.pub);
  expect(BigInt(amount)).toBe(settled.block!.amount);
  const sent = await server.createSend(device.pub, chain[0]!.parent!, amount, device);
  const send = write(sent.block, sent.error);

  const resynced: string[] = [], started: string[] = [];
  const host = {
    ledger: owner,
    net: { publishEngineBlock: (b: Block) => ok(relay.ledger!, b), saveEngineBlock: async () => {}, subscribeEngineShard: () => {} },
    localKeys: new Map([[main.pub, app]]),
    bases: () => ['http://relay'],
    // The chain pull: the relay serves the device's chain, and the owner's ledger takes it.
    // A chain not held yet starts at its checkpoint when the relay has one (chain-starts.ts).
    resync: (id: string) => {
      resynced.push(id);
      const start = relay.ledger!.checkpointStart(id);
      if (start) { expect(owner.startFromCheckpoint(start).success).toBe(true); started.push(id); }
      for (const b of relay.ledger!.getAccountChain(id)) if (!start || b.index > start.checkpoint.index) owner.addBlock(b);
    },
    emit: () => {},
    voidedByReferees: async () => false,
  } as unknown as ClaimHost;
  return { owner, main, bob, device, send, amount: BigInt(amount), claims: new Claims(host), resynced, started, chain };
}

/** The owner's browser back after `days`: the 60 s check of the archive, then the claim sweep. */
async function collect(w: Awaited<ReturnType<typeof world>>, days: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(w.send.timestamp + days * DAY);
  await w.claims.checkPendingInbound(w.main.pub);
  await w.claims.sweepUnclaimedReceives();
  return w.owner.getAccountHead(w.main.pub)!;
}

describe('the owner collects what its server forwarded', () => {
  it('back after days: the light claim is refused, the device\'s chain is pulled, and the credit is spendable', async () => {
    const w = await world();
    const before = w.owner.getAccountBalance(w.main.pub);
    const receive = await collect(w, 5);
    expect(w.started).toEqual([]);
    expect(relay.proofsAsked).toBe(1);
    expect(w.resynced).toEqual([w.device.pub]);
    expect([receive.type, receive.sourceHash, receive.amount]).toEqual(['receive', w.send.hash, w.amount]);
    // D16: the source is held and backed, so nothing stays pending.
    expect(w.owner.getPendingCredit(w.main.pub)).toBe(0);
    expect(w.owner.getAccountBalance(w.main.pub)).toBe(before + Number(w.amount));
    expect(w.owner.isSendClaimed(w.send.hash)).toBe(true);

    // Spendable: all of it, the forward included, goes on to someone else.
    const all = w.owner.getAccountBalance(w.main.pub);
    const on = await w.owner.createSend(w.main.pub, w.bob.pub, all, w.main);
    expect(on.error).toBeUndefined();
    ok(relay.ledger!, on.block!);
    // The relay, replaying everything, agrees, and offers the forward to nobody again.
    expect(relay.ledger!.getPendingCredit(w.main.pub)).toBe(0);
    expect(relay.ledger!.getUnclaimedForAccount(w.main.pub)).toEqual([]);
    expect(relay.ledger!.isSendClaimed(w.send.hash)).toBe(true);

    // The owner restarts: its own chain and the device's chain it holds, replayed with either first, agree.
    const own = w.owner.getAccountChain(w.main.pub);
    expect(own.at(-1)!.hash).toBe(on.block!.hash);
    for (const order of [[...own, ...w.chain], [...w.chain, ...own]]) {
      const reload = testLedger();
      for (const b of order) ok(reload, b);
      expect([reload.getAccountBalance(w.main.pub, on.block!.timestamp), reload.getPendingCredit(w.main.pub)]).toEqual([0, 0]);
    }
  });

  it('the device\'s chain started at its checkpoint, as a relay that has one serves it: the same', async () => {
    const w = await world({ checkpoint: true });
    expect(w.chain.map(b => b.type)).toEqual(['sub-open', 'storage-register', 'storage-settle', 'checkpoint', 'send']);
    const before = w.owner.getAccountBalance(w.main.pub);
    await collect(w, 5);
    expect(w.started).toEqual([w.device.pub]);
    expect(w.owner.getPendingCredit(w.main.pub)).toBe(0);
    expect(w.owner.getAccountBalance(w.main.pub)).toBe(before + Number(w.amount));
  });

  it('back after more than the recall horizon (D21): collected, but pending until the referees say it was claimed, not recalled', async () => {
    const w = await world();
    const policy = checkpointPolicyFrom(testIdentityPolicy('testnet'));
    const receive = await collect(w, policy.recallAfterMs / DAY + 5);
    expect(receive.type).toBe('receive');
    // S42: a receive first seen past its source's recall horizon waits for k referees' `claim`.
    expect(w.owner.getPendingCredit(w.main.pub)).toBe(Number(w.amount));
    const answers = TEST_ATTESTERS.map((a: KeyPair): OutcomeAnswer => {
      const x = { network: 'testnet', sendHash: w.send.hash, kind: 'claim' as const, at: Date.now(), signer: a.pub };
      return { ...x, sig: sign(outcomeAnswerPayload(x), a.priv) };
    });
    expect(w.owner.noteClaimEvidence(w.send.hash, answers)).toBe(true);
    expect(w.owner.getPendingCredit(w.main.pub)).toBe(0);
    const on = await w.owner.createSend(w.main.pub, w.bob.pub, w.owner.getAccountBalance(w.main.pub), w.main);
    expect(on.error).toBeUndefined();
  });
});
