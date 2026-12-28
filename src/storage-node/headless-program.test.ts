/**
 * The program's commands (init, join, run) as an operator runs them, in front of an S3 account: a fake S3 server in this
 * process (fake-s3-server.ts), libp2p and the relays faked as in headless-node.test.ts. What only the commands connect:
 * the account's shared key reaches the beacons and the status (program-group.ts). The same with a real relay:
 * headless-program-s3.live.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({ onPublish: (_topic: string, _data: Uint8Array) => {} }));
vi.mock('libp2p', () => ({
  createLibp2p: async () => ({
    peerId: { toString: () => '12D3KooWSelf' },
    services: { pubsub: {
      publish: async (topic: string, data: Uint8Array) => { h.onPublish(topic, data); },
      subscribe: () => {}, getSubscribers: () => [], addEventListener: () => {}, removeEventListener: () => {},
    } },
    addEventListener: () => {}, start: async () => {}, stop: async () => {},
    getConnections: () => [], getMultiaddrs: () => [], dial: async () => {},
  }),
}));
vi.mock('@chainsafe/libp2p-gossipsub', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@chainsafe/libp2p-gossipsub')>()),
  gossipsub: () => () => ({}),
}));
// Passed through; watched to see what run hands it.
vi.mock('./program-forward', async (importOriginal) => {
  const m = await importOriginal<typeof import('./program-forward')>();
  return { ...m, keepForwarding: vi.fn(m.keepForwarding) };
});

import { initCommand, joinCommand, runCommand, type ProgramIo, type Running } from './headless-program';
import { parseConfig } from './program-config';
import { readStatus, statusEndpoint } from './program-status';
import { GROUP_NOTE } from './program-group';
import { useKeyValueStore, kv } from '../network/kv';
import { useNodeRecords, useServerTransport } from '../network/libp2p-network';
import { useContentStore } from '../network/node';
import { NeuronStore } from '../network/p2p/store';
import { SmokeStore } from '../network/smoke-store';
import { parseEngineBlockMessage } from '../network/p2p/gossip';
import { blockToBase64 } from '../engine/core/block-codec';
import type { Block } from '../engine/core/block';
import { generateKeyPair, publicKeyFromPrivate } from '../engine/core/keys';
import { testIdentity } from '../engine/core/test-identity';
import { provenGroups } from '../engine/content/holder-proof';
import type { SignedPresence } from '../engine/content/presence';
import { testLedger } from '../ledger/test-ledger';
import { FakeS3 } from '../storage/fake-s3-server';
import { keepForwarding } from './program-forward';
import { accountRecordPayload } from '../network/account-resolver';
import { sign } from '../engine/core/keys';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { receiptPayload, type ReadReceipt } from '../engine/content/read-receipts';
import { periodIndexAt, settlementPeriodMs } from '../engine/content/storage-settlement';
import { STORAGE_EPOCH_MS } from '../engine/content/provider-ledger';

const A = '/ip4/10.0.0.1/tcp/9090/ws/p2p/12D3KooWLxaSJvfHcAKZdH8Qfc1kRpqJQY3pBn5AbbCDLtBfnAp8';
const B = '/ip4/10.0.0.2/tcp/9090/ws/p2p/12D3KooWRtaM1nkJbGkn2FGU8oN8T7rn9nZBs6SxxgHEkzJJaAXS';
const KEY = { accessKeyId: 'AKIDNEURONPROGRAM', secretAccessKey: 'neuron/Program+Secret/0123456789/abcdefgh' };
const SCOPED = { accessKeyId: 'AKIDNEURONLIMITED', secretAccessKey: 'neuron/Limited+Secret/0123456789/abcdefgh' };

interface FakeRelay { base: string; peerId: string; blocks: Map<string, Block> }
let relays: FakeRelay[];
const relay = (addr: string): FakeRelay => ({ base: `http://${addr.split('/')[2]}:9092`, peerId: addr.split('/p2p/')[1]!, blocks: new Map() });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const realFetch = globalThis.fetch;
let fake: FakeS3 | undefined;
/** Signed account records the relays answer /resolve with, by pub. */
const accountRecords = new Map<string, Record<string, unknown>>();

/** The relays at the HTTP level; the fake S3 over the wire; nothing else is reached. */
async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (fake && url.origin === new URL(fake.url).origin) return realFetch(input, init);
  const r = relays.find(x => x.base === url.origin);
  if (!r) throw new TypeError('fetch failed');
  if (url.pathname === '/relay-info') return json({ peerId: r.peerId, generation: 0, operators: [] });
  if (url.pathname === '/pending-sends') {
    const own = [...r.blocks.values()].filter(b => b.accountId === url.searchParams.get('pub'));
    return json({ headIndex: Math.max(-1, ...own.map(b => b.index)), sends: [] });
  }
  if (url.pathname === '/resolve') {
    const rec = accountRecords.get(url.searchParams.get('pub') ?? '');
    return rec ? json(rec) : json({ error: 'not found' }, 404);
  }
  if (url.pathname === '/block') {
    const b = r.blocks.get(url.searchParams.get('hash') ?? '');
    return b ? json({ block: blockToBase64(b) }) : json({ error: 'not found' }, 404);
  }
  return json({ error: 'not found' }, 404);
}

let root: string;
let running: Running | undefined;
const browserKv = kv();

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'neuron-program-'));
  relays = [relay(A), relay(B)];
  (globalThis as Record<string, unknown>).__BOOTSTRAP_ADDRS__ = [A, B];
  vi.stubGlobal('fetch', fakeFetch);
  for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.stubGlobal('RTCPeerConnection', class extends EventTarget { close() {} });   // smoke's WebRTC is never used here
  h.onPublish = (_topic, data) => {
    const block = parseEngineBlockMessage(data, 0);
    if (block) for (const r of relays) r.blocks.set(block.hash, block);
  };
  fake = await FakeS3.start({
    bucket: 'shared', region: 'us-east-1', keys: { [KEY.accessKeyId]: KEY.secretAccessKey, [SCOPED.accessKeyId]: SCOPED.secretAccessKey },
    scopes: { [SCOPED.accessKeyId]: 'limited/' },
  });
});

afterEach(async () => {
  await running?.stop().catch(() => {}); running = undefined;
  await fake?.close(); fake = undefined;
  useKeyValueStore(browserKv);
  useNodeRecords((network) => new NeuronStore(network));
  useContentStore(() => new SmokeStore());
  useServerTransport(false);
  delete (globalThis as Record<string, unknown>).__BOOTSTRAP_ADDRS__;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

/** init, join and run on `prefix` of the bucket with `key`, as an operator does; resolves once run is serving. */
async function program(prefix: string, key: typeof KEY) {
  const credentialsFile = join(root, 'credentials.json');
  await fs.writeFile(credentialsFile, JSON.stringify(key), { mode: 0o600 });
  const cfg = parseConfig(JSON.stringify({
    dataDir: join(root, 'data'), markDir: join(root, 'marks'), offerGB: 1, relays: [A, B], localGB: 1,
    s3: { endpoint: fake!.url, bucket: 'shared', region: 'us-east-1', prefix, credentialsFile },
    budget: { period: 'day', downloadBytes: 'unlimited', reads: 'unlimited', writes: 'unlimited' },
  }), 'test');
  const logs: string[] = [], out: string[] = [];
  let answer = '';
  const io: ProgramIo = { out: s => out.push(s), readAnswer: async () => answer, log: m => logs.push(m), exit: () => {}, abort: () => {} };
  await initCommand(cfg, io);
  const ledger = testLedger();
  const main = generateKeyPair();
  await ledger.openAccount(main.pub, main, testIdentity(main.pub, `nid-${main.pub.slice(0, 8)}#0`));
  const rec = { pub: main.pub, username: `own${main.pub.slice(2, 8)}`, createdAt: 1, faceMapHash: '' };
  accountRecords.set(main.pub, { ...rec, _sig: sign(accountRecordPayload(rec as never), main.priv) });
  answer = ledger.answerJoinRequest(main.pub, main, out.join('').trim()).answer!;
  await joinCommand(cfg, io);
  running = await runCommand(cfg, io);
  const r = running;
  const status = async () => (await readStatus(statusEndpoint(cfg.dataDir)))!;
  /** A beacon as the node posts it now. */
  const beacon = async () => {
    const posted: SignedPresence[] = [];
    r.server.node.storage.setPresenceTransport({ post: async (env: SignedPresence) => { posted.push(env); }, fetch: async () => [] } as never);
    await vi.waitFor(() => expect(r.server.node.ledger.storageProviders.get(r.server.pub)?.capacityGB).toBe(1), { timeout: 20_000 });
    await r.server.node.storage.broadcastStorageStatsForLocalProviders();
    return posted.at(-1)!;
  };
  return { status, beacon, logs, main };
}

describe('run in front of an S3 account', () => {
  it('names the bucket\'s shared key in its beacons and says so in its status', async () => {
    const p = await program('node-a', KEY);
    await vi.waitFor(async () => expect((await p.status()).account).toMatchObject({ sharedKey: { known: true } }), { timeout: 10_000 });
    const priv = /key ([0-9a-f]{64})/.exec(fake!.objects.get(`.${GROUP_NOTE}`)!.toString())![1]!;
    // The device's key, then the account's.
    expect(provenGroups(await p.beacon(), 'testnet')).toEqual([expect.any(String), publicKeyFromPrivate(priv)]);
  }, 60_000);

  it('a key limited to its own prefix: no shared key, and the account still reads as answering, since the blocks are served', async () => {
    const p = await program('limited/node-b', SCOPED);
    await vi.waitFor(async () => expect((await p.status()).account).toMatchObject({ sharedKey: { known: false, problem: expect.stringMatching(/status 403/) } }), { timeout: 10_000 });
    expect((await p.status()).account).toMatchObject({ lastAnswer: { state: 'answering' } });
    expect(provenGroups(await p.beacon(), 'testnet')).toHaveLength(1);   // the device's key alone
  }, 60_000);
});

describe('run forwards the earnings to the account (D33.1)', () => {
  it('starts forwarding by itself, and its status says how much went and when', async () => {
    const p = await program('node-c', KEY);
    expect((await p.status()).lastForwarded).toBe('none yet');
    const s = running!.server;
    await vi.waitFor(() => { for (const r of relays) expect([...r.blocks.values()].some(b => b.accountId === s.pub && b.type === 'storage-register')).toBe(true); }, { timeout: 20_000 });
    // A settlement, saved and gossiped as the node's gate would.
    const keys = engineKeysFromAppPrivate(s.node.localKeys.get(s.pub)!.priv);
    const envelopes = [0, 1, 2].map(() => {
      const k = generateKeyPair();
      const r: ReadReceipt = { reader: k.pub, provider: s.pub, counter: 1, bytesTotal: 300 * 1024 * 1024, readsTotal: 1, lastLatencyMs: 10, ts: Date.now() };
      return { receipt: r, signature: sign(receiptPayload(r), k.priv) };
    });
    const settled = (await s.node.ledger.createStorageSettle(s.pub, keys, envelopes, periodIndexAt(Date.now(), settlementPeriodMs(STORAGE_EPOCH_MS)))).block!;
    await s.node.net.saveEngineBlock(settled);
    s.node.net.publishEngineBlock(settled);
    await vi.waitFor(() => { for (const r of relays) expect(r.blocks.has(settled.hash)).toBe(true); });
    // What run handed the loop is this node's forward.
    const deps = vi.mocked(keepForwarding).mock.calls.at(-1)![0];
    expect(await deps.forward()).toMatchObject({ sent: { amount: settled.amount } });
    const shown = (await p.status()).lastForwarded;
    expect(shown).toMatchObject({ amount: String(settled.amount), collected: 'not known' });
    expect(s.node.ledger.getAccountHead(s.pub)!.recipient).toBe(p.main.pub);
  }, 60_000);
});
