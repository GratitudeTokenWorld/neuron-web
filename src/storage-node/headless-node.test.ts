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
import { blockToBase64 } from '../engine/core/block-codec';
import type { Block } from '../engine/core/block';
import { generateKeyPair, sign } from '../engine/core/keys';
import { encode, resetPayload } from '../network/p2p/gossip';
import { topicGeneration } from '../network/p2p/topics';
import { getDeviceId } from '../network/node/device';
import { testIdentity } from '../engine/core/test-identity';
import { testLedger } from '../ledger/test-ledger';

// Valid peer IDs (the production relays'), on addresses nothing listens at.
const A = '/ip4/10.0.0.1/tcp/9090/ws/p2p/12D3KooWAMF9ayzQ5ZzyamP3kfmpW5M5amx5UYPrqeX9TJ8qEKMR';
const B = '/ip4/10.0.0.2/tcp/9090/ws/p2p/12D3KooWFnPycrNLF6BLmpS2VikcjRoyYLPqShEpZnhyajkFXWJQ';

interface FakeRelay {
  base: string; peerId: string; up: boolean; generation: number; blocks: Map<string, Block>;
  /** Gossip reaches it (it still answers queries when false). */ receives?: boolean;
  /** It answers /relay-info as this peer. */ answersAs?: string; operators?: string[];
}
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

const start = async (extra: { init?: boolean; relays?: string[]; markDir?: string; dataDir?: string; confirmWithinMs?: number } = {}) => {
  running = await startServerNode({ dataDir, markDir, relays: [A, B], contentStore: noBlocks, log: () => {}, confirmWithinMs: 5_000, ...extra });
  return running;
};
const stop = async () => { await running!.stop(); running = null; };

async function owner() {
  const ledger = testLedger();
  const main = generateKeyPair();
  await ledger.openAccount(main.pub, main, testIdentity(main.pub, `nid-${main.pub.slice(0, 8)}#0`));
  return { answer: (request: string) => ledger.answerJoinRequest(main.pub, main, request).answer!, main };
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
    await expect(start()).rejects.toThrow(/refusing to write \(missing\).*pair the new key again/);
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
    await expect(start()).rejects.toThrow(/refusing to write \(differs\)/);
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
      await expect(start()).rejects.toThrow(/never reset automatically.*init on an empty one/);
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
