/**
 * startServerNode against a real local relay it spawns (LOCAL_ONLY + TEST_FACE, its own ports and data directory):
 * join as a device of a local test account, register as a provider, restart, and the refusals. Opt-in, since it
 * starts a relay with a judge worker: NEURON_LIVE_RELAY=1 npx vitest run src/storage-node/headless-node.live.test.ts
 * Ports: NEURON_LIVE_PORT (ws; tcp +1, http +2), default 19190; TURN on NEURON_LIVE_PORT + 288. Files: NEURON_LIVE_DIR, default the OS temp.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { startServerNode, type ServerNode } from './headless-node';
import { noBlocks } from './headless-no-blocks';
import { generateKeyPair } from '../engine/core/keys';
import { identityPolicy } from '../engine/core/trusted-attesters';
import { encodeBlock, type Block } from '../engine/core/block';
import { encodeBlockMessage } from '../engine/core/block-codec';
import { EngineLedger } from '../ledger/engine-ledger';
import { requestTickets, devSyntheticJudgement } from '../network/judge-client';
import { syntheticDescriptor } from '../core/test-face';
import { topicEngineBlocks } from '../network/p2p/topics';
import { applyGossipsubCompat } from '../network/gossipsub-compat.js';
import { pausedSinceOf } from '../engine/content/presence-pause';
import type { SignedPresence } from '../engine/content/presence';

const LIVE = process.env.NEURON_LIVE_RELAY === '1';
const PORT = Number(process.env.NEURON_LIVE_PORT) || 19190;
const HTTP = `http://127.0.0.1:${PORT + 2}`;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let root: string;
let relay: ChildProcess | null = null;
let relayAddr = '';
const attester = generateKeyPair();
let running: ServerNode | null = null;

async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await probe().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

const relayHolds = async (hash: string) => (await fetch(`${HTTP}/block?hash=${hash}&network=testnet`)).ok;
/** What the relay serves of `pub`'s presence, as any owner asking it reads it. */
const servedBeacon = async (pub: string) =>
  ((await (await fetch(`${HTTP}/presence?pub=${pub}&network=testnet`)).json()) as { beacons: SignedPresence[] }).beacons[0];
const relayHead = async (pub: string) => ((await (await fetch(`${HTTP}/pending-sends?pub=${pub}&network=testnet`)).json()) as { headIndex: number }).headIndex;

/** The owner's browser: an account opened on a synthetic face, its open gossiped to the relay. */
async function localTestAccount(): Promise<{ answer(request: string): string }> {
  const main = generateKeyPair();
  const tickets = await requestTickets([HTTP], 'testnet', main, new Set([attester.pub]), 1);
  if ('error' in tickets) throw new Error(tickets.error);
  const judged = await devSyntheticJudgement(tickets, `owner${Date.now() % 1e6}`, syntheticDescriptor(`headless-${main.pub}`));
  if (!judged.ok || !('attestation' in judged) || !judged.attestation) throw new Error(`no attestation: ${JSON.stringify(judged)}`);
  const ledger = new EngineLedger('testnet', undefined, identityPolicy('testnet', [attester.pub], 1));
  const open = await ledger.openAccount(main.pub, main, { nullifier: judged.nullifier!, attestations: [judged.attestation] });
  await gossipToRelay(open);
  return {
    answer: (request) => {
      const r = ledger.answerJoinRequest(main.pub, main, request);
      if (!r.answer) throw new Error(r.error);
      return r.answer;
    },
  };
}

async function gossipToRelay(block: Block): Promise<void> {
  const peerId = relayAddr.split('/p2p/')[1]!;
  applyGossipsubCompat();
  const client = await createLibp2p({
    transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
    services: {
      identify: identify(),
      pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, directPeers: [{ id: peerIdFromString(peerId), addrs: [multiaddr(`/ip4/127.0.0.1/tcp/${PORT}/ws`)] }] }) as unknown as () => unknown,
    },
  });
  try {
    await client.dial(multiaddr(relayAddr) as unknown as Parameters<typeof client.dial>[0]);
    const pubsub = client.services.pubsub as { subscribe(t: string): void; publish(t: string, d: Uint8Array): Promise<unknown> };
    // A relay joins a shard's topic only once a peer subscribes to it (relay/topic-mirror.ts).
    const topic = topicEngineBlocks('testnet', block.shard);
    pubsub.subscribe(topic);
    await waitFor('the relay to archive the open', 30_000, async () => {
      await pubsub.publish(topic, encodeBlockMessage(0, encodeBlock(block))).catch(() => {});
      await sleep(1_000);
      return await relayHolds(block.hash) ? true : undefined;
    });
  } finally { await client.stop(); }
}

describe.skipIf(!LIVE)('a server node on a local relay', () => {
  beforeAll(async () => {
    root = await fs.mkdtemp(join(process.env.NEURON_LIVE_DIR || tmpdir(), 'neuron-headless-live-'));
    await fs.mkdir(join(root, 'relay'));
    // A network that was reset before, as the testnet is: a new server must take its epoch, not refuse it.
    await fs.writeFile(join(root, 'relay', '.relay-generation.json'), '9');
    await fs.writeFile(join(root, 'attester.json'), JSON.stringify({ priv: attester.priv }));
    relay = spawn(process.execPath, ['--import', 'tsx', 'relay/server.ts'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, PORT: String(PORT), TURN_PORT: String(PORT + 288), RELAY_DATA_DIR: join(root, 'relay'),
        ATTESTER_KEY_FILE: join(root, 'attester.json'), LOCAL_ONLY: '1', TEST_FACE: '1', PEER_RELAYS: '', JUDGE_WORKERS: '1',
        ...(process.env.NEURON_LIVE_VERBOSE ? { DEBUG_ARCHIVE: '1' } : {}),
      },
    });
    relay.stdout!.on('data', (d: Buffer) => { if (process.env.NEURON_LIVE_VERBOSE) process.stdout.write(`[relay] ${d}`); });
    relay.stderr!.on('data', (d: Buffer) => { if (process.env.NEURON_LIVE_VERBOSE) process.stderr.write(`[relay] ${d}`); });
    const info = await waitFor('the relay', 90_000, async () => {
      const j = await (await fetch(`${HTTP}/relay-info`)).json() as { peerId?: string; ready?: boolean };
      const judge = await (await fetch(`${HTTP}/judge/status`)).json() as { judging?: boolean };
      return j.peerId && j.ready !== false && judge.judging ? j : undefined;
    });
    relayAddr = `/ip4/127.0.0.1/tcp/${PORT}/ws/p2p/${info.peerId}`;
  }, 120_000);

  afterAll(async () => {
    await running?.stop().catch(() => {});
    // The relay's judge workers are its children: end the whole tree, this one only.
    if (relay?.pid) spawnSync('taskkill', ['/pid', String(relay.pid), '/T', '/F']);
    if (process.platform !== 'win32') relay?.kill('SIGKILL');
    await sleep(500);
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it('joins, registers, restarts on the same chain; an older copy, a missing relay list and an unreadable file stop it', async () => {
    const dataDir = join(root, 'data'), markDir = join(root, 'marks');
    const start = async (init = false, relays = [relayAddr]) =>
      (running = await startServerNode({ dataDir, markDir, init, relays, contentStore: noBlocks }));
    const stop = async () => { await running!.stop(); running = null; };

    const owner = await localTestAccount();
    let s = await start(true);
    const pub = s.pub;
    expect(await s.join(owner.answer(s.joinRequest('box')))).toEqual({ ok: true });
    expect(await relayHead(pub)).toBe(0);
    expect((s.node.net as unknown as { generation: number }).generation).toBe(9);
    await stop();
    await fs.cp(dataDir, join(root, 'after-join'), { recursive: true });

    s = await start();
    expect(await s.registerProvider(1)).toEqual({ ok: true });
    const chain = s.node.ledger.getAccountChain(pub);
    expect(chain.map(b => b.type)).toEqual(['sub-open', 'storage-register']);
    await stop();

    // Same key, same chain, and the relay holds exactly it: no fork.
    s = await start();
    expect(s.pub).toBe(pub);
    expect(s.node.ledger.getAccountChain(pub).map(b => b.hash)).toEqual(chain.map(b => b.hash));
    expect(await relayHead(pub)).toBe(1);
    for (const b of chain) expect(await relayHolds(b.hash)).toBe(true);
    await stop();

    await fs.rm(dataDir, { recursive: true });
    await fs.cp(join(root, 'after-join'), dataDir, { recursive: true });
    await expect(start()).rejects.toThrow(/refusing to write \(behind\)/);

    await expect(start(false, [])).rejects.toThrow('no relays given');

    const log = join(dataDir, 'records-testnet.log');
    const lines = (await fs.readFile(log, 'utf8')).split('\n');
    lines.splice(1, 0, 'not json');
    await fs.writeFile(log, lines.join('\n'));
    await expect(start()).rejects.toThrow(/unreadable/);
  }, 240_000);

  it('a paused server (D33.3): the relay serves its pause as signed, the first start stands, and it is lifted the same way', async () => {
    // Reads as started, with an address, so the node posts beacons; it still holds and stores nothing.
    const addressed = () => new Proxy(noBlocks(), {
      get: (t, k) => k === 'isStarted' ? () => true : k === 'getSmokeHostname' ? async () => 'live-test-addr' : Reflect.get(t, k),
    });
    const owner = await localTestAccount();
    const s = running = await startServerNode({
      dataDir: join(root, 'paused'), markDir: join(root, 'paused-marks'), init: true, relays: [relayAddr], contentStore: addressed,
    });
    expect(await s.join(owner.answer(s.joinRequest('box')))).toEqual({ ok: true });
    expect(await s.registerProvider(1)).toEqual({ ok: true });
    expect((s.node.net as unknown as { generation: number }).generation).toBe(9);

    const since = Date.now() - 60_000;
    s.setPaused(since);
    s.setPaused(Date.now());   // said again: changes nothing
    const served = await waitFor('the relay to serve the pause', 30_000, async () => {
      const b = await servedBeacon(s.pub);
      return b && pausedSinceOf(b, 'testnet') !== undefined ? b : undefined;
    });
    expect(pausedSinceOf(served, 'testnet')).toBe(since);
    expect(served.beacon.smokeAddr).toBe('live-test-addr');
    s.setPaused(undefined);
    await waitFor('the relay to serve a beacon without it', 30_000, async () => {
      const b = await servedBeacon(s.pub);
      return b && b.beacon.ts > served.beacon.ts && pausedSinceOf(b, 'testnet') === undefined ? true : undefined;
    });
    await running.stop(); running = null;
  }, 240_000);
});
