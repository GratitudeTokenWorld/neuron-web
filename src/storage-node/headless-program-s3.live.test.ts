/**
 * The storage node program in front of an S3 account (storage-node.md §6, step 9), end to end as an operator runs it:
 * a real local relay it spawns (LOCAL_ONLY + TEST_FACE on the relay only) and a fake S3 server in this process
 * (fake-s3-server.ts: signatures checked, faults on request). Init claims the bucket, join, run; pushes go to the
 * account, the disk keeps what is read, evicted blocks are read back through the account; an outage, a restart during
 * it, a used-up budget, a restart in that state, the next period, kill -9 during an upload, another node's init on the
 * same bucket; no log, status or error carries the key. Opt-in, since it starts a relay with a judge worker:
 *   NEURON_LIVE_RELAY=1 npx vitest run src/storage-node/headless-program-s3.live.test.ts
 * Ports: NEURON_LIVE_PORT (ws; tcp +1, http +2), default 19590; TURN on +288. Files: NEURON_LIVE_DIR, default the OS temp.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, promises as fs, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { RTCPeerConnection as NativePeer } from 'node-datachannel/polyfill';
import { installRtcGlobals } from './rtc-adapter';
import { generateKeyPair } from '../engine/core/keys';
import { identityPolicy } from '../engine/core/trusted-attesters';
import { encodeBlock, type Block } from '../engine/core/block';
import { encodeBlockMessage } from '../engine/core/block-codec';
import { EngineLedger } from '../ledger/engine-ledger';
import { requestTickets, devSyntheticJudgement } from '../network/judge-client';
import { syntheticDescriptor } from '../core/test-face';
import { topicEngineBlocks } from '../network/p2p/topics';
import { applyGossipsubCompat } from '../network/gossipsub-compat.js';
import { gossipSubAdapter, type PubsubLike } from '../network/node/peers';
import { readStatus, statusEndpoint, type StatusFigures } from './program-status';
import { openDataDir } from './data-dir';
import { BLOCKS_MARK } from './program-dirs';
import { BUDGET_FILE, OWNER_NOTE } from './program-account';
import { GROUP_NOTE } from './program-group';
import { PAUSED_FILE } from './program-pause';
import { pausedSinceOf } from '../engine/content/presence-pause';
import type { SignedPresence } from '../engine/content/presence';
import { FakeS3 } from '../storage/fake-s3-server';

// Before smoke is loaded below: the second Node peer reads and pushes over node-datachannel, as the program does.
installRtcGlobals(NativePeer as unknown as Parameters<typeof installRtcGlobals>[0]);

const LIVE = process.env.NEURON_LIVE_RELAY === '1';
const PORT = Number(process.env.NEURON_LIVE_PORT) || 19590;
const HTTP = `http://127.0.0.1:${PORT + 2}`;
const MAIN = resolve('src/storage-node/headless-program-main.ts');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const DEV_ENV = ['LOCAL_ONLY', 'TEST_FACE', 'STORAGE_TIMING', 'REQUIRED_ATTESTERS', 'RECALL_AFTER_MS'];

let root: string;
let relay: ChildProcess | null = null;
let relayAddr = '';
const attester = generateKeyPair();
const children = new Set<ChildProcess>();
const closers: Array<() => Promise<unknown>> = [];
/** Everything the program wrote, to check no secret reached a log. */
let output = '';
let fake: FakeS3 | undefined;

async function waitFor<T>(what: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try { const v = await probe(); if (v !== undefined) return v; } catch (e) { last = e; }
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}${last ? ` (${(last as Error).message})` : ''}`);
    await sleep(500);
  }
}

const relayHolds = async (hash: string) => (await fetch(`${HTTP}/block?hash=${hash}&network=testnet`)).ok;
const servedBeacon = async (pub: string) =>
  ((await (await fetch(`${HTTP}/presence?pub=${pub}&network=testnet`)).json()) as { beacons: SignedPresence[] }).beacons[0];
const relayHead = async (pub: string) => ((await (await fetch(`${HTTP}/pending-sends?pub=${pub}&network=testnet`)).json()) as { headIndex: number }).headIndex;

/** The owner's browser: an account opened on a synthetic face, its open gossiped to the relay. */
async function localTestAccount(): Promise<{ answer(request: string): string }> {
  const main = generateKeyPair();
  const tickets = await requestTickets([HTTP], 'testnet', main, new Set([attester.pub]), 1);
  if ('error' in tickets) throw new Error(tickets.error);
  const judged = await devSyntheticJudgement(tickets, `owner${Date.now() % 1e6}`, syntheticDescriptor(`program-${main.pub}`));
  if (!judged.ok || !('attestation' in judged) || !judged.attestation) throw new Error(`no attestation: ${JSON.stringify(judged)}`);
  const ledger = new EngineLedger('testnet', undefined, identityPolicy('testnet', [attester.pub], 1));
  const open = await ledger.openAccount(main.pub, main, { nullifier: judged.nullifier!, attestations: [judged.attestation] });
  const lp = await libp2pOnRelay();
  try {
    const pubsub = lp.services.pubsub as unknown as { subscribe(t: string): void; publish(t: string, d: Uint8Array): Promise<unknown> };
    const topic = topicEngineBlocks('testnet', (open as Block).shard);
    pubsub.subscribe(topic);
    await waitFor('the relay to archive the open', 30_000, async () => {
      await pubsub.publish(topic, encodeBlockMessage(0, encodeBlock(open))).catch(() => {});
      await sleep(1_000);
      return await relayHolds(open.hash) ? true : undefined;
    });
  } finally { await lp.stop(); }
  return {
    answer: (request) => {
      const r = ledger.answerJoinRequest(main.pub, main, request);
      if (!r.answer) throw new Error(r.error);
      return r.answer;
    },
  };
}

async function libp2pOnRelay() {
  const peerId = relayAddr.split('/p2p/')[1]!;
  applyGossipsubCompat();
  const lp = await createLibp2p({
    transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()],
    services: {
      identify: identify(),
      pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, directPeers: [{ id: peerIdFromString(peerId), addrs: [multiaddr(`/ip4/127.0.0.1/tcp/${PORT}/ws`)] }] }) as unknown as () => unknown,
    },
  });
  await lp.dial(multiaddr(relayAddr) as unknown as Parameters<typeof lp.dial>[0]);
  return lp;
}

/** A Node peer on the relay with the app's SmokeStore over a disk, as serve-local.mts uses one. */
async function smokePeer(name: string) {
  const { SmokeStore } = await import('../network/smoke-store');
  const { ServedBlocks } = await import('./block-store-served');
  const { RecordDir } = await import('./file-records-dir');
  const { FileSystemBackend } = await import('../storage/fs-backend');
  const lp = await libp2pOnRelay();
  const blocks = await ServedBlocks.open(new FileSystemBackend(join(root, name, 'blocks')), { dir: join(root, name, 'index'), limitBytes: 64 << 20 });
  const store = new SmokeStore({ blocks, records: await RecordDir.open(join(root, name, 'records')) });
  await store.start(gossipSubAdapter(lp.services.pubsub as unknown as PubsubLike, lp.peerId.toString(), 'testnet'));
  closers.push(async () => { await store.stop(); await blocks.close(); await lp.stop(); });
  return store;
}

const childEnv = () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of DEV_ENV) delete env[k];
  return env;
};

/** The program as systemd runs it; on Windows a signal cannot be sent, so the wrapper raises it on request. */
function program(args: string[], stdin?: string): ChildProcess & { done: Promise<number>; text: () => string } {
  const wrapper = join(root, 'wrapper.mjs');
  const child = spawn(process.execPath, ['--import', 'tsx', wrapper, ...args], {
    cwd: resolve('.'), env: childEnv(), stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  }) as ChildProcess & { done: Promise<number>; text: () => string };
  let text = '';
  const take = (d: Buffer) => {
    text += String(d); output += String(d);
    if (process.env.NEURON_LIVE_VERBOSE) process.stdout.write(`[program] ${d}`);
  };
  child.stdout!.on('data', take);
  child.stderr!.on('data', take);
  child.text = () => text;
  if (stdin !== undefined) child.stdin!.end(stdin); else child.stdin!.end();
  children.add(child);
  child.done = new Promise(ok => child.on('exit', (code) => { children.delete(child); ok(code ?? -1); }));
  return child;
}

const signalStop = (c: ChildProcess) => { if (process.platform === 'win32') c.send('SIGTERM'); else c.kill('SIGTERM'); };

describe.skipIf(!LIVE)('the storage node program in front of an S3 account, on a local relay', () => {
  beforeAll(async () => {
    root = await fs.mkdtemp(join(process.env.NEURON_LIVE_DIR || tmpdir(), 'neuron-program-s3-live-'));
    await fs.writeFile(join(root, 'wrapper.mjs'),
      // The channel must not keep the process alive: the program ends by draining (headless-program-main.ts).
      `process.on('message', (m) => { if (m === 'SIGTERM') process.emit('SIGTERM'); });\nprocess.channel?.unref();\n`
      + `await import(${JSON.stringify(pathToFileURL(MAIN).href)});\n`);
    await fs.mkdir(join(root, 'relay'));
    await fs.writeFile(join(root, 'relay', '.relay-generation.json'), '9');
    await fs.writeFile(join(root, 'attester.json'), JSON.stringify({ priv: attester.priv }));
    relay = spawn(process.execPath, ['--import', 'tsx', 'relay/server.ts'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, PORT: String(PORT), TURN_PORT: String(PORT + 288), RELAY_DATA_DIR: join(root, 'relay'),
        ATTESTER_KEY_FILE: join(root, 'attester.json'), LOCAL_ONLY: '1', TEST_FACE: '1', PEER_RELAYS: '', JUDGE_WORKERS: '1',
      },
    });
    relay.stdout!.on('data', (d: Buffer) => { if (process.env.NEURON_LIVE_VERBOSE) process.stdout.write(`[relay] ${d}`); });
    relay.stderr!.on('data', (d: Buffer) => { if (process.env.NEURON_LIVE_VERBOSE) process.stderr.write(`[relay] ${d}`); });
    const info = await waitFor('the relay', 90_000, async () => {
      const j = await (await fetch(`${HTTP}/relay-info`)).json() as { peerId?: string; ready?: boolean; generation?: number };
      const judge = await (await fetch(`${HTTP}/judge/status`)).json() as { judging?: boolean };
      return j.peerId && j.ready !== false && judge.judging ? j : undefined;
    });
    // The network's conditions, not a fresh one's: the live relays state reset generation 9.
    expect(info.generation).toBe(9);
    relayAddr = `/ip4/127.0.0.1/tcp/${PORT}/ws/p2p/${info.peerId}`;
  }, 120_000);

  afterAll(async () => {
    for (const c of children) c.kill('SIGKILL');
    await fake?.close();
    for (const close of closers.splice(0).reverse()) await close().catch(() => {});
    if (relay?.pid) spawnSync('taskkill', ['/pid', String(relay.pid), '/T', '/F']);
    if (process.platform !== 'win32') relay?.kill('SIGKILL');
    await sleep(500);
    if (!process.env.NEURON_LIVE_KEEP) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it('init claims the bucket; pushes reach the account; read back after eviction; outage; budget; next period; kill -9 mid-upload; the key in no log', async () => {
    const KEY = { accessKeyId: 'AKIDLIVEPROGRAMTEST', secretAccessKey: 'live/Program+Secret/0123456789/abcdefghij' };
    fake = await FakeS3.start({ bucket: 'neuron-live', region: 'us-east-1', keys: { [KEY.accessKeyId]: KEY.secretAccessKey } });
    const f = fake;
    const dataDir = join(root, 'data'), markDir = join(root, 'marks'), blocksDir = join(root, 'data', 'blocks');
    const keyFile = join(root, 's3-key.json');
    await fs.writeFile(keyFile, JSON.stringify(KEY));
    if (process.platform !== 'win32') chmodSync(keyFile, 0o600);
    const config = join(root, 'config.json');
    const writeConfig = (budget: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => fs.writeFile(config, JSON.stringify({
      dataDir, markDir, blocksDir, offerGB: 1, relays: [relayAddr], label: 'box',
      s3: { endpoint: f.url, bucket: 'neuron-live', region: 'us-east-1', prefix: 'box', credentialsFile: keyFile },
      // One and a half blocks of 300 KB: the disk keeps the last one read, the account all of them.
      localGB: 450_000 / 2 ** 30,
      budget: { period: 'day', downloadBytes: 'unlimited', reads: 'unlimited', writes: 'unlimited', ...budget },
      ...over,
    }));
    const endpoint = statusEndpoint(dataDir);
    const status = (want: (s: StatusFigures) => boolean, what: string) =>
      waitFor(what, 60_000, async () => { const s = await readStatus(endpoint); return s && want(s) ? s : undefined; });
    const statusTexts: string[] = [];
    const run = () => program(['run', '--config', config]);
    const stop = async (c: ReturnType<typeof run>) => { signalStop(c); return c.done; };
    const objects = () => [...f.objects.keys()].filter(k => !k.endsWith(OWNER_NOTE) && k !== `.${GROUP_NOTE}`).sort();
    const localBlocks = () => filesUnder(blocksDir).filter(p => !p.endsWith(BLOCKS_MARK)).sort();
    const ready = (s: StatusFigures) => s.registered !== 'not known' && !!s.registered && s.registered.onRelays === true;
    await writeConfig();

    // The key in the unit's environment is refused before anything starts.
    const envKey = spawn(process.execPath, ['--import', 'tsx', join(root, 'wrapper.mjs'), 'init', '--config', config],
      { cwd: resolve('.'), env: { ...childEnv(), AWS_SECRET_ACCESS_KEY: 'not-this-way' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let envText = '';
    envKey.stderr!.on('data', (d: Buffer) => { envText += d; });
    expect(await new Promise(ok => envKey.on('exit', ok))).toBe(78);
    expect(envText).toMatch(/the account's key is in the environment \(AWS_SECRET_ACCESS_KEY\)/);
    expect(envText).not.toMatch(/not-this-way/);

    const init = program(['init', '--config', config]);
    expect(await init.done).toBe(0);
    expect(f.objects.get(`box/${OWNER_NOTE}`)?.toString()).toMatch(/^neuron blocks bucket\nnode [0-9a-f]{32}\n$/);
    const request = init.text().split('\n').find(l => l.startsWith('neuron-join-request-v1 '))!;
    const owner = await localTestAccount();
    const answer = owner.answer(request);
    expect(await program(['join', '--config', config], answer).done).toBe(0);

    let r = run();
    let s = await status(x => ready(x) && x.account !== null && x.account.bytesInAccount === 0, 'registration, the account listed');
    expect(s.account).toMatchObject({ endpoint: f.url, bucket: 'neuron-live', prefix: 'box', lastAnswer: { state: 'answering' }, bytesOnDisk: 0 });
    await status(x => x.account !== null && x.account.sharedKey !== 'not known' && x.account.sharedKey.known, 'the shared key');
    expect(f.objects.get(`.${GROUP_NOTE}`)?.toString()).toMatch(/^neuron storage group\nkey [0-9a-f]{64}\n$/);
    expect(s.paused).toEqual({ paused: false, reasons: [] });
    let serverAddr = s.peerId as string;

    const pusher = await smokePeer('pusher');
    const reader = await smokePeer('reader');
    const { computeCID } = await import('../network/smoke/cid');
    const blocks = await Promise.all([0, 1, 2].map(async () => { const bytes = new Uint8Array(randomBytes(300_000)); return { bytes, cid: await computeCID(bytes) }; }));
    for (const b of blocks) await waitFor('a push', 90_000, async () => { await pusher.pushBlock(serverAddr, b.cid, b.bytes, 20_000); return true; });
    expect(objects()).toHaveLength(3);
    expect(localBlocks().length).toBeLessThanOrEqual(1);
    const read = async (cid: string) => computeCID(await waitFor('a read', 60_000, () => reader.fetchBlockFromProvider(serverAddr, cid, 20_000)));
    const getsBefore = f.log.filter(l => l.method === 'GET' && !l.list && !l.note).length;
    for (const b of blocks) expect(await read(b.cid)).toBe(b.cid);
    // What an owner's data check asks for (storage/data-checks.ts): a few bytes at any place, exactly those.
    for (const b of blocks) for (const at of [0, 123_457, 300_000 - 16_384]) {
      expect(Buffer.compare(await reader.fetchRangeFromProvider(serverAddr, b.cid, at, at + 16_384), b.bytes.subarray(at, at + 16_384))).toBe(0);
    }
    expect(f.log.filter(l => l.method === 'GET' && !l.list && !l.note).length).toBeGreaterThanOrEqual(getsBefore + 2);
    s = await status(x => x.blocksHeld === 3, 'three blocks held');
    expect(s.account).toMatchObject({ bytesInAccount: 900_000 });
    statusTexts.push(JSON.stringify(s));
    const hex = (b: { bytes: Uint8Array }) => createHash('sha256').update(b.bytes).digest('hex');
    const onDisk = () => blocks.filter(b => localBlocks().some(p => p.endsWith(hex(b))));
    const offDisk = () => blocks.filter(b => !localBlocks().some(p => p.endsWith(hex(b))));

    // An outage while running: the disk still served, 503 for the rest, nothing forgotten.
    f.faults = [{ fault: { kind: 'reset' } }];
    await expect(reader.fetchBlockFromProvider(serverAddr, offDisk()[0]!.cid, 20_000)).rejects.toThrow(/503/);
    const hot = onDisk()[0];
    if (hot) expect(await read(hot.cid)).toBe(hot.cid);
    s = await status(x => x.account !== null && x.account.lastAnswer !== 'not known' && x.account.lastAnswer.state === 'silent', 'the outage in the status');
    expect(s.blocksHeld).toBe(3);
    statusTexts.push(JSON.stringify(s));

    // A restart during the outage: exit 1 (systemd retries), and nothing changed anywhere.
    expect(await stop(r)).toBe(0);
    const before = { objects: objects(), disk: localBlocks(), index: await indexFiles(dataDir) };
    const down = run();
    expect(await down.done).toBe(1);
    expect(down.text()).toMatch(/could not be asked .*nothing was changed; trying again at the next start/);
    expect({ objects: objects(), disk: localBlocks(), index: await indexFiles(dataDir) }).toEqual(before);
    f.faults = [];
    r = run();
    s = await status(x => ready(x) && x.blocksHeld === 3, 'the start after the outage');
    serverAddr = s.peerId as string;
    for (const b of blocks) expect(await read(b.cid)).toBe(b.cid);

    // The read limit used up: kept, the disk served, 503 for the rest, nothing new taken, nothing deleted; across a restart.
    expect(await stop(r)).toBe(0);
    await writeConfig({ reads: 2 });
    r = run();
    s = await status(x => ready(x) && x.paused.paused, 'the pause');
    serverAddr = s.peerId as string;
    // Owners learn it from the beacon the relay serves (D33.3), dated from when it began.
    const saidSince = await waitFor('the pause in the relay\'s beacon', 30_000, async () => {
      const b = await servedBeacon(request.split(' ')[2]!);
      return b && pausedSinceOf(b, 'testnet');
    });
    expect(saidSince).toBe((JSON.parse(await fs.readFile(join(dataDir, 'index', PAUSED_FILE), 'utf8')) as { since: number }).since);
    expect(s.paused.reasons).toEqual([{ why: 'budget', counter: 'reads', resetsAt: expect.stringMatching(/T00:00:00.000Z$/) }]);
    expect(s.blocksHeld).toBe(3);
    const st = program(['status', '--config', config]);
    expect(await st.done).toBe(0);
    expect(st.text()).toMatch(/paused:\s+yes: the account's read request limit is used up until/);
    expect(st.text()).toMatch(/account reads:\s+\d+ of 2 used, 0 left/);
    statusTexts.push(st.text());
    await expect(reader.fetchBlockFromProvider(serverAddr, offDisk()[0]!.cid, 20_000)).rejects.toThrow(/503/);
    const kept = onDisk()[0];
    if (kept) expect(await read(kept.cid)).toBe(kept.cid);
    const extra = new Uint8Array(randomBytes(50_000));
    await expect(pusher.pushBlock(serverAddr, await computeCID(extra), extra, 20_000)).rejects.toThrow(/503/);
    expect(objects()).toEqual(before.objects);
    expect(f.log.some(l => l.method === 'DELETE')).toBe(false);

    // The next period, as a restart finds it: the count's period has ended.
    expect(await stop(r)).toBe(0);
    const budgetFile = join(dataDir, 'index', BUDGET_FILE);
    const saved = JSON.parse(await fs.readFile(budgetFile, 'utf8')) as { start: number };
    expect(saved).toMatchObject({ counted: { reads: expect.any(Number) } });
    await fs.writeFile(budgetFile, JSON.stringify({ ...saved, start: saved.start - 86_400_000 }));
    r = run();
    s = await status(x => ready(x) && !x.paused.paused && x.blocksHeld === 3, 'the next period');
    serverAddr = s.peerId as string;
    const cold = offDisk()[0]!;
    expect(await read(cold.cid)).toBe(cold.cid);

    // kill -9 while the account holds an upload it has not answered: the restart adopts it, and serves it.
    await writeConfig();
    expect(await stop(r)).toBe(0);
    r = run();
    s = await status(x => ready(x), 'the start before the kill');
    serverAddr = s.peerId as string;
    await waitFor('a warm connection', 60_000, async () => { await pusher.fetchBlockFromProvider(serverAddr, blocks[0]!.cid, 20_000); return true; });
    const big = new Uint8Array(randomBytes(400_000));
    const bigCid = await computeCID(big);
    const killed = new Promise<void>(go => {
      f.faults = [{ fault: { kind: 'store-then-stall' }, match: q => q.method === 'PUT' && !q.note, times: 1 }];
      f.onRequest = (q) => { if (q.method === 'PUT' && !q.note) { f.onRequest = undefined; setTimeout(() => { r.kill('SIGKILL'); go(); }, 100); } };
    });
    const pushing = pusher.pushBlock(serverAddr, bigCid, big, 20_000).then(() => 'pushed', (e: Error) => `push failed: ${e.message}`);
    await killed;
    await r.done;
    f.release();
    f.faults = [];
    const pushOutcome = await pushing;
    expect(objects()).toHaveLength(4);
    r = run();
    s = await status(x => ready(x) && typeof x.blocksHeld === 'number', 'the start after kill -9');
    serverAddr = s.peerId as string;
    expect(s.blocksHeld).toBe(4);
    expect(filesUnder(blocksDir).filter(p => p.endsWith('.tmp'))).toEqual([]);
    expect(await computeCID(await reader.fetchBlockFromProvider(serverAddr, bigCid, 20_000))).toBe(bigCid);
    process.stdout.write(`kill -9 during an upload the account stored: ${pushOutcome}; after the start the block is held and served\n`);
    statusTexts.push(JSON.stringify(s));
    expect(await stop(r)).toBe(0);

    // A second node given the same bucket and prefix: its init is refused, and the first node's objects stay.
    const other = join(root, 'other.json');
    await fs.writeFile(other, JSON.stringify({
      dataDir: join(root, 'data2'), markDir: join(root, 'marks2'), offerGB: 1, relays: [relayAddr], label: 'box2',
      s3: { endpoint: f.url, bucket: 'neuron-live', region: 'us-east-1', prefix: 'box', credentialsFile: keyFile },
      localGB: 0.001, budget: { period: 'day', downloadBytes: 'unlimited', reads: 'unlimited', writes: 'unlimited' },
    }));
    const second = program(['init', '--config', other]);
    expect(await second.done).toBe(78);
    expect(second.text()).toMatch(/holds the blocks of another node/);
    expect(objects()).toHaveLength(4);

    // No log line, status or error carried the key, nor the device's keys; each needle can be found where it is.
    const keyText = await fs.readFile(keyFile, 'utf8');
    for (const n of [KEY.secretAccessKey, KEY.accessKeyId]) expect(keyText.includes(n)).toBe(true);
    const groupKey = /key ([0-9a-f]{64})/.exec(f.objects.get(`.${GROUP_NOTE}`)?.toString() ?? '')?.[1];
    expect(groupKey).toBeDefined();
    const needles = [KEY.secretAccessKey, KEY.accessKeyId, 'Signature=', 'AWS4-HMAC', groupKey!, ...await secretsOf(dataDir)];
    const seen = `${output.replace(request, '')}\n${statusTexts.join('\n')}`;
    expect(seen.length).toBeGreaterThan(1000);
    for (const n of needles) expect(seen.includes(n), `a log or status carried ${n.slice(0, 8)}…`).toBe(false);
  }, 900_000);
});

async function indexFiles(dataDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const n of await fs.readdir(join(dataDir, 'index'))) if (n.startsWith('space.')) out[n] = await fs.readFile(join(dataDir, 'index', n), 'utf8');
  return out;
}

/** Every form of the device's private keys, from the data directory (the program must not be running). */
async function secretsOf(dataDir: string): Promise<string[]> {
  const dir = await openDataDir(dataDir);
  try {
    const keys = JSON.parse(dir.kv.get('storage_node_key_testnet')!) as { priv: string; epriv: string; pqPriv?: string; pqKemPriv?: string };
    const { engineKeysFromAppPrivate } = await import('../ledger/key-bridge');
    const jwkD = (b64: string) => (JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as { d: string }).d;
    return [keys.priv, keys.epriv, jwkD(keys.priv), jwkD(keys.epriv), engineKeysFromAppPrivate(keys.priv).priv,
      ...[keys.pqPriv, keys.pqKemPriv].filter((k): k is string => !!k).map(k => k.slice(0, 64))];
  } finally { await dir.close(); }
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p)); else out.push(p);
  }
  return out;
}
