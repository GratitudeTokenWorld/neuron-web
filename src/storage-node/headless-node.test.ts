/**
 * startServerNode over a real data directory, real node, ledger and records; libp2p and the relays are faked (the
 * relays at the HTTP level, holding whatever is gossiped to them). The same steps against a real local relay:
 * headless-node.live.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  config: null as null | { transports: unknown[]; addresses: { listen: string[] } },
  gossipsub: null as null | { directPeers: { id: { toString(): string }; addrs: { toString(): string }[] }[] },
  onPublish: (_topic: string, _data: Uint8Array) => {},
  subscribed: [] as string[],
}));
vi.mock('libp2p', () => ({
  createLibp2p: async (config: typeof h.config) => {
    h.config = config;
    return {
      peerId: { toString: () => '12D3KooWSelf' },
      services: { pubsub: {
        publish: async (topic: string, data: Uint8Array) => { h.onPublish(topic, data); },
        subscribe: (topic: string) => { h.subscribed.push(topic); }, getSubscribers: () => [], addEventListener: () => {}, removeEventListener: () => {},
      } },
      addEventListener: () => {}, start: async () => {}, stop: async () => {},
      getConnections: () => [], getMultiaddrs: () => [], dial: async () => {},
    };
  },
}));
vi.mock('@chainsafe/libp2p-gossipsub', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@chainsafe/libp2p-gossipsub')>()),
  gossipsub: (opts: typeof h.gossipsub) => { h.gossipsub = opts; return () => ({}); },
}));

import { startServerNode, type ServerNode } from './headless-node';
import { noBlocks } from './headless-no-blocks';
import { openDataDir } from './data-dir';
import { useKeyValueStore, kv } from '../network/kv';
import { useNodeRecords, useServerTransport } from '../network/libp2p-network';
import { NeuronNode, useContentStore } from '../network/node';
import { NeuronStore } from '../network/p2p/store';
import { SmokeStore } from '../network/smoke-store';
import { parseEngineBlockMessage } from '../network/p2p/gossip';
import { topicEngineBlocks } from '../network/p2p/topics';
import { blockToBase64, bytesToBase64 } from '../engine/core/block-codec';
import type { Block } from '../engine/core/block';
import { generateKeyPair, sign } from '../engine/core/keys';
import { encode, resetPayload } from '../network/p2p/gossip';
import { topicGeneration } from '../network/p2p/topics';
import { getDeviceId } from '../network/node/device';
import { testIdentity } from '../engine/core/test-identity';
import { testLedger } from '../ledger/test-ledger';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { ConfigError } from './program-config';
import { accountRecordPayload } from '../network/account-resolver';
import { generateKeyPair as appKeyPair } from '../core/crypto';
import { signStorageMsg } from '../network/storage-signing';
import { receiptPayload, type ReadReceipt, type SignedReceipt } from '../engine/content/read-receipts';
import { periodIndexAt, settlementPeriodMs } from '../engine/content/storage-settlement';
import { STORAGE_EPOCH_MS } from '../engine/content/provider-ledger';
import { checkpointPolicyFrom, cosign, encodeStatement } from '../engine/core/checkpoint';
import { testIdentityPolicy, TEST_ATTESTERS } from '../engine/core/test-identity';
import { cosignSubCut } from '../engine/core/sub-cut';
import { MIN_FORWARD_MILLI } from './program-forward';

// Valid peer IDs (the production relays'), on addresses nothing listens at.
const A = '/ip4/10.0.0.1/tcp/9090/ws/p2p/12D3KooWLxaSJvfHcAKZdH8Qfc1kRpqJQY3pBn5AbbCDLtBfnAp8';
const B = '/ip4/10.0.0.2/tcp/9090/ws/p2p/12D3KooWRtaM1nkJbGkn2FGU8oN8T7rn9nZBs6SxxgHEkzJJaAXS';

interface FakeRelay {
  base: string; peerId: string; up: boolean; generation: number; blocks: Map<string, Block>;
  /** Gossip reaches it (it still answers queries when false). */ receives?: boolean;
  /** It answers /relay-info as this peer. */ answersAs?: string; operators?: string[];
  /** What it answers /providers with (genesis blocks and revokes, base64). */ genesis?: string[];
}
/** Signed account records the relays answer /resolve with, by pub. */
const accountRecords = new Map<string, Record<string, unknown>>();
/** What relay `i` answers /checkpoint with; none: 404. Every ask is counted. */
let checkpointAnswer: ((i: number) => unknown) | undefined;
let checkpointAsks = 0;
let relays: FakeRelay[];
const relay = (addr: string): FakeRelay => ({
  base: `http://${addr.split('/')[2]}:9092`, peerId: addr.split('/p2p/')[1]!, up: true, generation: 0, blocks: new Map(),
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function fakeFetch(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  const r = relays.find(x => x.base === url.origin);
  if (!r || !r.up) throw new TypeError('fetch failed');
  if (url.pathname === '/relay-info') return json({ peerId: r.answersAs ?? r.peerId, generation: r.generation, operators: r.operators ?? [] });
  if (url.pathname === '/pending-sends') {
    const own = [...r.blocks.values()].filter(b => b.accountId === url.searchParams.get('pub'));
    return json({ headIndex: Math.max(-1, ...own.map(b => b.index)), sends: [] });
  }
  if (url.pathname === '/resolve') {
    const rec = accountRecords.get(url.searchParams.get('pub') ?? '');
    return rec ? json(rec) : json({ error: 'not found' }, 404);
  }
  if (url.pathname === '/providers') return json({ genesis: r.genesis ?? [] });
  if (url.pathname === '/checkpoint') {
    checkpointAsks++;
    return checkpointAnswer ? json(checkpointAnswer(relays.indexOf(r))) : json({ error: 'not found' }, 404);
  }
  if (url.pathname === '/block') {
    const b = r.blocks.get(url.searchParams.get('hash') ?? '');
    return b ? json({ block: blockToBase64(b) }) : json({ error: 'not found' }, 404);
  }
  return json({ error: 'not found' }, 404);
}

let root: string, dataDir: string, markDir: string;
let running: ServerNode | null = null;
const browserKv = kv();

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'neuron-headless-'));
  dataDir = join(root, 'data');
  markDir = join(root, 'marks');
  relays = [relay(A), relay(B)];
  accountRecords.clear();
  checkpointAnswer = undefined; checkpointAsks = 0;
  h.subscribed = [];
  vi.stubGlobal('fetch', fakeFetch);
  h.onPublish = (_topic, data) => {
    const block = parseEngineBlockMessage(data, 0);
    if (block) for (const r of relays) if (r.up && r.receives !== false) r.blocks.set(block.hash, block);
  };
});

afterEach(async () => {
  await running?.stop().catch(() => {}); running = null;
  useKeyValueStore(browserKv);
  useNodeRecords((network) => new NeuronStore(network));
  useContentStore(() => new SmokeStore());
  useServerTransport(false);
  for (const k of ['__BOOTSTRAP_ADDRS__']) delete (globalThis as Record<string, unknown>)[k];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

const start = async (extra: { init?: boolean; relays?: string[]; markDir?: string; dataDir?: string; confirmWithinMs?: number; log?: (m: string) => void } = {}) => {
  running = await startServerNode({ dataDir, markDir, relays: [A, B], contentStore: noBlocks, log: () => {}, confirmWithinMs: 5_000, ...extra });
  return running;
};
const stop = async () => { await running!.stop(); running = null; };

async function owner() {
  const ledger = testLedger();
  const main = generateKeyPair();
  await ledger.openAccount(main.pub, main, testIdentity(main.pub, `nid-${main.pub.slice(0, 8)}#0`));
  const rec = { pub: main.pub, username: `own${main.pub.slice(2, 8)}`, createdAt: 1, faceMapHash: '' };
  accountRecords.set(main.pub, { ...rec, _sig: sign(accountRecordPayload(rec as never), main.priv) });
  return { answer: (request: string) => ledger.answerJoinRequest(main.pub, main, request).answer!, main, ledger };
}

async function joinedAndRegistered() {
  const own = await owner();
  const s = await start({ init: true });
  expect((await s.join(own.answer(s.joinRequest('box')))).ok).toBe(true);
  await stop();
  const afterJoin = join(root, 'after-join');
  await fs.cp(dataDir, afterJoin, { recursive: true });
  const s2 = await start();
  expect(await s2.registerProvider(1)).toEqual({ ok: true });
  const chain = s2.node.ledger.getAccountChain(s2.pub).map(b => b.hash);
  await stop();
  return { pub: s2.pub, chain, afterJoin, own };
}

describe('startServerNode', () => {
  it('a server: relays from its list as direct peers, WebSockets only, no circuit reservation', async () => {
    const s = await start({ init: true });
    expect(h.gossipsub!.directPeers.map(p => p.id.toString())).toEqual([relay(A).peerId, relay(B).peerId]);
    expect(h.gossipsub!.directPeers.map(p => p.addrs.map(String))).toEqual([['/ip4/10.0.0.1/tcp/9090/ws'], ['/ip4/10.0.0.2/tcp/9090/ws']]);
    expect(h.config!.transports).toHaveLength(1);
    expect(h.config!.addresses.listen).toEqual([]);
    expect(s.pub).toMatch(/^0[23][0-9a-f]{64}$/);
    // Before any write, so the relays join the topic its first block goes out on.
    expect(h.subscribed).toContain(topicEngineBlocks('testnet', s.node.ledger.getShardOf(s.pub)));
  });

  it('the operator\'s pause reaches the node\'s beacons (D33.3), and is lifted the same way', async () => {
    const s = await start({ init: true });
    const since = Date.now() - 60_000;
    s.setPaused(since);
    expect(s.node.storage.pausedAt()).toBe(since);
    s.setPaused(undefined);
    expect(s.node.storage.pausedAt()).toBeUndefined();
  });

  it('joins, registers, stops and starts again: same key, same chain, nothing new written', async () => {
    const { pub, chain } = await joinedAndRegistered();
    expect(chain).toHaveLength(2);
    for (const r of relays) expect(chain.every(hash => r.blocks.has(hash))).toBe(true);
    const s = await start();
    expect(s.pub).toBe(pub);
    expect(s.node.ledger.getAccountChain(pub).map(b => b.hash)).toEqual(chain);
    expect(s.node.ledger.getAccountChain(pub).map(b => b.type)).toEqual(['sub-open', 'storage-register']);
    expect(s.node.localKeys.has(pub)).toBe(true);
  });

  it('a data directory restored from an older copy refuses to write', async () => {
    const { afterJoin } = await joinedAndRegistered();
    await fs.rm(dataDir, { recursive: true });
    await fs.cp(afterJoin, dataDir, { recursive: true });
    await expect(start()).rejects.toThrow(/refusing to write \(behind\)/);
    // The refusal left the directory unlocked and unchanged.
    const dir = await openDataDir(dataDir); await dir.close();
  });

  it('a copy from before the first publish refuses by the mark alone, even when the relays have lost the chain', async () => {
    const own = await owner();
    const s = await start({ init: true });
    const request = s.joinRequest('box');
    await stop();
    const fresh = join(root, 'fresh');
    await fs.cp(dataDir, fresh, { recursive: true });
    const s2 = await start();
    expect((await s2.join(own.answer(request))).ok).toBe(true);
    await stop();
    for (const r of relays) r.blocks.clear();
    await fs.rm(dataDir, { recursive: true });
    await fs.cp(fresh, dataDir, { recursive: true });
    const e = await start().then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toMatch(/refusing to write \(missing\).*pair the new key again/);
    // An empty mark directory (an unmounted volume's mount point) is refused, not read as "never published".
    await fs.rm(markDir, { recursive: true }); await fs.mkdir(markDir);
    await expect(start()).rejects.toThrow('is not a mark directory');
    // Only an explicit init accepts it, and then the same disk would start a second chain of the key.
    expect((await start({ init: true })).node.ledger.getAccountHead((running!).pub)).toBeNull();
  });

  it('the key joins the node only once the check passed: a refused start can write nothing by itself', async () => {
    const { afterJoin, pub } = await joinedAndRegistered();
    const added = vi.spyOn(NeuronNode.prototype, 'addLocalKey');
    await fs.rm(dataDir, { recursive: true });
    await fs.cp(afterJoin, dataDir, { recursive: true });
    await expect(start()).rejects.toThrow(/refusing to write \(behind\)/);
    expect(added).not.toHaveBeenCalled();
    // The spy sees a passing start.
    for (const r of relays) for (const [hash, b] of r.blocks) if (b.accountId === pub && b.index === 1) r.blocks.delete(hash);
    await start();
    expect(added.mock.calls.map(c => c[0])).toEqual([pub]);
  });

  it('one relay down: the other holding exactly this head confirms it (quorum 2 of 2)', async () => {
    const { pub } = await joinedAndRegistered();
    relays[0]!.up = false;
    expect((await start()).pub).toBe(pub);
  });

  it('a relay holding another block at our head refuses, whatever the other says', async () => {
    const { chain } = await joinedAndRegistered();
    const other = relays[1]!;
    const head = other.blocks.get(chain[1]!)!;
    other.blocks.delete(head.hash);
    other.blocks.set('f'.repeat(64), { ...head, hash: 'f'.repeat(64) });
    const e = await start().then(() => undefined, (x: unknown) => x);
    expect((e as Error).message).toMatch(/refusing to write \(differs\)/);
    expect(e).not.toBeInstanceOf(ConfigError);   // one relay's word: tried again, never stopped for good
  });

  it('no relay reached: unconfirmed, not started', async () => {
    await joinedAndRegistered();
    for (const r of relays) r.up = false;
    await expect(start({ confirmWithinMs: 0 })).rejects.toThrow(/refusing to write \(unconfirmed\)/);
  });

  it('a fresh key with no relay reached is unconfirmed: silence never reads as "nothing published"', async () => {
    await start({ init: true }); await stop();
    for (const r of relays) r.up = false;
    await expect(start({ confirmWithinMs: 0 })).rejects.toThrow(/refusing to write \(unconfirmed\)/);
  });

  it('a missing relay list stops the start before anything is created', async () => {
    await expect(start({ init: true, relays: [] })).rejects.toThrow(ConfigError);
    await expect(start({ init: true, relays: [] })).rejects.toThrow('no relays given');
    expect(existsSync(dataDir)).toBe(false);
    expect(existsSync(markDir)).toBe(false);
  });

  it('an unreadable records file stops the start and frees the directory', async () => {
    await joinedAndRegistered();
    // Damage in the middle: a damaged LAST line is an unfinished write, dropped by design.
    const log = join(dataDir, 'records-testnet.log');
    const lines = (await fs.readFile(log, 'utf8')).split('\n');
    expect(lines.length).toBeGreaterThan(3);
    lines.splice(1, 0, 'not json');
    await fs.writeFile(log, lines.join('\n'));
    await expect(start()).rejects.toThrow(/unreadable/);
    await expect(start()).rejects.toThrow(/unreadable/);   // not "in use": the lock was released
  });

  it('refuses a mark directory inside the data directory, and a missing one without init', async () => {
    await expect(start({ init: true, markDir: join(dataDir, 'marks') })).rejects.toThrow('inside the data directory');
    await expect(start({ init: true, markDir: dataDir })).rejects.toThrow('inside the data directory');
    await start({ init: true }); await stop();
    await fs.rm(markDir, { recursive: true });
    await expect(start()).rejects.toThrow('does not exist');
  });

  it('without init, a data directory with no device key is refused', async () => {
    const dir = await openDataDir(dataDir, { init: true }); await dir.close();
    await fs.mkdir(markDir); await fs.writeFile(join(markDir, 'neuron-marks'), '');
    await expect(start()).rejects.toThrow(ConfigError);
    await expect(start()).rejects.toThrow('holds no device key');
  });

  it('a join answer to another request is refused, and writes neither the mark nor a block', async () => {
    const own = await owner();
    const s = await start({ init: true });
    s.joinRequest('box');
    const elsewhere = (await import('../engine/core/join-request')).encodeJoinRequest(
      (await import('../engine/core/join-request')).newJoinRequest('testnet', s.pub, 'box'));
    expect(await s.join(own.answer(elsewhere))).toEqual({ ok: false, error: 'the answer is to another request' });
    expect(await fs.readdir(markDir)).toEqual(['neuron-marks']);
    expect(s.node.ledger.getAccountHead(s.pub)).toBeNull();
  });

  it('the publish rule: no register while the block before is on fewer than the quorum', async () => {
    const own = await owner();
    const s = await start({ init: true, confirmWithinMs: 0 });
    relays[1]!.up = false;   // gossip reaches only A, so the sub-open is on 1 of 2
    expect(await s.join(own.answer(s.joinRequest('box')))).toEqual({ ok: false, error: 'written, but fewer than 2 relay(s) hold it yet' });
    relays[1]!.up = true;
    expect(await s.registerProvider(1)).toEqual({ ok: false, error: 'the last block is not on 2 relay(s) yet' });
    expect(s.node.ledger.getAccountChain(s.pub)).toHaveLength(1);
  });

  it('a second join on this device is refused', async () => {
    const own = await owner();
    const s = await start({ init: true });
    const answer = own.answer(s.joinRequest('box'));
    expect((await s.join(answer)).ok).toBe(true);
    expect(await s.join(answer)).toEqual({ ok: false, error: 'this device has already joined' });
    expect(() => s.joinRequest('box')).toThrow('already joined');
  });

  it('a restart before the answer keeps the request, so the owner\'s pasted answer still joins', async () => {
    const own = await owner();
    const request = (await start({ init: true })).joinRequest('box');
    await stop();
    const s = await start();
    expect(s.joinRequest('box')).toBe(request);
    expect((await s.join(own.answer(request))).ok).toBe(true);
  });

  it('registerProvider is not ok while the second relay never receives the block', async () => {
    const own = await owner();
    const s = await start({ init: true, confirmWithinMs: 500 });
    expect((await s.join(own.answer(s.joinRequest('box')))).ok).toBe(true);
    relays[1]!.receives = false;
    expect(await s.registerProvider(1)).toEqual({ ok: false, error: 'written, but fewer than 2 relay(s) hold it yet' });
  });

  it.each(['{"priv":"secretish', '{"priv":"secretish"}'])('a damaged device key (%s) stops the start without quoting it', async (damaged) => {
    await start({ init: true }); await stop();
    const dir = await openDataDir(dataDir);
    dir.kv.set('storage_node_key_testnet', damaged); await dir.close();
    const e = await start().then(() => null, (x: Error) => x);
    expect(e?.message).toMatch(/device key .* is damaged: not started/);
    expect(e?.message).not.toContain('secretish');
  });

  it('a mark directory reached through a link into the data directory is refused', async () => {
    await start({ init: true }); await stop();
    const inside = join(dataDir, 'marks'); await fs.mkdir(inside);
    const link = join(root, 'linked-marks');
    await fs.symlink(inside, link, 'junction');
    await expect(start({ markDir: link })).rejects.toThrow('inside the data directory');
  });

  describe('every own-chain write waits for the block before it on the publish quorum (network/node/own-writes.ts)', () => {
    /** The gate's clock (performance.now), moved by hand. */
    let skew = 0;
    beforeEach(() => {
      skew = 0;
      const real = performance.now.bind(performance);
      vi.spyOn(performance, 'now').mockImplementation(() => real() + skew);
    });
    const keysOf = (s: ServerNode) => s.node.localKeys.get(s.pub)!;

    it('the first write after a start, its head on one relay of two: refused, the head sent again, then written', async () => {
      const { pub, chain } = await joinedAndRegistered();
      relays[1]!.blocks.delete(chain[1]!);   // B lags with our prefix: the start passes on A alone (need 1 of 2)
      const s = await start();
      expect(await s.node.deregisterStorage(pub, keysOf(s))).toEqual({ success: false, error: expect.stringMatching(/not on enough relays/) });
      expect(s.node.ledger.getAccountChain(pub)).toHaveLength(2);
      await vi.waitFor(() => expect(relays[1]!.blocks.has(chain[1]!)).toBe(true));
      skew += 2_000;
      expect((await s.node.deregisterStorage(pub, keysOf(s))).success).toBe(true);
      expect(s.node.ledger.getAccountChain(pub)).toHaveLength(3);
    });

    it('a block written while a relay missed it is sent again before anything is built on it', async () => {
      const own = await owner();
      const s = await start({ init: true, confirmWithinMs: 300 });
      expect((await s.join(own.answer(s.joinRequest('box')))).ok).toBe(true);
      relays[1]!.receives = false;
      expect((await s.registerProvider(1)).ok).toBe(false);
      const register = s.node.ledger.getAccountHead(s.pub)!;
      relays[1]!.receives = true;
      expect((await s.node.deregisterStorage(s.pub, keysOf(s))).success).toBe(false);   // asked about too soon: no request
      expect(relays[1]!.blocks.has(register.hash)).toBe(false);
      skew += 2_000;
      expect((await s.node.deregisterStorage(s.pub, keysOf(s))).success).toBe(false);
      await vi.waitFor(() => expect(relays[1]!.blocks.has(register.hash)).toBe(true));
      skew += 4_000;
      expect((await s.node.deregisterStorage(s.pub, keysOf(s))).success).toBe(true);
      expect(s.node.ledger.getAccountChain(s.pub).map(b => b.type)).toEqual(['sub-open', 'storage-register', 'storage-deregister']);
    });

    /** Started with one relay of two up, so the head is short of the quorum and every write waits; then none is up. */
    async function startWaiting(): Promise<ServerNode> {
      relays[1]!.up = false;
      const s = await start();
      await vi.waitFor(() => expect(s.writesWaiting()?.index).toBe(1));   // the gate asked by itself, with nothing to write
      relays[0]!.up = false;
      return s;
    }

    it('relays down: writes are refused with bounded requests, claims refuse on silence, storage writes wait', async () => {
      const { pub } = await joinedAndRegistered();
      const s = await startWaiting();
      let calls = 0;
      vi.stubGlobal('fetch', (input: string | URL | Request) => { calls++; return fakeFetch(input); });
      for (let i = 0; i < 50; i++) expect((await s.node.deregisterStorage(pub, keysOf(s))).success).toBe(false);
      expect(calls).toBeLessThanOrEqual(2);   // at most the gate's own next round of two relays, never one per write
      const claims = (s.node as unknown as { claims: { ownChainIsCurrent(p: string): Promise<boolean> } }).claims;
      expect(await claims.ownChainIsCurrent(pub)).toBe(false);
      const storage = s.node.storage as unknown as { commits: { commitIfChanged(p: string): Promise<{ waiting?: true }> }; economy: { deps: { ownWriteGate(): unknown } } };
      expect((await storage.commits.commitIfChanged(pub)).waiting).toBe(true);
      expect(storage.economy.deps.ownWriteGate()).toBeDefined();
      expect(s.node.ledger.getAccountChain(pub)).toHaveLength(2);
    });

    it('the node\'s other own-chain writers ask the gate too: checkpoints, recall, sub revoke', async () => {
      const { pub } = await joinedAndRegistered();
      const s = await startWaiting();
      const signer = engineKeysFromAppPrivate(keysOf(s).priv);
      const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
      await s.node.checkpointBeforeSend(pub, signer, 1);
      expect(logged).toHaveBeenCalledWith(expect.stringMatching(/\[Checkpoint\] not checked: .*not on enough relays/));
      expect(await s.node.checkpointBeforeNftSend(pub, signer, 'token')).toMatch(/not on enough relays/);
      expect(await s.node.revokeSub(pub, 'someone', signer)).toEqual({ error: expect.stringMatching(/not on enough relays/) });
      const chain = s.node.ledger.getAccountChain(pub);
      const fakeSend = { ...chain[1]!, type: 'send' as const, hash: 'e'.repeat(64) };
      vi.spyOn(s.node.ledger, 'getAccountChain').mockReturnValue([fakeSend, ...chain]);
      expect(await s.node.recallSend(pub, fakeSend.hash, signer)).toEqual({ error: expect.stringMatching(/not on enough relays/) });
    });

    it('a head the command\'s own wait saw on the quorum is not asked about again by the gate', async () => {
      const own = await owner();
      const s = await start({ init: true });
      expect((await s.join(own.answer(s.joinRequest('box')))).ok).toBe(true);
      const open = s.node.ledger.getAccountHead(s.pub)!.hash;
      let asked = 0;
      vi.stubGlobal('fetch', (input: string | URL | Request) => {
        if (new URL(String(input)).searchParams.get('hash') === open) asked++;
        return fakeFetch(input);
      });
      expect((await s.registerProvider(1)).ok).toBe(true);
      expect(asked).toBe(2);   // one round of two relays: registerProvider's own wait, and nothing from the gate after it
    });

    it('claims count a head only from n − quorum + 1 relays: one of three is not enough', async () => {
      const { pub } = await joinedAndRegistered();
      const C = '/ip4/10.0.0.3/tcp/9090/ws/p2p/12D3KooWGevVHA9YJu5AS2esekoR2BpUAFPX2jjZwtiytPaH288d';
      relays.push(relay(C));   // holds nothing yet: it lags with our prefix
      const s = await start({ relays: [A, B, C] });
      const claims = (s.node as unknown as { claims: { ownChainIsCurrent(p: string): Promise<boolean> } }).claims;
      expect(await claims.ownChainIsCurrent(pub)).toBe(true);
      relays[1]!.up = false; relays[2]!.up = false;
      expect(await claims.ownChainIsCurrent(pub)).toBe(false);
    });

    it('a refused head reaches the operator: the log says it, writesWaiting tells a stalled node from an idle one', async () => {
      const { pub } = await joinedAndRegistered();
      const said: string[] = [];
      const s = await start({ log: (m) => said.push(m) });
      expect(s.writesWaiting()).toBeUndefined();
      expect(said).toContainEqual(expect.stringMatching(/needs all 2 relay\(s\): while any one is down, this node writes nothing/));
      for (const r of relays) r.up = false;
      expect((await s.node.deregisterStorage(pub, keysOf(s))).success).toBe(false);
      expect(said).toContainEqual(expect.stringMatching(/own chain #1 is not on the publish quorum/));
      skew += 5_000;
      expect(s.writesWaiting()).toEqual({ index: 1, waitedMs: expect.any(Number) });
      expect(s.writesWaiting()!.waitedMs).toBeGreaterThanOrEqual(5_000);
    });

    it('three relays (quorum 2): one down does not stop the writes, and nothing warns at the start', async () => {
      const { pub } = await joinedAndRegistered();
      const C = '/ip4/10.0.0.3/tcp/9090/ws/p2p/12D3KooWGevVHA9YJu5AS2esekoR2BpUAFPX2jjZwtiytPaH288d';
      relays.push(relay(C));
      const said: string[] = [];
      const s = await start({ relays: [A, B, C], log: (m) => said.push(m) });
      expect(said.filter(m => /needs all/.test(m))).toEqual([]);
      relays[2]!.up = false;
      expect((await s.node.deregisterStorage(pub, keysOf(s))).success).toBe(true);
    });

    it('stop() while writes wait: neither is written, and stop returns', async () => {
      const { pub } = await joinedAndRegistered();
      const s = await start();
      vi.stubGlobal('fetch', async (input: string | URL | Request) => {
        if (new URL(String(input)).pathname === '/block') await new Promise(r => setTimeout(r, 300));
        return fakeFetch(input);
      });
      const first = s.node.deregisterStorage(pub, keysOf(s));
      const second = s.node.registerStorage(pub, 2, keysOf(s));
      await new Promise(r => setTimeout(r, 50));
      await stop();
      expect([(await first).success, (await second).success]).toEqual([false, false]);
      expect(s.node.ledger.getAccountChain(pub)).toHaveLength(2);
    });
  });

  describe('the network\'s epoch (testnet resets)', () => {
    const generation = (s: ServerNode) => (s.node.net as unknown as { generation: number }).generation;

    it('a new server takes the epoch its relays state, joins and starts again at it', async () => {
      for (const r of relays) r.generation = 9;
      const { pub, chain } = await joinedAndRegistered();
      const s = await start();
      expect([generation(s), s.node.ledger.getAccountChain(pub).map(b => b.hash)]).toEqual([9, chain]);
    });

    it('a new server is not started on one relay\'s word for the epoch', async () => {
      relays[0]!.generation = 9; relays[1]!.generation = 99;
      await expect(start({ init: true })).rejects.toThrow(/no majority of the relays states/);
      relays[1]!.up = false;
      await expect(start({ init: true })).rejects.toThrow(/no majority of the relays states/);
      Object.assign(relays[1]!, { up: true, generation: 9 });
      expect(generation(await start({ init: true }))).toBe(9);
    });

    it.each([99, 0])('one relay stating %i, the other right or unreached, changes nothing', async (lie) => {
      for (const r of relays) r.generation = 9;
      const { pub, chain } = await joinedAndRegistered();
      relays[1]!.generation = lie;
      for (const up of [true, false]) {
        relays[0]!.up = up;
        const s = await start();
        expect([generation(s), s.node.ledger.getAccountChain(pub).map(b => b.hash)]).toEqual([9, chain]);
        await stop();
      }
    });

    it.each([99, 0])('every relay stating %i refuses the start and keeps the records', async (stated) => {
      for (const r of relays) r.generation = 9;
      const { pub, chain } = await joinedAndRegistered();
      for (const r of relays) r.generation = stated;
      const e = await start().then(() => undefined, (x: unknown) => x);
      expect(e).toBeInstanceOf(ConfigError);   // no restart helps: the program exits 78
      expect((e as Error).message).toMatch(/never reset automatically.*init on an empty one/);
      for (const r of relays) r.generation = 9;
      const s = await start();
      expect(s.node.ledger.getAccountChain(pub).map(b => b.hash)).toEqual(chain);
    });

    it('learned while running (the 2-min refresh, an operator-signed reset): not applied, said, records kept', async () => {
      const operator = generateKeyPair();
      for (const r of relays) r.operators = [operator.pub];
      const { pub, chain } = await joinedAndRegistered();
      const s = await start();
      const refused: number[] = [];
      s.node.net.on('generation:refused', (g) => refused.push(g as number));
      relays[1]!.generation = 99;
      await s.node.net.refreshNetworkStatus();
      expect(refused).toEqual([]);   // one relay's word
      relays[0]!.generation = 99;
      await s.node.net.refreshNetworkStatus();
      const resetAt = Date.now();
      await (s.node.net as unknown as { handleMessage(t: string, d: Uint8Array): Promise<void> }).handleMessage(
        topicGeneration('testnet'), encode({ generation: 100, resetAt, operatorPub: operator.pub, signature: sign(resetPayload(100, resetAt), operator.priv) }));
      expect(refused).toEqual([99, 100]);
      for (const r of relays) r.generation = 0;
      await stop();
      expect((await start()).node.ledger.getAccountChain(pub).map(b => b.hash)).toEqual(chain);
    });

    it('the refresh ignores a relay that answers as another peer', async () => {
      const s = await start({ init: true });
      const refused: number[] = [];
      s.node.net.on('generation:refused', (g) => refused.push(g as number));
      Object.assign(relays[1]!, { answersAs: '12D3KooWOther', generation: 99, operators: ['evil'] });
      await s.node.net.refreshNetworkStatus();
      expect(refused).toEqual([]);
      expect((s.node.net as unknown as { operators: string[] }).operators).not.toContain('evil');
    });
  });

  it('one server node per process: a second start, failed or not, leaves the first one\'s stores alone', async () => {
    const s = await start({ init: true });
    const id = getDeviceId();
    expect(id).not.toBe('');
    const other = { dataDir: join(root, 'b'), markDir: join(root, 'b-marks'), init: true, relays: [A, B], contentStore: noBlocks, log: () => {} };
    await expect(startServerNode(other)).rejects.toThrow('already running');
    await expect(startServerNode(other)).rejects.toThrow('already running');
    expect(getDeviceId()).toBe(id);
    expect(existsSync(other.dataDir)).toBe(false);
    await s.stop(); running = null;
    await s.stop();   // a second stop of the first must not free the process while the next runs
    const b = await startServerNode(other);
    await s.stop();
    await expect(startServerNode(other)).rejects.toThrow('already running');
    await b.stop();
  });

  it('the start check ends on time when the wall clock steps back (monotonic deadline)', async () => {
    await joinedAndRegistered();
    for (const r of relays) r.up = false;
    const real = Date.now.bind(Date);
    const t0 = performance.now();
    // Steps back an hour 2 s in: after the check began, before its 3 s are up.
    vi.spyOn(Date, 'now').mockImplementation(() => real() - (performance.now() - t0 > 2_000 ? 3_600_000 : 0));
    await expect(start({ confirmWithinMs: 3_000 })).rejects.toThrow(/unconfirmed/);
    expect(performance.now() - t0).toBeLessThan(12_000);
  }, 20_000);
});

describe('a server forwards its earnings to its main account (D33.1)', () => {
  const MiB = 1024 * 1024;
  /** Three readers' signed receipts for `provider`, each for `mib` MiB. */
  async function receipts(provider: string, mib = 300): Promise<SignedReceipt[]> {
    return Promise.all([0, 1, 2].map(async () => {
      const keys = await appKeyPair();
      const r: ReadReceipt = { reader: engineKeysFromAppPrivate(keys.priv).pub, provider, counter: 1, bytesTotal: mib * MiB, readsTotal: 1, lastLatencyMs: 10, ts: Date.now() };
      return { receipt: r, signature: signStorageMsg(receiptPayload(r), keys) };
    }));
  }
  /** A settlement on the server's chain, saved and gossiped as its gate would. */
  async function settle(s: ServerNode): Promise<Block> {
    const keys = engineKeysFromAppPrivate(s.node.localKeys.get(s.pub)!.priv);
    const r = await s.node.ledger.createStorageSettle(s.pub, keys, await receipts(s.pub), periodIndexAt(Date.now(), settlementPeriodMs(STORAGE_EPOCH_MS)));
    expect(r.error).toBeUndefined();
    await s.node.net.saveEngineBlock(r.block!);
    s.node.net.publishEngineBlock(r.block!);
    await vi.waitFor(() => { for (const x of relays) expect(x.blocks.has(r.block!.hash)).toBe(true); });
    return r.block!;
  }

  it('sends what it can spend to the main in its genesis, once: again, or after a restart, it sends nothing', async () => {
    const { pub, own } = await joinedAndRegistered();
    const s = await start();
    const settled = await settle(s);
    expect(settled.amount!).toBeGreaterThanOrEqual(MIN_FORWARD_MILLI);
    const r = await s.forwardEarnings();
    // A checkpoint only to cover this send would help nobody: a device's sends are never light-claimed.
    expect(checkpointAsks).toBe(0);
    expect(r).toHaveProperty('sent');
    const head = s.node.ledger.getAccountHead(pub)!;
    expect([head.type, head.recipient, head.amount, head.balance]).toEqual(['send', own.main.pub, settled.amount, 0n]);
    expect(r).toEqual({ sent: { amount: settled.amount, hash: head.hash } });
    // Saved, then gossiped: both relays hold it.
    await vi.waitFor(() => { for (const x of relays) expect(x.blocks.has(head.hash)).toBe(true); });
    expect(await s.forwardEarnings()).toEqual({ wait: 'forwarded less than a day ago' });
    await stop();
    const again = await start();
    expect(again.node.ledger.getAccountHead(pub)!.hash).toBe(head.hash);
    expect(await again.forwardEarnings()).toEqual({ wait: 'forwarded less than a day ago' });
    expect(again.node.ledger.getAccountHead(pub)!.hash).toBe(head.hash);
  });

  it('a year after its genesis, the yearly checkpoint is written first, and saved before it is gossiped (ARCHITECTURE §4.6)', async () => {
    const { pub } = await joinedAndRegistered();
    const s = await start();
    await settle(s);
    // The server's cosigners are the baked relays: here, the test attesters stand in for them.
    vi.spyOn(s.node.ledger, 'checkpointPolicy', 'get').mockReturnValue(checkpointPolicyFrom(testIdentityPolicy('testnet')));
    checkpointAnswer = (i) => {
      const st = s.node.ledger.checkpointStatement(pub)!;
      return { statement: bytesToBase64(encodeStatement(st)), cosig: cosign(st, TEST_ATTESTERS[i]!, Date.now()) };
    };
    const order: string[] = [];
    const save = s.node.net.saveEngineBlock.bind(s.node.net), publish = s.node.net.publishEngineBlock.bind(s.node.net);
    vi.spyOn(s.node.net, 'saveEngineBlock').mockImplementation(async (b) => { order.push(`save ${b.type}`); return save(b); });
    vi.spyOn(s.node.net, 'publishEngineBlock').mockImplementation((b) => { order.push(`publish ${b.type}`); return publish(b); });
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 366 * 24 * 3600_000);
    expect(await s.forwardEarnings()).toHaveProperty('sent');
    expect(s.node.ledger.getAccountChain(pub).slice(-2).map(b => b.type)).toEqual(['checkpoint', 'send']);
    // A power cut between a gossip and its save would leave the relays ahead of the disk: the node would never write again.
    expect(order.filter(e => e.endsWith('checkpoint'))[0]).toBe('save checkpoint');
  });

  it('never a send while the block before it is on fewer relays than the publish quorum', async () => {
    const { pub } = await joinedAndRegistered();
    const s = await start();
    relays[1]!.receives = false;
    const keys = engineKeysFromAppPrivate(s.node.localKeys.get(pub)!.priv);
    const r = await s.node.ledger.createStorageSettle(pub, keys, await receipts(pub), periodIndexAt(Date.now(), settlementPeriodMs(STORAGE_EPOCH_MS)));
    await s.node.net.saveEngineBlock(r.block!);
    s.node.net.publishEngineBlock(r.block!);
    expect(await s.forwardEarnings()).toEqual({ wait: 'the last block is not on 2 relay(s) yet' });
    expect(s.node.ledger.getAccountHead(pub)!.hash).toBe(r.block!.hash);
  });

  it('a revoked device sends nothing: a cut on a chain held here, or a revoke a relay served', async () => {
    const { pub, own } = await joinedAndRegistered();
    const s = await start();
    await settle(s);
    const cut = vi.spyOn(s.node.ledger, 'cutOffOf').mockReturnValueOnce({ index: 1, hash: 'ab'.repeat(32) });
    expect(await s.forwardEarnings()).toEqual({ revoked: true });
    cut.mockRestore();
    expect(await s.forwardEarnings()).toEqual({ revoked: true });   // for good: not asked again
    expect(s.node.ledger.getAccountHead(pub)!.type).toBe('storage-settle');
    await stop();

    // The main revokes it on its own chain, with the referees' cut; the relays serve that revoke with the genesis.
    for (const b of (await start()).node.ledger.getAccountChain(pub)) own.ledger.addBlock(b);
    const t = Date.now(), head = own.ledger.getAccountHead(pub)!;
    const statement = { network: 'testnet', main: own.main.pub, sub: pub, cutIndex: head.index, cutHash: head.hash };
    const revoke = own.ledger.createSubRevoke(own.main.pub, own.main, { statement, cosigs: TEST_ATTESTERS.map(a => cosignSubCut(statement, a, t)) });
    expect(revoke.error).toBeUndefined();
    relays[0]!.genesis = [blockToBase64(revoke.block!)];
    // The server's referees are the baked relays: here, the test attesters stand in for them.
    vi.spyOn(running!.node.ledger, 'checkpointPolicy', 'get').mockReturnValue(checkpointPolicyFrom(testIdentityPolicy('testnet')));
    expect(await running!.forwardEarnings()).toEqual({ revoked: true });
    expect(running!.node.ledger.getAccountHead(pub)!.type).toBe('storage-settle');
  });

  it('the receipts readers handed it survive a restart, and are read back', async () => {
    const { pub } = await joinedAndRegistered();
    const s = await start();
    const economy = (n: ServerNode) => (n.node.storage as unknown as { economy: { acceptReadReceipt(e: unknown): unknown; pendingCount(p: string): number } }).economy;
    for (const r of await receipts(pub, 10)) economy(s).acceptReadReceipt(r);
    expect(economy(s).pendingCount(pub)).toBe(3);
    await stop();
    expect(economy(await start()).pendingCount(pub)).toBe(3);
  });
});
