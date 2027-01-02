/**
 * Gossip → ledger → IndexedDB → restart, through the real gossip handler
 * (Libp2pNetwork.handleMessage), the real node ingest and replay, and the real
 * ledger. Only the transport, IndexedDB, smoke and storage are faked, so a
 * "restart" is a fresh NeuronNode reading what the last one wrote.
 *
 * The rule under test: a gossiped block is written only once the ledger has
 * accepted it, so the restart replay never re-seats what validation refused
 * (research 2026-12-19 d0-d14 §2.3 "restore bypass"; SCREENING.md §13) — while
 * honest out-of-order arrival, blocks gossiped before the replay and
 * proof-claimed blocks still survive a restart.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  /** The fake `engineblocks` store: hash → binary row (as IndexedDB holds it), shared by every node instance. */
  rows: new Map<string, { hash: string; accountId: string; index: number; block: Uint8Array }>(),
  version: 0,
  /** Runs inside NeuronNode.start(), before its replay (the early-gossip window). */
  duringStart: null as null | (() => Promise<void>),
  /** sendHash → counterparty packet the fake archive serves. */
  proofs: new Map<string, unknown>(),
  /** The fake `chainstarts` store, and what the fake archive answers for a start and for an older block. */
  starts: new Map<string, unknown>(),
  startAnswers: new Map<string, unknown[]>(),
  earlier: new Map<string, unknown>(),
  published: [] as string[],
  /** What the fake archive lists as sent to us, and the genesis blocks it has (account → base64); how often it was asked. */
  pending: [] as { sender: string; blockHash: string; shard: number; type: string }[],
  genesis: new Map<string, string>(),
  genesisAsked: 0, proofsAsked: [] as string[],
  /** What the relays list as storage offers. */
  offers: [] as unknown[],
  /** Set: the relays answer about genesis blocks only once this resolves. */
  genesisWaits: undefined as Promise<void> | undefined,
}));

vi.mock('libp2p', () => ({ createLibp2p: async () => { throw new Error('unused: start() is stubbed'); } }));
vi.mock('../gossipsub-compat.js', () => ({ applyGossipsubCompat: () => {} }));

vi.mock('../p2p/store', async () => {
  const { encodeBlock, decodeBlock } = await import('../../engine/core/block');
  type Row = { hash: string; accountId: string; index: number; block: Uint8Array; seenAt?: number; claimShown?: boolean };
  const decodeSorted = (rows: Row[]) => rows
    .sort((a, b) => a.accountId === b.accountId ? a.index - b.index : (a.accountId < b.accountId ? -1 : 1))
    .map(r => decodeBlock(r.block));
  return {
    NeuronStore: class {
      async open() {}
      getAccountVersionCounter() { return 0; }
      getEngineBlockVersionCounter() { return h.version; }
      async loadAccounts() { return new Map(); }
      async loadChangedAccounts() { return new Map(); }
      putOwnAccount(r: Record<string, unknown>) { return r; }
      async saveEngineBlock(b: Parameters<typeof encodeBlock>[0], seenAt = Date.now()) {
        h.version++;
        const prior = h.rows.get(b.hash) as Row | undefined;
        h.rows.set(b.hash, {
          hash: b.hash, accountId: b.accountId, index: b.index, block: encodeBlock(b),
          ...(b.type === 'receive' ? { seenAt: prior?.seenAt ?? seenAt } : {}), ...(prior?.claimShown ? { claimShown: true } : {}),
        });
      }
      async loadEngineBlockMeta() {
        return new Map([...(h.rows.values() as Iterable<Row>)].filter(r => r.seenAt !== undefined).map(r => [r.hash, { seenAt: r.seenAt, claimShown: r.claimShown }]));
      }
      async markEngineClaimShown(hash: string) { const r = h.rows.get(hash) as Row | undefined; if (r) r.claimShown = true; }
      async loadAllEngineBlocks() { return decodeSorted([...h.rows.values()]); }
      async loadEngineBlocksSince() { return []; }
      async engineBlockBytesAfter() { return []; }
      async loadChainStarts() { return structuredClone([...h.starts.values()]); }
      async saveChainStart(r: { pub: string }) { h.starts.set(r.pub, structuredClone(r)); }
      async deleteChainStart(pub: string) { h.starts.delete(pub); }
      async clearForReset() { h.rows.clear(); h.starts.clear(); }
    },
  };
});

vi.mock('../smoke-store', () => ({
  SmokeStore: class {
    async start() {}
    async stop() {}
    async getSmokeHostname() { return null; }
    addPeerFallback() {}
  },
  setTurnCredentialBases: () => {},
}));

vi.mock('../storage-manager', async () => {
  const { EventEmitter } = await import('../../core/events');
  return {
    StorageManager: class extends EventEmitter {
      setArchiveProbe() {}
      setPresenceTransport() {}
      setGenesisTransport() {}
      async showHumans() {}
      setCalibrationTransport() {} setPayBases() {}
      setHolderListTransport() {} setSeatsTransport() {} setFeeLocker() {} setRelayWord() {}
      async refreshPresence() { return 0; }
      async start() { await h.duringStart?.(); }
      stop() {}
    },
  };
});

vi.mock('../account-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-resolver')>()),
  fetchProviders: async () => h.offers,
  SENDS_NAMED_MAX: 50,
  fetchPendingSends: async () => ({ headIndex: -1, sends: h.pending }),
  fetchProviderGenesis: async (_bases: unknown, _net: string, pubs: string[]) => { h.genesisAsked++; await h.genesisWaits; return [pubs.flatMap(p => h.genesis.get(p) ?? [])]; },
  fetchHeadProof: async (_bases: unknown, _sender: string, hash: string) => { h.proofsAsked.push(hash); return h.proofs.get(hash) ?? null; },
  fetchMintProof: async () => null,
  fetchCheckpointStart: async (_b: unknown, pub: string, _n: string, accept: (s: unknown) => Promise<boolean>) => {
    for (const s of h.startAnswers.get(pub) ?? []) if (await accept(s)) return s;
    return null;
  },
  fetchEarlierBlock: async (_b: unknown, hash: string, _n: string, accept: (e: unknown) => boolean) => [h.earlier.get(hash)].filter(Boolean).find(accept) ?? null,
}));

import { NeuronNode } from '../node';
import { Libp2pNetwork } from '../libp2p-network';
import { topicEngineBlocks } from '../p2p/topics';
import { EngineLedger } from '../../ledger/engine-ledger';
import { MINT } from '../../ledger/engine/types';
import { generateKeyPair, type KeyPair } from '../../engine/core/keys';
import { attestAt, testIdentity, testIdentityPolicy } from '../../engine/core/test-identity';
import { testLedger } from '../../ledger/test-ledger';
import { deriveCommitment } from '../../engine/core/identity';
import { createOpenBlock, createBlock, encodeBlock, type Block } from '../../engine/core/block';
import { blockToBase64, encodeBlockMessage } from '../../engine/core/block-codec';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { buildPacketFromChain } from '../../engine/core/counterparty-proof';
import { buildEarlierBlock } from '../../ledger/engine/checkpoint-start';
import { at, checkpointAt, recallAt, worldLedger, DAY, WORLD_POLICY, YEAR } from '../../ledger/test-world';
import { append, copy, head, open as openChain, pub, receive, send, sub as device, type Chain } from '../../ledger/test-chains';
import { generateKeyPair as appKeyPair } from '../../core/crypto';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { sign } from '../../engine/core/keys';
import { createSubOpenBlock } from '../../engine/core/sub-accounts';
import { inboxSignalPayload } from './ingest';
import { FOREIGN_SHARD_MS } from './interest';

const fakeLibp2p = {
  peerId: { toString: () => '12D3KooWSelf' },
  services: { pubsub: { publish: async () => {}, subscribe: () => {}, unsubscribe: () => {}, addEventListener: () => {}, removeEventListener: () => {} } },
  getConnections: () => [],
  getMultiaddrs: () => [],
  dial: async () => {},
  stop: async () => {},
};

const nodes: NeuronNode[] = [];

beforeEach(() => {
  h.rows.clear(); h.version = 0; h.duringStart = null; h.proofs.clear();
  h.starts.clear(); h.startAnswers.clear(); h.earlier.clear(); h.published = [];
  h.pending = []; h.genesis.clear(); h.genesisAsked = 0; h.proofsAsked = []; h.genesisWaits = undefined; h.offers = [];
  // No sockets, no relay lookups: the transport is "up" and empty.
  vi.spyOn(Libp2pNetwork.prototype, 'start').mockImplementation(async function (this: Libp2pNetwork) {
    this.running = true;
    (this as unknown as { libp2p: unknown }).libp2p = fakeLibp2p;
  });
});

afterEach(async () => {
  for (const n of nodes.splice(0)) await n.stop();
  vi.restoreAllMocks();
});

async function startNode(): Promise<NeuronNode> {
  const node = new NeuronNode('testnet', testIdentityPolicy());
  nodes.push(node);
  await node.start();
  return node;
}

/** Stop `node` and start a fresh one over the same store. */
async function restart(node: NeuronNode): Promise<NeuronNode> {
  await node.stop();
  nodes.splice(nodes.indexOf(node), 1);
  return startNode();
}

const settle = () => new Promise((r) => setTimeout(r, 0));

type Asks = { interest: { ask(pub: string): void } };
/** Deliver `block` the way a peer answers a pull: its account was asked for (interest.ts). */
async function gossip(node: NeuronNode, block: Block): Promise<void> {
  (node as unknown as Asks).interest.ask(block.accountId);
  await hear(node, block);
}

/** Deliver `block` the way a peer's gossip does, asked for or not, through the real handler. */
async function hear(node: NeuronNode, block: Block): Promise<void> {
  const net = node.net as unknown as { handleMessage(topic: string, data: Uint8Array, from?: string): Promise<void> };
  await net.handleMessage(topicEngineBlocks('testnet', block.shard), encodeBlockMessage(0, encodeBlock(block)), '');
  await settle();
}

// ── Fixtures ────────────────────────────────────────────────────────────────

async function opened(l: EngineLedger, name: string): Promise<KeyPair> {
  const k = generateKeyPair();
  const nullifier = `nid-${name}-${k.pub.slice(0, 8)}#0`;
  await l.openAccount(k.pub, k, testIdentity(k.pub, nullifier));
  l.registerAccount({ username: name, pub: k.pub });
  return k;
}

/** A chain the honest source ledger built: alice opens and pays bob twice; bob claims the first. */
async function honestWorld() {
  const src = testLedger();
  const alice = await opened(src, 'alice');
  const bob = await opened(src, 'bob');
  const pay1 = (await src.createSend(alice.pub, bob.pub, 25, alice)).block!;
  const pay2 = (await src.createSend(alice.pub, bob.pub, 5, alice)).block!;
  const recv1 = (await src.createReceive(bob.pub, pay1.hash, bob)).block!;
  return {
    src, alice, bob, pay1, pay2, recv1,
    aliceChain: [...src.getAccountChain(alice.pub)],
    bobChain: [...src.getAccountChain(bob.pub)],
  };
}

/** A send behind an open the ledger refuses (it mints 2 × MINT, unattested). */
function refusedChain(to: string) {
  const mal = generateKeyPair();
  const acc = new AccountAccumulator();
  const badOpen = createOpenBlock({
    accountId: mal.pub, identityCommitment: 'ff'.repeat(32), attestations: [], timestamp: 1000, balance: MINT * 2n,
  }, mal.priv, acc);
  const send = createBlock({
    accountId: mal.pub, index: 1, type: 'send', previousHash: badOpen.hash, shard: badOpen.shard,
    timestamp: 2000, balance: 0n, recipient: to, amount: MINT * 1000n,
  }, mal.priv, acc);
  return { badOpen, send };
}

// ── Adversarial ─────────────────────────────────────────────────────────────

describe('a gossiped block the ledger refused is never re-seated by a restart', () => {
  it('a send behind a refused open: not written, not restored, not claimable', async () => {
    const bob = generateKeyPair();
    const { badOpen, send } = refusedChain(bob.pub);
    const node = await startNode();
    await gossip(node, badOpen);
    await gossip(node, send);
    expect(node.ledger.allBlocks.has(send.hash)).toBe(false);
    expect([...h.rows.keys()]).toEqual([]);

    const after = await restart(node);
    expect(after.ledger.allBlocks.has(send.hash)).toBe(false);
    expect(after.ledger.getUnclaimedForAccount(bob.pub)).toEqual([]);
  });

  it('an orphan send whose chain never arrives: waits in memory only, gone after a restart', async () => {
    // The ledger-side guard (stuck chains are not restored) cannot see this
    // one — with no open in the store the send looks like a proof claim. Only
    // the write path can refuse it.
    const bob = generateKeyPair();
    const { send } = refusedChain(bob.pub);
    const node = await startNode();
    await gossip(node, send);
    expect([...h.rows.keys()]).toEqual([]);

    const after = await restart(node);
    expect(after.ledger.allBlocks.has(send.hash)).toBe(false);
    expect(after.ledger.getUnclaimedForAccount(bob.pub)).toEqual([]);
  });

  it('a refused block stays retryable: a re-broadcast reaches the ledger again', async () => {
    const { badOpen } = refusedChain(generateKeyPair().pub);
    const node = await startNode();
    const seen: string[] = [];
    node.on('engineblock:received', () => seen.push('accepted'));
    const added = vi.spyOn(node.ledger, 'addBlock');
    await gossip(node, badOpen);
    await gossip(node, badOpen);
    expect(added).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([]);
  });
});

// ── Honest flows ────────────────────────────────────────────────────────────

describe('honest blocks still survive a restart', () => {
  it('a chain gossiped child-first and with a gap converges, is written, and replays whole', async () => {
    const w = await honestWorld();
    const [open, pay1, pay2] = w.aliceChain;
    const node = await startNode();
    await gossip(node, pay2!);   // no chain yet: waits
    await gossip(node, open!);
    await gossip(node, pay1!);   // fills the gap: pay2 follows
    expect(node.ledger.getAccountChain(w.alice.pub).map(b => b.hash)).toEqual(w.aliceChain.map(b => b.hash));
    expect(new Set(h.rows.keys())).toEqual(new Set(w.aliceChain.map(b => b.hash)));

    const after = await restart(node);
    expect(after.ledger.getAccountChain(w.alice.pub).map(b => b.hash)).toEqual(w.aliceChain.map(b => b.hash));
    expect(after.ledger.getUnclaimedForAccount(w.bob.pub).map(u => u.sendBlockHash).sort())
      .toEqual([w.pay1.hash, w.pay2.hash].sort());
  });

  it('a receive gossiped before its send converges, and the send is not claimable twice after a restart', async () => {
    const w = await honestWorld();
    const node = await startNode();
    for (const b of w.bobChain) await gossip(node, b);      // bob's receive: source not held yet
    for (const b of w.aliceChain) await gossip(node, b);
    expect(node.ledger.getAccountChain(w.bob.pub)).toHaveLength(w.bobChain.length);
    expect(node.ledger.getUnclaimedForAccount(w.bob.pub).map(u => u.sendBlockHash)).toEqual([w.pay2.hash]);

    const after = await restart(node);
    expect(after.ledger.getAccountBalance(w.bob.pub)).toBe(Number(MINT) + 25);
    expect(after.ledger.getAccountBalance(w.alice.pub)).toBe(Number(MINT) - 30);
    expect(after.ledger.getUnclaimedForAccount(w.bob.pub).map(u => u.sendBlockHash)).toEqual([w.pay2.hash]);
  });

  it('a block gossiped while start() is still running is applied after the replay and written', async () => {
    const w = await honestWorld();
    const [open, pay1] = w.aliceChain;
    // A previous session held alice's open.
    const first = await startNode();
    await gossip(first, open!);
    await first.stop();
    nodes.splice(nodes.indexOf(first), 1);

    // pay1 arrives during start-up — before the node's replay has run.
    const node = new NeuronNode('testnet', testIdentityPolicy());
    nodes.push(node);
    h.duringStart = () => gossip(node, pay1!);
    await node.start();
    h.duringStart = null;
    await settle();
    expect(node.ledger.getAccountHead(w.alice.pub)?.hash).toBe(pay1!.hash);
    expect(h.rows.has(pay1!.hash)).toBe(true);

    const after = await restart(node);
    expect(after.ledger.getAccountHead(w.alice.pub)?.hash).toBe(pay1!.hash);
  });

  it('a send claimed by proof is written and restored after a restart', async () => {
    const w = await honestWorld();
    h.proofs.set(w.pay2.hash, buildPacketFromChain(w.aliceChain, w.pay2.hash));
    const node = await startNode();
    const claims = (node as unknown as { claims: { claimViaProof(r: string, s: string, h: string): Promise<boolean> } }).claims;
    expect(await claims.claimViaProof(w.bob.pub, w.alice.pub, w.pay2.hash)).toBe(true);
    expect(h.rows.has(w.pay2.hash)).toBe(true);

    const after = await restart(node);
    expect(after.ledger.getAccountChain(w.alice.pub)).toHaveLength(0);   // the chain was never held
    expect(after.ledger.getUnclaimedForAccount(w.bob.pub).map(u => u.sendBlockHash)).toEqual([w.pay2.hash]);
  });
});

/** Sign a send at `chain`'s next index — linked unless `previousHash` says otherwise. */
function signSend(chain: readonly Block[], keys: KeyPair, to: string, amount: bigint, previousHash?: string): Block {
  const acc = new AccountAccumulator();
  for (const b of chain) acc.append(b);
  const head = chain[chain.length - 1]!;
  return createBlock({
    accountId: keys.pub, index: head.index + 1, type: 'send', previousHash: previousHash ?? head.hash,
    shard: head.shard, timestamp: Date.now(), balance: head.balance - amount, recipient: to, amount,
  }, keys.priv, acc);
}

describe('what addBlock retained is written only when it is evidence', () => {
  it('a refused stale send (not a fork) is not written by the publish loop nor claimable after a restart', async () => {
    const src = testLedger();
    const mal = await opened(src, 'mallory');
    const bob = generateKeyPair();
    src.registerAccount({ username: 'bob', pub: bob.pub });
    const s1 = (await src.createSend(mal.pub, bob.pub, 1, mal)).block!;
    const [open] = src.getAccountChain(mal.pub);
    // Same index as s1, a previousHash that is not s1's: no double-spend evidence, so no freeze.
    const y = signSend([open!], mal, bob.pub, MINT, 'ab'.repeat(32));
    expect(y.index).toBe(s1.index);

    const node = await startNode();
    for (const b of [open!, s1, y]) await gossip(node, b);
    expect(node.ledger.isEquivocated(mal.pub)).toBe(false);
    await node.publishLocalData(false);              // the 20 s incremental pass
    expect(h.rows.has(y.hash)).toBe(false);

    const after = await restart(node);
    expect(after.ledger.getUnclaimedForAccount(bob.pub).map(u => u.sendBlockHash)).toEqual([s1.hash]);
    expect(after.ledger.allBlocks.has(y.hash)).toBe(false);
  });

  it('a fork sibling is written on arrival, so a restart before any publish still freezes the account', async () => {
    const src = testLedger();
    const mal = await opened(src, 'mallory');
    const alice = generateKeyPair();
    src.registerAccount({ username: 'alice', pub: alice.pub });
    const m1a = (await src.createSend(mal.pub, alice.pub, 5, mal)).block!;
    const [open] = src.getAccountChain(mal.pub);
    const m1b = signSend([open!], mal, alice.pub, 7n);   // same (index, previousHash): a double-spend

    const node = await startNode();
    for (const b of [open!, m1a, m1b]) await gossip(node, b);
    expect(node.ledger.isEquivocated(mal.pub)).toBe(true);
    expect(node.ledger.getUnclaimedForAccount(alice.pub)).toEqual([]);

    const after = await restart(node);                // no publish pass ran
    expect(after.ledger.isEquivocated(mal.pub)).toBe(true);
    expect(after.ledger.getUnclaimedForAccount(alice.pub)).toEqual([]);
  });
});

describe('a reset during start-up drops what was gossiped before it', () => {
  it('a block buffered before the replay is not ingested after a reset lands in that window', async () => {
    const w = await honestWorld();
    const node = new NeuronNode('testnet', testIdentityPolicy());
    nodes.push(node);
    const net = node.net as unknown as { applyReset(g: number): Promise<void>; emit(ev: string, d: unknown): void };
    h.duringStart = async () => {
      await gossip(node, w.aliceChain[0]!);          // generation-0 block, buffered
      await net.applyReset(1);                       // what every reset path runs …
      net.emit('generation:changed', true);          // … then announces
    };
    await node.start();
    h.duringStart = null;
    await settle();
    expect(node.ledger.allBlocks.has(w.aliceChain[0]!.hash)).toBe(false);
    expect([...h.rows.keys()]).toEqual([]);
  });

  it('a reset after start empties the orphan queue', async () => {
    const w = await honestWorld();
    const node = await startNode();
    await gossip(node, w.pay1);                      // no open held: waits as an orphan
    const pending = (node as unknown as { pendingEngineBlocks: { blockCount: number } });
    expect(pending.pendingEngineBlocks.blockCount).toBe(1);
    const net = node.net as unknown as { applyReset(g: number): Promise<void>; emit(ev: string, d: unknown): void };
    await net.applyReset(1);
    net.emit('generation:changed', true);
    expect(pending.pendingEngineBlocks.blockCount).toBe(0);
  });
});

describe('T2 at gossip ingest: a future-dated block waits, unjudged and unstored (D1)', () => {
  const release = (n: NeuronNode) => (n as unknown as { releaseDeferredBlocks(): Promise<void> }).releaseDeferredBlocks();
  afterEach(() => { vi.useRealTimers(); });

  it('an author 10 min ahead: deferred at first sight, then accepted and written once due', async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ now: t0 + 10 * 60_000, toFake: ['Date'] });
    const w = await honestWorld();                   // authored on a clock 10 min ahead
    vi.setSystemTime(t0);
    const node = await startNode();
    const added = vi.spyOn(node.ledger, 'addBlock');
    for (const b of w.aliceChain) await gossip(node, b);
    await gossip(node, w.aliceChain[0]!);            // a re-broadcast while it waits
    expect(added).not.toHaveBeenCalled();
    expect([...h.rows.keys()]).toEqual([]);

    await release(node);                             // not due yet
    expect(added).not.toHaveBeenCalled();
    vi.setSystemTime(t0 + 5 * 60_000);               // block time − skew: due
    await release(node);
    expect(added).toHaveBeenCalledTimes(w.aliceChain.length);
    expect(node.ledger.getAccountChain(w.alice.pub).map(b => b.hash)).toEqual(w.aliceChain.map(b => b.hash));
    expect(new Set(h.rows.keys())).toEqual(new Set(w.aliceChain.map(b => b.hash)));
  });

  it('never on replay: a stored chain survives a restart whose clock now reads it as far-future', async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ now: t0 + 4 * 60_000, toFake: ['Date'] });
    const w = await honestWorld();                   // 4 min ahead: admissible
    vi.setSystemTime(t0);
    const node = await startNode();
    for (const b of w.aliceChain) await gossip(node, b);
    expect(node.ledger.getAccountChain(w.alice.pub)).toHaveLength(w.aliceChain.length);

    vi.setSystemTime(t0 - 3_600_000);                // the clock steps back an hour
    const after = await restart(node);
    expect(after.ledger.getAccountChain(w.alice.pub).map(b => b.hash)).toEqual(w.aliceChain.map(b => b.hash));
  });
});

describe('D31: a followed chain is held from its checkpoint', () => {
  type Inner = { startChain(pub: string, sendHash?: string): Promise<void> };
  const follow = (n: NeuronNode, c: Chain, send?: string) => (n as unknown as Inner).startChain(pub(c), send);
  const chainOf = (n: NeuronNode, c: Chain) => n.ledger.getAccountChain(pub(c)).map(b => b.index);

  /** Alice pays bob twice, checkpoints after 13 months, pays again, and recalls the first payment. */
  function world() {
    const v = worldLedger(), t0 = Date.now() - 3 * YEAR;
    const alice = openChain(t0), bob = openChain(t0);
    const add = (b: Block) => { const r = v.addBlock(b); if (!r.success) throw new Error(`${b.type}: ${r.error}`); return b; };
    add(head(alice)); add(head(bob));
    const pay = (days: number, amount: bigint) => add(at(alice, t0 + days * DAY, { type: 'send', recipient: pub(bob), amount }, -amount));
    const old1 = pay(10, 100n), old2 = pay(20, 200n);
    add(at(alice, t0 + 30 * DAY, { type: 'update', updates: { username: 'alice' } }));
    const cp = add(checkpointAt(alice, v, t0 + 400 * DAY));
    const later = pay(410, 300n), recall = add(recallAt(alice, old1, t0 + 420 * DAY));
    h.startAnswers.set(pub(alice), [v.checkpointStart(pub(alice))]);
    for (const b of [old1, old2]) h.earlier.set(b.hash, buildEarlierBlock(alice.blocks, b.index, WORLD_POLICY.periodMs));
    return { v, alice, bob, old1, old2, cp, later, recall };
  }
  async function node(own?: Chain): Promise<NeuronNode> {
    const n = new NeuronNode('testnet', testIdentityPolicy());
    n.ledger.setCheckpointPolicy(WORLD_POLICY);
    n.ledger.claimEvidenceRequired = false;
    if (own) n.localKeys.set(pub(own), { pub: pub(own), priv: '' } as never);
    nodes.push(n);
    vi.spyOn(n.net, 'publishEngineBlock').mockImplementation(b => { h.published.push(b.hash); });
    await n.start();
    return n;
  }
  const again = async (n: NeuronNode, own?: Chain) => { await n.stop(); nodes.splice(nodes.indexOf(n), 1); return node(own); };

  it('takes the later blocks, fetches the older send one of them names, and survives a restart', async () => {
    const w = world();
    let n = await node();
    await gossip(n, w.later);                       // before the start: waits for its parent
    await follow(n, w.alice, w.old2.hash);          // pulled for a payment older than the checkpoint
    expect(n.ledger.allBlocks.has(w.later.hash)).toBe(true);
    expect(n.ledger.allBlocks.has(w.old1.hash)).toBe(false);
    await gossip(n, w.recall);                      // names old1, never shown here
    const same = (l: EngineLedger) => {
      for (const c of [w.alice, w.bob]) expect(l.getAccountBalance(pub(c))).toBe(w.v.getAccountBalance(pub(c)));
      expect(l.getAccountHead(pub(w.alice))?.hash).toBe(w.recall.hash);
      expect(l.checkpointStatement(pub(w.alice))).toEqual(w.v.checkpointStatement(pub(w.alice)));
      expect(l.getUnclaimedForAccount(pub(w.bob)).map(u => u.sendBlockHash).sort()).toEqual([w.old2.hash, w.later.hash].sort());
    };
    for (const b of w.bob.blocks) await gossip(n, b);
    same(n.ledger);

    // Peers get only what links; the prefix is in its own store.
    await n.publishLocalData(true);
    expect(new Set(h.published)).toEqual(new Set([w.later, w.recall, ...w.bob.blocks].map(b => b.hash)));
    expect(new Set(h.rows.keys())).toEqual(new Set(h.published));

    h.startAnswers.clear(); h.earlier.clear();      // no relay from here on
    n = await again(n);
    same(n.ledger);
    expect(h.starts.size).toBe(1);
  });

  it('never for an account whose key is here: a stored start is dropped and the history asked for from the open', async () => {
    const w = world();
    let n = await node(w.alice);
    await follow(n, w.alice);
    expect(chainOf(n, w.alice)).toEqual([]);

    n = await again(n);
    await follow(n, w.alice);
    expect(h.starts.size).toBe(1);
    n = await again(n, w.alice);
    expect(h.starts.size).toBe(0);
    for (const b of w.alice.blocks) await gossip(n, b);
    expect(chainOf(n, w.alice)).toEqual(w.alice.blocks.map(b => b.index));
  });

  it('a relay answering with another account, or a doctored start, starts nothing', async () => {
    const w = world();
    const good = h.startAnswers.get(pub(w.alice))![0] as { state: string; parent: Block };
    h.startAnswers.set(pub(w.bob), [good]);
    h.startAnswers.set(pub(w.alice), [{ ...good, state: 'ff' + good.state.slice(2) }, { ...good, parent: w.old1 }]);
    const n = await node();
    await follow(n, w.bob); await follow(n, w.alice);
    expect([chainOf(n, w.alice), chainOf(n, w.bob), h.starts.size]).toEqual([[], [], 0]);
    // Then the honest answer behind a bad one is taken.
    h.startAnswers.set(pub(w.alice), [...h.startAnswers.get(pub(w.alice))!, good]);
    await follow(n, w.alice);
    expect(chainOf(n, w.alice)).toContain(w.cp.index);
  });

  it('a payment proven before the chain was started is still on offer after a restart', async () => {
    const w = world();
    let n = await node();
    h.proofs.set(w.old2.hash, buildPacketFromChain(w.alice.blocks, w.old2.hash));
    const claims = (x: NeuronNode) => (x as unknown as { claims: { claimViaProof(r: string, s: string, h: string): Promise<boolean> } }).claims;
    expect(await claims(n).claimViaProof(pub(w.bob), pub(w.alice), w.old2.hash)).toBe(true);
    await follow(n, w.alice);
    h.earlier.clear();
    n = await again(n);
    expect(chainOf(n, w.alice)).toContain(w.cp.index);
    expect(n.ledger.getUnclaimedForAccount(pub(w.bob)).map(u => u.sendBlockHash)).toEqual([w.old2.hash]);
  });

  it('a stored start that no longer verifies is dropped, not loaded', async () => {
    const w = world();
    let n = await node();
    await follow(n, w.alice);
    const row = h.starts.get(pub(w.alice)) as { state: string };
    row.state = 'ff' + row.state.slice(2);
    n = await again(n);
    expect([h.starts.size, chainOf(n, w.alice).length]).toEqual([0, 0]);
  });
});

describe('a client holds its own chains and those it dealt with, not what its shard carries', () => {
  type Inner = {
    engineResyncAccount(pub: string, sendHash?: string): void;
    claims: { checkPendingInbound(pub: string): Promise<void>; sweepUnclaimedReceives(): Promise<void>; claimViaProof(r: string, s: string, h: string): Promise<boolean> };
    startChain(pub: string): Promise<void>;
  };
  const inner = (n: NeuronNode) => n as unknown as Inner;
  const rows = () => new Set(h.rows.keys());
  const hashes = (...cs: Chain[]) => new Set(cs.flatMap(c => c.blocks).map(b => b.hash));
  const settled = async () => { for (let i = 0; i < 8; i++) await settle(); };

  /** A node with an opened account of its own, its key as the wallet hands it over. */
  async function me() {
    const app = await appKeyPair(), keys = engineKeysFromAppPrivate(app.priv), acc = new AccountAccumulator();
    const c = deriveCommitment(`nid-${keys.pub.slice(0, 10)}#0`, keys.pub), ts = Date.now() - DAY;
    const own: Chain = { keys: { pub: keys.pub, priv: keys.priv } as KeyPair, acc, blocks: [] };
    own.blocks.push(createOpenBlock({ accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, ts), timestamp: ts, balance: MINT }, keys.priv, acc));
    const node = new NeuronNode('testnet', testIdentityPolicy());
    nodes.push(node);
    node.localKeys.set(keys.pub, app);
    await node.start();
    await hear(node, own.blocks[0]!);
    expect(node.ledger.getAccountHead(keys.pub)?.index).toBe(0);
    return { node, own, app };
  }
  const nothingOf = (n: NeuronNode, c: Chain) => {
    expect(n.ledger.getAccountHead(pub(c))).toBeNull();
    for (const b of c.blocks) { expect(n.ledger.allBlocks.has(b.hash)).toBe(false); expect(h.rows.has(b.hash)).toBe(false); }
  };

  it('a stranger\'s whole valid chain: not held, stored, sent on or replayed', async () => {
    const { node, own } = await me(), stranger = openChain(), other = openChain();
    send(stranger, other, 5n);
    const sent = vi.spyOn(node.net, 'publishEngineBlock');
    for (const b of stranger.blocks) await hear(node, b);
    await node.publishLocalData(false); await node.publishLocalData(true); await node.publishLocalData(false);
    nothingOf(node, stranger);
    expect(new Set(sent.mock.calls.map(c => c[0].hash))).toEqual(hashes(own));
    nothingOf(await restart(node), stranger);
  });

  it('a block refused as a stranger\'s is taken when its chain is pulled', async () => {
    const { node } = await me(), c = openChain();
    await hear(node, head(c));
    nothingOf(node, c);
    await gossip(node, head(c));
    expect(node.ledger.getAccountHead(pub(c))?.hash).toBe(head(c).hash);
  });

  it('first blocks signed by made-up mains, and one naming ours on a forged delegation: nothing held, the ledger hardly asked', async () => {
    const { node, own } = await me(), judged = vi.spyOn(node.ledger, 'addBlock');
    for (let i = 0; i < 50; i++) await hear(node, head(device(openChain())));
    expect(judged).not.toHaveBeenCalled();
    const k = generateKeyPair(), { hash: _h, signature: _s, accumulatorRoot: _r, ...fields } = head(device(openChain()));
    const forged = createBlock({ ...fields, accountId: k.pub, parent: pub(own) }, k.priv, new AccountAccumulator());
    await hear(node, forged);
    expect([judged.mock.calls.length, node.ledger.getAccountHead(k.pub)]).toEqual([1, null]);
    expect(rows()).toEqual(hashes(own));
  });

  it('a payment of a key nobody attested, its first block signed by an invented main: pulled, and still nothing is held', async () => {
    const { node, own } = await me(), invented = openChain(), d = device(invented);
    const lone = send(d, own, 0n);
    h.pending = [{ sender: pub(d), blockHash: lone.hash, shard: lone.shard, type: 'send' }];
    await hear(node, lone);
    await inner(node).claims.checkPendingInbound(pub(own));   // the minute's check pulls the chain
    await settled();
    h.genesisAsked = 0;
    for (let i = 0; i < 20; i++) for (const b of d.blocks) await hear(node, b);
    await settled();
    expect(h.genesisAsked).toBeGreaterThan(0);
    expect(h.genesisAsked).toBeLessThanOrEqual(3);           // its key signs as many first blocks as it likes
    nothingOf(node, d);
    // The same over a main that is itself somebody's device, and a main whose open the relay answers with another's.
    h.genesis.set(pub(invented), blockToBase64(head(device(openChain()))));
    await gossip(node, head(d));
    h.genesis.set(pub(invented), blockToBase64(head(openChain())));
    await gossip(node, head(d));
    await settled();
    nothingOf(node, d);
    h.pending = [];
    const after = await restart(node);
    nothingOf(after, d);
    expect(rows()).toEqual(hashes(own));
  });

  it('a payment from a real device is claimed: its main\'s attested open is shown', async () => {
    const { node, own } = await me(), main = openChain(), d = device(main);
    const given = send(own, d, 5n);
    await hear(node, given);
    receive(d, given);
    const pay = send(d, own, 5n);
    h.genesis.set(pub(main), blockToBase64(head(main)));
    h.pending = [{ sender: pub(d), blockHash: pay.hash, shard: pay.shard, type: 'send' }];
    await inner(node).claims.checkPendingInbound(pub(own));
    for (const b of [...d.blocks].reverse()) await hear(node, b);   // as holders answer, in any order
    await settled();
    expect(node.ledger.getAccountHead(pub(d))?.hash).toBe(pay.hash);
    await inner(node).claims.sweepUnclaimedReceives();
    await swept(node, own);
    expect(node.ledger.getAccountHead(pub(own))).toMatchObject({ type: 'receive', sourceHash: pay.hash });
    expect([node.ledger.getAccountHead(pub(main)), h.genesisAsked]).toEqual([null, 1]);   // asked about, not held
  });

  it('no more devices of one person than relays archive', async () => {
    const { node } = await me(), main = openChain();
    h.genesis.set(pub(main), blockToBase64(head(main)));
    for (let i = 0; i < 20; i++) await gossip(node, head(device(main, `d${i}`)));
    await settled();
    expect(node.ledger.subAccountsOf(pub(main))).toHaveLength(16);
  });

  it('nor when they wait: first blocks dated ahead, or many at once beside a held main', async () => {
    const { node } = await me(), later = openChain(), at = Date.now() + 10 * 60_000;
    h.genesis.set(pub(later), blockToBase64(head(later)));
    for (let i = 0; i < 40; i++) await gossip(node, head(device(later, `d${i}`, at)));
    await settled();
    expect(node.ledger.subAccountsOf(pub(later))).toHaveLength(0);
    vi.useFakeTimers({ now: at, toFake: ['Date'] });
    try { await (node as unknown as { releaseDeferredBlocks(): Promise<void> }).releaseDeferredBlocks(); } finally { vi.useRealTimers(); }
    expect(node.ledger.subAccountsOf(pub(later))).toHaveLength(16);

    const held = openChain();
    await gossip(node, head(held));
    await Promise.all(Array.from({ length: 40 }, (_, i) => gossip(node, head(device(held, `d${i}`)))));
    await settled();
    expect(node.ledger.subAccountsOf(pub(held))).toHaveLength(16);
  });

  it('nor by starts at a checkpoint that were all asked for at once', async () => {
    const t0 = Date.now() - 3 * YEAR, main = openChain(t0), ds = Array.from({ length: 18 }, (_, i) => device(main, `d${i}`, t0 + DAY + i));
    for (const d of ds) {
      const v = worldLedger();
      for (const b of [...main.blocks, ...d.blocks]) expect(v.addBlock(b).success).toBe(true);
      expect(v.addBlock(checkpointAt(d, v, t0 + 400 * DAY)).success).toBe(true);
      h.startAnswers.set(pub(d), [v.checkpointStart(pub(d))]);
    }
    h.genesis.set(pub(main), blockToBase64(head(main)));
    const node = await startNode();
    node.ledger.setCheckpointPolicy(WORLD_POLICY);
    await Promise.all(ds.map(d => inner(node).startChain(pub(d))));
    expect([node.ledger.subAccountsOf(pub(main)).length, h.starts.size]).toEqual([16, 16]);
  });

  it('a reset or a stop while the relays are asked who is behind a device: its block is dropped, gossiped or as a start', async () => {
    const t0 = Date.now() - 3 * YEAR, v = worldLedger(), main = openChain(t0), d = device(main, 'home', t0 + DAY), other = device(main, 'car', t0 + DAY);
    for (const b of [...main.blocks, ...d.blocks]) expect(v.addBlock(b).success).toBe(true);
    expect(v.addBlock(checkpointAt(d, v, t0 + 400 * DAY)).success).toBe(true);
    h.startAnswers.set(pub(d), [v.checkpointStart(pub(d))]);
    h.genesis.set(pub(main), blockToBase64(head(main)));
    for (const end of ['reset', 'stop'] as const) {
      let answer = () => {};
      h.genesisWaits = new Promise(r => { answer = r; });
      const { node } = await me();
      node.ledger.setCheckpointPolicy(WORLD_POLICY);
      await gossip(node, head(other));
      const starting = end === 'reset' ? inner(node).startChain(pub(d)) : undefined;   // after a stop its row is still this network's
      await settled();
      h.rows.clear();
      if (end === 'reset') node.net.emit('generation:changed', true); else await node.stop();
      answer();
      await starting; await settled();
      expect([node.ledger.getAccountHead(pub(other)), node.ledger.getAccountHead(pub(d)), h.rows.size, h.starts.size]).toEqual([null, null, 0, 0]);
    }
  });

  it('a device\'s chain is not started at a checkpoint either before its main is shown', async () => {
    const t0 = Date.now() - 3 * YEAR, v = worldLedger(), main = openChain(t0), d = device(main, 'home', t0 + DAY);
    for (const b of [...main.blocks, ...d.blocks]) expect(v.addBlock(b).success).toBe(true);
    const cp = checkpointAt(d, v, t0 + 400 * DAY);
    expect(v.addBlock(cp).success).toBe(true);
    h.startAnswers.set(pub(d), [v.checkpointStart(pub(d))]);
    const node = await startNode();
    node.ledger.setCheckpointPolicy(WORLD_POLICY);
    await inner(node).startChain(pub(d));
    expect([node.ledger.getAccountHead(pub(d)), h.starts.size]).toEqual([null, 0]);
    h.genesis.set(pub(main), blockToBase64(head(main)));
    await inner(node).startChain(pub(d));
    expect(node.ledger.getAccountHead(pub(d))?.hash).toBe(cp.hash);
  });

  it('a payment from an attested sender needs no relay: a peer that answers the pull is enough', async () => {
    const { node, own } = await me(), c = openChain(), pay = send(c, own, 7n);
    inner(node).engineResyncAccount(pub(c), pay.hash);
    for (const b of c.blocks) await hear(node, b);
    expect(node.ledger.getUnclaimedForAccount(pub(own)).map(u => u.sendBlockHash)).toEqual([pay.hash]);
    expect(h.genesisAsked).toBe(0);
  });

  it('the inbox signal lost, the send heard on the shard wakes one claim; the signal then still says so, and there is one receive', async () => {
    const { node, own } = await me(), c = openChain(), pay = send(c, own, 7n);
    h.proofs.set(pay.hash, buildPacketFromChain(c.blocks, pay.hash));
    const signals: unknown[] = [];
    node.on('inbox:signal', s => signals.push(s));
    await hear(node, pay); await hear(node, pay); await settled();
    expect(h.proofsAsked).toEqual([pay.hash]);
    expect(node.ledger.getAccountHead(pub(c))).toBeNull();   // the chain itself is not followed for it
    const payload = inboxSignalPayload(pay.hash, pub(c), pub(own), 7);
    node.net.emit('inbox:signal', { sender: pub(c), blockHash: pay.hash, amount: 7, signature: sign(payload, c.keys.priv) });
    await settled();
    expect([signals.length, h.proofsAsked.length]).toEqual([1, 1]);

    // Within the challenge window the sweep writes nothing; after it, one receive.
    const t = Date.now(), sweep = () => inner(node).claims.sweepUnclaimedReceives();
    vi.useFakeTimers({ now: t + 1_000, toFake: ['Date'] });
    try {
      await sweep();
      expect(node.ledger.getAccountHead(pub(own))?.index).toBe(0);
      vi.setSystemTime(t + 5_001);
      await sweep(); await sweep();
    } finally { vi.useRealTimers(); }
    expect(node.ledger.getAccountChain(pub(own)).slice(1).map(b => b.sourceHash)).toEqual([pay.hash]);
  });

  it('a wake-up whose proof fails pulls the chain, and the very block that woke it is then taken', async () => {
    const { node, own } = await me(), c = openChain(), pay = send(c, own, 7n);
    await hear(node, pay); await settled();
    for (const b of c.blocks) await hear(node, b);
    expect(node.ledger.getAccountHead(pub(c))?.hash).toBe(pay.hash);
  });

  it('a flood of sends to us starts four claims at once, and one with a broken signature none', async () => {
    const { node, own } = await me(), bad = { ...send(openChain(), own, 1n) };
    bad.signature = head(own).signature;
    await hear(node, bad);
    expect(h.proofsAsked).toEqual([]);
    const claim = vi.spyOn(inner(node).claims, 'claimViaProof').mockImplementation(() => new Promise(() => {}));
    for (let i = 0; i < 12; i++) await hear(node, send(openChain(), own, 1n));
    expect(claim).toHaveBeenCalledTimes(4);
  });

  it('an inbox signal nobody signed pulls nothing', async () => {
    const { node } = await me(), pulled = vi.spyOn(node as unknown as Inner, 'engineResyncAccount');
    node.net.emit('inbox:signal', { sender: pub(openChain()), blockHash: 'ab'.repeat(32), amount: 1, signature: '' });
    await settled();
    expect([h.proofsAsked, pulled.mock.calls]).toEqual([[], []]);
  });

  it('what others published is not sent again by the 20 s pass, a proven send included; a new peer is offered it all', async () => {
    const { node, own } = await me(), c = openChain(), payer = openChain(), pay = send(payer, own, 7n);
    send(c, openChain(), 1n);
    h.proofs.set(pay.hash, buildPacketFromChain(payer.blocks, pay.hash));
    for (const b of c.blocks) await gossip(node, b);
    expect(await inner(node).claims.claimViaProof(pub(own), pub(payer), pay.hash)).toBe(true);
    const sent = vi.spyOn(node.net, 'publishEngineBlock');
    await node.publishLocalData(false);
    expect(sent).not.toHaveBeenCalled();
    await node.publishLocalData(true);
    expect(new Set(sent.mock.calls.map(x => x[0].hash))).toEqual(new Set([...hashes(own, c), pay.hash]));
  });

  it('a block that could not be saved is left to the 20 s pass, which saves as it sends', async () => {
    const { node } = await me(), c = openChain();
    // The browser's own store, over a database that is full once.
    const { NeuronStore } = await vi.importActual<typeof import('../p2p/store')>('../p2p/store');
    const store = new NeuronStore('testnet');
    let full = true;
    store.db = { put: async (_: string, r: { hash: string; accountId: string; index: number; block: Uint8Array }) => { if (full) { full = false; throw new Error('QuotaExceededError'); } h.rows.set(r.hash, r); } } as never;
    (node.net as unknown as { store: { saveEngineBlock: unknown } }).store.saveEngineBlock = store.saveEngineBlock.bind(store);
    await gossip(node, head(c));
    expect(h.rows.has(head(c).hash)).toBe(false);
    await node.publishLocalData(false);
    await settled();
    expect(h.rows.has(head(c).hash)).toBe(true);
  });

  type Shards = { subscribedEngineShards: Set<number>; watchedEngineShards: Map<number, number>; sweepEngineShards(now: number): void };
  it('free keys make us hear their shards for a while only; our own and our devices\' stay', async () => {
    const { node, own } = await me(), net = node.net as unknown as Shards, phone = device(own), payer = openChain(), pay = send(payer, own, 7n);
    await hear(node, head(phone));
    inner(node).engineResyncAccount(pub(phone));
    h.proofs.set(pay.hash, buildPacketFromChain(payer.blocks, pay.hash));
    expect(await inner(node).claims.claimViaProof(pub(own), pub(payer), pay.hash)).toBe(true);
    const ours = new Set([own, phone].map(c => node.ledger.getShardOf(pub(c)))), others = [payer];
    for (let i = 0; i < 30; i++) {
      const k = openChain(), hash = `${i}`.padStart(64, '0');
      others.push(k);
      node.net.emit('inbox:signal', { sender: pub(k), blockHash: hash, amount: 1, signature: sign(inboxSignalPayload(hash, pub(k), pub(own), 1), k.keys.priv) });
    }
    await settled();
    expect(net.subscribedEngineShards).toEqual(ours);
    expect(new Set(net.watchedEngineShards.keys())).toEqual(new Set(others.map(c => node.ledger.getShardOf(pub(c))).filter(s => !ours.has(s))));
    net.sweepEngineShards(Date.now() + FOREIGN_SHARD_MS);
    expect([net.watchedEngineShards.size, net.subscribedEngineShards]).toEqual([0, ours]);
  });

  /** A payer whose chain was pulled once and has one block since that we did not hear, then pays us; the relays prove the payment. */
  async function returning() {
    const { node, own, app } = await me(), payer = openChain(), friend = openChain();
    await gossip(node, head(payer));
    const missed = receive(payer, send(friend, payer, 5n)), before = copy(payer), pay = send(payer, own, 7n);
    h.proofs.set(pay.hash, buildPacketFromChain(payer.blocks, pay.hash));
    const signal = () => node.net.emit('inbox:signal', {
      sender: pub(payer), blockHash: pay.hash, amount: 7, signature: sign(inboxSignalPayload(pay.hash, pub(payer), pub(own), 7), payer.keys.priv),
    });
    const pulls = vi.spyOn(node.net, 'requestEngineDelta').mockImplementation(() => {});
    return { node, own, app, payer, missed, before, pay, signal, pulls };
  }
  /** What the 20 s sweep writes once every challenge window is over. */
  async function swept(node: NeuronNode, own: Chain): Promise<(string | undefined)[]> {
    vi.useFakeTimers({ now: Date.now() + 5_001, toFake: ['Date'] });
    try { await inner(node).claims.sweepUnclaimedReceives(); } finally { vi.useRealTimers(); }
    return node.ledger.getAccountChain(pub(own)).slice(1).map(b => b.sourceHash);
  }

  it.each(['the inbox signal', 'the minute\'s check'])('a returning payer who pays twice with one block is caught: its chain, held but behind, is pulled when the payment is taken by proof (%s)', async (door) => {
    const { node, own, payer, missed, before, pay, signal, pulls } = await returning();
    if (door === 'the inbox signal') signal();
    else {
      h.pending = [{ sender: pub(payer), blockHash: pay.hash, shard: pay.shard, type: 'send' }];
      await inner(node).claims.checkPendingInbound(pub(own));
    }
    await settled();
    expect(node.ledger.getUnclaimedForAccount(pub(own)).map(u => u.sendBlockHash)).toEqual([pay.hash]);
    await hear(node, send(before, openChain(), 9n));          // in the same place as the payment
    expect(pulls.mock.calls[0]).toEqual([pub(payer), 0, node.ledger.getShardOf(pub(payer))]);
    for (const b of [missed, pay]) await hear(node, b);       // a holder answers
    expect(node.ledger.isEquivocated(pub(payer))).toBe(true);
    expect(await swept(node, own)).toEqual([]);
  });

  it('a payment taken by proof and then sent on to a new peer is still taken from the pull: the payer is caught, and an honest one\'s chain has no hole', async () => {
    for (const honest of [false, true]) {
      const { node, payer, missed, before, pay, signal } = await returning();
      signal(); await settled();
      await node.publishLocalData(true);
      if (!honest) await hear(node, send(before, openChain(), 9n));
      for (const b of [missed, pay]) await hear(node, b);
      await settled();
      expect([node.ledger.isEquivocated(pub(payer)), node.ledger.getAccountHead(pub(payer))?.hash === pay.hash]).toEqual([!honest, honest]);
    }
  });

  it('an honest returning payer\'s payment does not wait for that pull, answered or not, and stays credited after a restart', async () => {
    for (const answered of [false, true]) {
      const { node, own, app, payer, missed, pay, signal } = await returning();
      signal(); await settled();
      if (answered) for (const b of [missed, pay]) await hear(node, b);
      expect(node.ledger.getAccountHead(pub(payer))?.index).toBe(answered ? 2 : 0);
      expect(await swept(node, own)).toEqual([pay.hash]);
      for (const n of [node, await restart(node)]) {
        n.localKeys.set(pub(own), app);
        expect([n.ledger.getAccountBalance(pub(own)), n.ledger.getPendingCredit(pub(own))]).toEqual([Number(MINT) + 7, 0]);
      }
    }
  });

  it('a payment of a held chain heard on its shard, with the watch about to end, renews it; one to somebody else does not', async () => {
    const { node, own } = await me(), net = node.net as unknown as Shards, payer = openChain(), shard = node.ledger.getShardOf(pub(payer));
    await gossip(node, head(payer));
    const until = Date.now() + 1_000;
    net.watchedEngineShards.set(shard, until);
    await hear(node, send(payer, openChain(), 1n));
    expect(net.watchedEngineShards.get(shard)).toBe(until);
    const now = Date.now();
    await hear(node, send(payer, own, 7n));
    net.sweepEngineShards(until);
    expect(net.watchedEngineShards.get(shard)).toBeGreaterThanOrEqual(now + FOREIGN_SHARD_MS);
  });

  it('the sweep that comes just after a payment heard on a held chain claims nothing: a second block in its place still stops it', async () => {
    const { node, own } = await me(), payer = openChain(), nobody = openChain();
    await gossip(node, head(payer));
    const before = copy(payer);
    await hear(node, send(payer, own, 7n));
    expect(node.ledger.getUnclaimedForAccount(pub(own))).toHaveLength(1);
    await inner(node).claims.sweepUnclaimedReceives();
    expect(node.ledger.getAccountHead(pub(own))?.index).toBe(0);
    await hear(node, send(before, nobody, 9n));
    expect(node.ledger.isEquivocated(pub(payer))).toBe(true);
    expect(await swept(node, own)).toEqual([]);
  });

  it('closed within the window: after the restart the payer is heard and its chain pulled again before the payment is claimed', async () => {
    for (const honest of [false, true]) {
      const { node, own, app, payer, missed, before, pay, signal } = await returning();
      signal(); await settled();
      await node.stop();
      const again = new NeuronNode('testnet', testIdentityPolicy()), timers: [() => void, number][] = [], shard = again.ledger.getShardOf(pub(payer));
      nodes.push(again);
      again.localKeys.set(pub(own), app);
      (again as unknown as { later(fn: () => void, ms: number): void }).later = (fn, ms) => { timers.push([fn, ms]); };
      const pulls = vi.spyOn(again.net, 'requestEngineDelta').mockImplementation(() => {});
      await again.start();
      expect(again.ledger.getUnclaimedForAccount(pub(own)).map(u => u.sendBlockHash)).toEqual([pay.hash]);
      for (const [fn] of timers.splice(0).filter(t => t[1] <= 6_000)) fn();
      await settled();
      expect(pulls.mock.calls.filter(c => c[0] === pub(payer))).toEqual([[pub(payer), 0, shard]]);
      expect([...(again.net as unknown as Shards).watchedEngineShards.keys(), ...(again.net as unknown as Shards).subscribedEngineShards]).toContain(shard);
      expect(again.ledger.getAccountHead(pub(own))?.index).toBe(0);
      expect(timers.some(t => t[1] === 5_000)).toBe(true);      // not left to the 20 s sweep
      if (!honest) {
        await hear(again, send(before, openChain(), 9n));
        for (const b of [missed, pay]) await hear(again, b);    // a holder answers
        await settled();
      }
      expect(await swept(again, own)).toEqual(honest ? [pay.hash] : []);
      expect(again.ledger.isEquivocated(pub(payer))).toBe(!honest);
      h.rows.clear(); h.pending = [];
    }
  });

  it('a held chain left behind is pulled when a relay lists a newer offer of space of its account, or that it was withdrawn', async () => {
    const { node } = await me(), c = openChain(), stranger = openChain(), asked = vi.spyOn(node.net, 'requestEngineDelta');
    const offer = append(c, { type: 'storage-register', storage: { deviceId: 'd', capacityGB: 5 } });
    for (const b of c.blocks) await gossip(node, b);
    const providers = () => node.ledger.providerLedger.get(pub(c))?.capacityGB;
    expect(providers()).toBe(5);
    asked.mockClear();
    const gone = append(c, { type: 'storage-deregister' });
    h.offers = [offer, { ...gone, signature: offer.signature }, head(stranger)];   // known already, not signed, not held
    await node.refreshStorageProviders(); await settled();
    expect(asked).not.toHaveBeenCalled();
    h.offers = [offer, gone];
    await node.refreshStorageProviders(); await settled();
    expect(asked.mock.calls).toEqual([[pub(c), offer.index, node.ledger.getShardOf(pub(c))]]);
    await hear(node, gone);                                     // the holder answers
    expect(providers()).toBeUndefined();
  });

  it('a payment made while the store takes nothing is sent, and does not look failed', async () => {
    const { node, own } = await me(), sent = vi.spyOn(fakeLibp2p.services.pubsub, 'publish');
    // Not a mock: a mock handles its own rejections, and hides one that nothing catches.
    (node.net as unknown as { store: { saveEngineBlock(): Promise<void> } }).store.saveEngineBlock = async () => { throw new Error('quota'); };
    const pay = send(own, openChain(), 3n);
    expect(await node.submitBlock(pay)).toEqual({ success: true });
    await settled();                                          // an uncaught rejection fails the run
    expect((sent.mock.calls as unknown[][]).map(c => c[0])).toContain(topicEngineBlocks('testnet', pay.shard));
  });

  it('another device with our key, and our own new device, are heard without being asked for', async () => {
    const { node, own } = await me();
    const there = append(copy(own), { type: 'update', updates: { username: 'luci' } });
    const d = createSubOpenBlock({ network: 'testnet', child: generateKeyPair(), parent: own.keys, label: 'phone', timestamp: Date.now() }, new AccountAccumulator());
    await hear(node, there); await hear(node, d);
    expect([node.ledger.getAccountHead(pub(own))?.hash, node.ledger.subParentOf(d.accountId)]).toEqual([there.hash, pub(own)]);
    expect([h.rows.has(there.hash), h.rows.has(d.hash), h.genesisAsked]).toEqual([true, true, 0]);
  });

  it('heard while starting: a followed chain\'s next block is taken after the replay, a stranger\'s is not', async () => {
    const { node, own } = await me(), followed = openChain(), stranger = openChain();
    await gossip(node, head(followed));
    const next = send(followed, own, 3n);
    await node.stop(); nodes.splice(nodes.indexOf(node), 1);
    const n = new NeuronNode('testnet', testIdentityPolicy());
    nodes.push(n);
    h.duringStart = async () => { await hear(n, head(stranger)); await hear(n, next); };
    await n.start();
    h.duringStart = null;
    await settled();
    expect(n.ledger.getAccountHead(pub(followed))?.hash).toBe(next.hash);
    nothingOf(n, stranger);
  });
});
