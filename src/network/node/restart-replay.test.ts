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
      async clearForReset() { h.rows.clear(); }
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
      setCalibrationTransport() {}
      async refreshPresence() { return 0; }
      async start() { await h.duringStart?.(); }
      stop() {}
    },
  };
});

vi.mock('../account-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-resolver')>()),
  fetchProviders: async () => [],
  fetchPendingSends: async () => ({ headIndex: -1, sends: [] }),
  fetchHeadProof: async (_bases: unknown, _sender: string, hash: string) => h.proofs.get(hash) ?? null,
  fetchMintProof: async () => null,
}));

import { NeuronNode } from '../node';
import { Libp2pNetwork } from '../libp2p-network';
import { topicEngineBlocks } from '../p2p/topics';
import { EngineLedger } from '../../ledger/engine-ledger';
import { MINT } from '../../ledger/engine/types';
import { generateKeyPair, type KeyPair } from '../../engine/core/keys';
import { testIdentity, testIdentityPolicy } from '../../engine/core/test-identity';
import { testLedger } from '../../ledger/test-ledger';
import { deriveCommitment } from '../../engine/core/identity';
import { createOpenBlock, createBlock, encodeBlock, type Block } from '../../engine/core/block';
import { encodeBlockMessage } from '../../engine/core/block-codec';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { buildPacketFromChain } from '../../engine/core/counterparty-proof';

const fakeLibp2p = {
  peerId: { toString: () => '12D3KooWSelf' },
  services: { pubsub: { publish: async () => {}, subscribe: () => {}, addEventListener: () => {}, removeEventListener: () => {} } },
  getConnections: () => [],
  getMultiaddrs: () => [],
  dial: async () => {},
  stop: async () => {},
};

const nodes: NeuronNode[] = [];

beforeEach(() => {
  h.rows.clear(); h.version = 0; h.duringStart = null; h.proofs.clear();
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

/** Deliver `block` the way a peer's gossip does, through the real handler. */
async function gossip(node: NeuronNode, block: Block): Promise<void> {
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
  for (const b of chain) acc.append(b.hash);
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
