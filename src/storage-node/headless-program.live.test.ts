/**
 * The storage node program end to end, as an operator runs it, against a real local relay it spawns (LOCAL_ONLY +
 * TEST_FACE on the relay only, its own ports and data directory): init, join as a device of a local test account,
 * run, register, take a pushed block and serve it to a second Node peer over smoke, stop on a signal, start again,
 * kill -9 during a push. Opt-in, since it starts a relay with a judge worker:
 *   NEURON_LIVE_RELAY=1 npx vitest run src/storage-node/headless-program.live.test.ts
 * Ports: NEURON_LIVE_PORT (ws; tcp +1, http +2), default 19490; TURN on +288. Files: NEURON_LIVE_DIR, default the OS temp.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs, readdirSync, statSync } from 'node:fs';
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
import { SMOKE_BLOCK_PORT } from '../network/smoke/block-server';
import { BLOCKS_MARK } from './program-dirs';

// Before smoke is loaded below: the second Node peer reads and pushes over node-datachannel, as the program does.
installRtcGlobals(NativePeer as unknown as Parameters<typeof installRtcGlobals>[0]);

const LIVE = process.env.NEURON_LIVE_RELAY === '1';
const PORT = Number(process.env.NEURON_LIVE_PORT) || 19490;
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
function program(args: string[], stdin?: string): ChildProcess & { done: Promise<number>; text: () => string; out: () => string } {
  const wrapper = join(root, 'wrapper.mjs');
  const child = spawn(process.execPath, ['--import', 'tsx', wrapper, ...args], {
    cwd: resolve('.'), env: childEnv(), stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  }) as ChildProcess & { done: Promise<number>; text: () => string; out: () => string };
  let text = '', out = '';
  const take = (d: Buffer) => {
    text += String(d); output += String(d);
    if (process.env.NEURON_LIVE_VERBOSE) process.stdout.write(`[program] ${d}`);
  };
  child.stdout!.on('data', (d: Buffer) => { out += String(d); take(d); });
  child.stderr!.on('data', take);
  child.text = () => text;
  child.out = () => out;
  if (stdin !== undefined) child.stdin!.end(stdin); else child.stdin!.end();
  children.add(child);
  child.done = new Promise(ok => child.on('exit', (code) => { children.delete(child); ok(code ?? -1); }));
  return child;
}

const signalStop = (c: ChildProcess) => { if (process.platform === 'win32') c.send('SIGTERM'); else c.kill('SIGTERM'); };

describe.skipIf(!LIVE)('the storage node program on a local relay', () => {
  beforeAll(async () => {
    root = await fs.mkdtemp(join(process.env.NEURON_LIVE_DIR || tmpdir(), 'neuron-program-live-'));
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
    for (const close of closers.splice(0).reverse()) await close().catch(() => {});
    if (relay?.pid) spawnSync('taskkill', ['/pid', String(relay.pid), '/T', '/F']);
    if (process.platform !== 'win32') relay?.kill('SIGKILL');
    await sleep(500);
    if (!process.env.NEURON_LIVE_KEEP) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it('init, join, run, register, hold and serve a pushed block, stop, start again, survive kill -9 mid-push', async () => {
    const dataDir = join(root, 'data'), markDir = join(root, 'marks'), blocksDir = join(root, 'blocks-disk', 'blocks');
    const config = join(root, 'config.json');
    const writeConfig = (offerGB: number) => fs.writeFile(config, JSON.stringify({ dataDir, markDir, blocksDir, offerGB, relays: [relayAddr], label: 'box' }));
    const endpoint = statusEndpoint(dataDir);
    const status = (want: (f: StatusFigures) => boolean, what: string) =>
      waitFor(what, 60_000, async () => { const f = await readStatus(endpoint); return f && want(f) ? f : undefined; });
    const run = () => program(['run', '--config', config]);
    const stop = async (c: ReturnType<typeof run>) => {
      const t = performance.now();
      signalStop(c);
      const code = await c.done;
      return { code, ms: performance.now() - t };
    };
    await writeConfig(1);

    // Status with nothing running: exit 3, "not running".
    const idle = program(['status', '--config', config]);
    expect([await idle.done, idle.text()]).toEqual([3, 'not running\n']);

    const init = program(['init', '--config', config]);
    expect(await init.done).toBe(0);
    // The request alone, so it can be saved or pasted whole; the app's own lines go to the log.
    expect(init.out()).toMatch(/^neuron-join-request-v1 \S+ \S+ \S+ \S+\n$/);
    const request = init.out().trimEnd();
    expect(statSync(join(blocksDir, BLOCKS_MARK)).isFile()).toBe(true);

    // Not joined yet: run refuses with the code systemd does not restart on.
    const early = run();
    expect(await early.done).toBe(78);
    expect(early.text()).toMatch(/has not joined an account: run join first/);

    const owner = await localTestAccount();
    const answer = owner.answer(request);
    const join_ = program(['join', '--config', config], answer);
    expect(await join_.done).toBe(0);
    expect(join_.text()).toMatch(/joined as box/);

    let r = run();
    let f = await status(s => s.registered !== 'not known' && !!s.registered && s.registered.onRelays === true && s.relays.connected === 1, 'registration and the relay connected');
    expect(f.registered).toEqual({ capacityGB: 1, onRelays: true });
    expect(f.joined).toMatchObject({ as: 'box' });
    expect(f.relays).toEqual({ connected: 1, given: 1 });
    expect([f.blocksHeld, f.bytesHeld, f.bytesServedSinceStart, f.reachableFromOutside]).toEqual([0, 0, 0, 'not known']);
    expect(typeof f.diskFree).toBe('number');
    const pub = request.split(' ')[2]!;
    await waitFor('the register block on the relay', 30_000, async () => (await relayHead(pub)) === 1 ? true : undefined);
    // A new libp2p peer id at each start: the address beacons announce.
    let serverAddr = f.peerId as string;

    const pusher = await smokePeer('pusher');
    const reader = await smokePeer('reader');
    const { computeCID } = await import('../network/smoke/cid');
    const bytes = new Uint8Array(randomBytes(300_000));
    const cid = await computeCID(bytes);
    await waitFor('the push', 90_000, async () => { await pusher.pushBlock(serverAddr, cid, bytes, 20_000); return true; });
    const read = async () => computeCID(await waitFor('the read', 60_000, () => reader.fetchBlockFromProvider(serverAddr, cid, 20_000)));
    expect(await read()).toBe(cid);
    f = await status(s => s.blocksHeld === 1, 'the block counted');
    expect(f.bytesHeld).toBe(300_000);
    expect(f.bytesServedSinceStart).toBeGreaterThanOrEqual(300_000);

    // A peer that closes mid-block, and one whose request is nonsense: each ends its own request, not the program.
    const quitter = await smokePeer('quitter');
    const net = (quitter as unknown as { network: { Net: { connect(o: object): Promise<{ write(b: Uint8Array): Promise<void>; read(): Promise<Uint8Array | null>; close(): Promise<void> }> } } }).network.Net;
    const ask = async (body: string) => {
      const s = await waitFor('the quitter\'s channel', 60_000, () => net.connect({ hostname: serverAddr, port: SMOKE_BLOCK_PORT }));
      const b = new TextEncoder().encode(body), frame = new Uint8Array(8 + b.byteLength);
      new DataView(frame.buffer).setUint32(4, b.byteLength); frame.set(b, 8);
      await s.write(frame).catch(() => {});   // the answer may close the channel before the write returns
      return s;
    };
    await (await ask('nonsense')).read();
    const half = await ask(JSON.stringify({ url: `/block/${cid}`, method: 'GET', headers: {} }));
    let taken = 0;
    while (taken < 50_000) taken += (await half.read())!.byteLength;
    await quitter.stop();
    await sleep(6_000);
    expect(r.exitCode).toBeNull();
    expect(taken).toBeLessThan(200_000);
    expect(await read()).toBe(cid);
    expect(r.text()).not.toMatch(/unhandled/);

    // The status command itself, as an operator runs it.
    const st = program(['status', '--config', config, '--json']);
    expect(await st.done).toBe(0);
    expect(JSON.parse(st.text())).toMatchObject({ running: true, blocksHeld: 1, registered: { capacityGB: 1, onRelays: true } });

    // A second run on the same settings stops at the lock.
    const twice = run();
    expect(await twice.done).not.toBe(0);
    expect(twice.text()).toMatch(/index is in use by another process/);

    let stopped = await stop(r);
    expect(stopped.code).toBe(0);
    // Drained, not forced: the program's own fallback exits at 5 s (headless-program-main.ts).
    expect(stopped.ms).toBeLessThan(4_000);
    process.stdout.write(`MEASURED clean stop after serving: ${stopped.ms.toFixed(0)} ms\n`);

    // Started again: same chain (no second register for an unchanged offer), still holding and serving.
    r = run();
    f = await status(s => s.registered !== 'not known' && !!s.registered && s.registered.onRelays === true && s.blocksHeld === 1, 'the restart');
    serverAddr = f.peerId as string;
    expect(await relayHead(pub)).toBe(1);
    expect(f.bytesServedSinceStart).toBe(0);
    expect(await read()).toBe(cid);

    // kill -9 while a 1 MB push arrives, then start: consistent.
    const big = new Uint8Array(randomBytes(1_000_000));
    const bigCid = await computeCID(big);
    // A connection already open, so the kill lands while the bytes arrive, not during the dial.
    await waitFor('a warm connection', 60_000, async () => { await pusher.fetchBlockFromProvider(serverAddr, cid, 20_000); return true; });
    const pushing = pusher.pushBlock(serverAddr, bigCid, big, 20_000).then(() => 'pushed', (e: Error) => `push failed: ${e.message}`);
    await sleep(100);
    r.kill('SIGKILL');
    await r.done;
    const pushOutcome = await pushing;
    r = run();
    f = await status(s => typeof s.blocksHeld === 'number', 'the start after kill -9');
    serverAddr = f.peerId as string;
    const onDisk = filesUnder(blocksDir);
    expect(onDisk.filter(p => p.endsWith('.tmp'))).toEqual([]);
    const blocks = onDisk.filter(p => !p.endsWith(BLOCKS_MARK));
    expect(f.blocksHeld).toBe(blocks.length);
    expect(f.bytesHeld).toBe(blocks.reduce((n, p) => n + statSync(p).size, 0));
    expect(await read()).toBe(cid);
    let bigState = 'not held';
    if (f.blocksHeld === 2) {
      expect(await computeCID(await reader.fetchBlockFromProvider(serverAddr, bigCid, 20_000))).toBe(bigCid);
      bigState = 'held whole';
    } else {
      expect(f.blocksHeld).toBe(1);
      await expect(reader.fetchBlockFromProvider(serverAddr, bigCid, 20_000)).rejects.toThrow(/404/);
    }
    process.stdout.write(`kill -9 during a push: ${pushOutcome}; after the start the block is ${bigState}\n`);

    // A changed offer is registered again.
    stopped = await stop(r);
    expect(stopped.code).toBe(0);
    await writeConfig(2);
    r = run();
    f = await status(s => s.registered !== 'not known' && !!s.registered && s.registered.capacityGB === 2 && s.registered.onRelays === true, 'the revised offer');
    expect(await waitFor('the revision on the relay', 30_000, async () => (await relayHead(pub)) === 2 ? true : undefined)).toBe(true);
    expect((await stop(r)).code).toBe(0);

    // An offer the disk cannot hold, and blocks on a mount that is not there: refused, nothing written.
    await writeConfig(1e9);
    const huge = run();
    expect(await huge.done).toBe(78);
    expect(huge.text()).toMatch(/offerGB is 1000000000 GB, but the disk under .* has [\d.]+ GB free/);
    await writeConfig(2);
    await fs.rename(join(root, 'blocks-disk'), join(root, 'blocks-disk-away'));
    await fs.mkdir(blocksDir, { recursive: true });
    const unmounted = run();
    expect(await unmounted.done).toBe(1);
    expect(unmounted.text()).toMatch(/is not a blocks directory/);
    expect(readdirSync(blocksDir)).toEqual([]);

    // No log line carried the key, the request or the answer (each needle is checked to be findable first).
    const needles = [...await secretsOf(dataDir), request, answer, answer.split(' ').at(-1)!];
    for (const n of needles) expect(n.length).toBeGreaterThan(30);
    expect(init.text()).toContain(request);   // printed on stdout, once, by init: what the operator pastes
    const logs = output.replace(request, '');
    for (const n of needles) expect(logs.includes(n), `a log carried ${n.slice(0, 12)}…`).toBe(false);
  }, 600_000);

  // On the real clock, five minutes between two looks: some 30 minutes in all. NEURON_LIVE_TWIN=1 as well.
  it.skipIf(process.env.NEURON_LIVE_TWIN !== '1')('a copied disk run beside the original: one stops with 78, the other serves on, the chain is whole', async () => {
    const dirs = ['twin-data', 'twin-marks', 'twin-blocks'];
    const configOf = async (suffix: string) => {
      const [dataDir, markDir, blocksDir] = dirs.map(d => join(root, d + suffix)) as [string, string, string];
      const config = join(root, `twin${suffix}.json`);
      await fs.writeFile(config, JSON.stringify({ dataDir, markDir, blocksDir, offerGB: 1, relays: [relayAddr], label: 'twin' }));
      return { config, endpoint: statusEndpoint(dataDir) };
    };
    const one = await configOf('');
    const init = program(['init', '--config', one.config]);
    expect(await init.done).toBe(0);
    const request = init.out().trimEnd(), pub = request.split(' ')[2]!;
    expect(await program(['join', '--config', one.config], (await localTestAccount()).answer(request)).done).toBe(0);
    const registered = async (endpoint: string) => waitFor('the registration', 60_000, async () => {
      const f = await readStatus(endpoint);
      return f && f.registered !== 'not known' && f.registered && f.registered.onRelays === true ? f : undefined;
    });
    const first = program(['run', '--config', one.config]);
    await registered(one.endpoint);
    signalStop(first);
    expect(await first.done).toBe(0);
    for (const d of dirs) await fs.cp(join(root, d), join(root, `${d}-copy`), { recursive: true });
    const two = await configOf('-copy');

    const t = performance.now();
    const runs = [one, two].map(c => ({ ...c, run: program(['run', '--config', c.config]) }));
    for (const r of runs) await registered(r.endpoint);   // the start check lets both in: that is the hole
    const ended = await Promise.race(runs.map(r => r.run.done.then(code => ({ r, code }))));
    process.stdout.write(`MEASURED two copies found each other after ${((performance.now() - t) / 60_000).toFixed(1)} min\n`);
    expect(ended.code).toBe(78);
    expect(ended.r.run.text()).toMatch(/another copy of this node is running/);
    const left = runs.find(r => r !== ended.r)!;
    await sleep(6 * 60_000);   // one more look
    expect(left.run.exitCode).toBeNull();
    expect(await readStatus(left.endpoint)).toMatchObject({ running: true });
    expect(await relayHead(pub)).toBe(1);
    signalStop(left.run);
    expect(await left.run.done).toBe(0);
  }, 45 * 60_000);
});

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
