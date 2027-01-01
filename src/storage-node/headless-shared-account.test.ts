import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const wire = vi.hoisted(() => ({ deviceKey: undefined as { pub: string; priv: string } | undefined }));
vi.mock('../network/node/device', () => ({
  getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => wire.deviceKey,
}));

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageManager } from '../network/storage-manager';
import { generateKeyPair as appKeyPair } from '../core/crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { testLedger } from '../ledger/test-ledger';
import { generateKeyPair, sign, type KeyPair } from '../engine/core/keys';
import { deriveCommitment } from '../engine/core/identity';
import { attestAt } from '../engine/core/test-identity';
import { createOpenBlock, type Block } from '../engine/core/block';
import { blockToBase64 } from '../engine/core/block-codec';
import { AccountAccumulator } from '../engine/core/accumulator';
import { backingsPayload, provenGroups, signBacking } from '../engine/content/holder-proof';
import { pausedSinceOf } from '../engine/content/presence-pause';
import { presencePayload, type SignedPresence } from '../engine/content/presence';
import { MAX_OFFLINE_MS } from '../engine/content/provider-ledger';
import type { TrackedCid } from '../network/storage/types';
import { FakeS3 } from '../storage/fake-s3-server';
import { S3Backend } from '../storage/s3-backend';
import { UNMETERED } from '../storage/transfer-budget';
import { keepSharedKey, type SharedKey } from './program-group';

/**
 * Storage nodes of different people, each on its own prefix of one bucket, are one copy for an owner: closing the
 * account loses them together (storage-node.md §5.3; DECISIONS D33). The key comes from the bucket through the program's
 * own code; the servers and the owner run the real StorageManager; only the wire is faked.
 */

const NET = 'testnet';
const CID = 'own-cid';
const KEY = { accessKeyId: 'AKIDNEURONSHARED1', secretAccessKey: 'neuron/Shared+Secret/0123456789/abcdefghi' };
let root: string;
let fake: FakeS3 | undefined;
const stops: Array<() => void> = [];
beforeEach(async () => { root = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'shared-account-')); });
afterEach(async () => {
  for (const s of stops.splice(0)) s();
  vi.useRealTimers(); vi.restoreAllMocks(); wire.deviceKey = undefined;
  await fake?.close(); fake = undefined;
  await fs.rm(root, { recursive: true, force: true });
});

interface Acct { keys: KeyPair; pub: string; genesis: Block }
function human(keys: KeyPair = generateKeyPair()): Acct {
  const now = Date.now();
  const c = deriveCommitment(`nid-${keys.pub}`, keys.pub);
  const genesis = createOpenBlock(
    { accountId: keys.pub, identityCommitment: c, attestations: attestAt(keys.pub, c, now), timestamp: now }, keys.priv, new AccountAccumulator());
  return { keys, pub: keys.pub, genesis };
}

function quiet() { for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {}); }

const net = () => ({ running: true, isRunning: () => true, on: () => {}, loadFileIndex: async () => [], saveTrackedCid: () => {}, loadTrackedCids: async () => [] });
const store = () => ({
  isStarted: () => true, addPeerFallback: () => {}, getSmokeHostname: async () => 'addr', storageUsedBytes: async () => 0,
  notes: { list: async () => [], read: async () => undefined, write: async () => {}, drop: async () => {} },
  fetchBlockFromProvider: async () => new Uint8Array([1]), verifyBlockIntegrity: async () => true, deleteBlock: async () => {},
  sendStorageMessage: async () => true, getBlock: async () => null, pushBlock: async () => {}, listCached: async () => [],
  setProviderClassifier() {}, setBlockPushHandler() {},
});
const provider = (pub: string, deviceId: string) => ({
  pub, deviceId, registeredAt: Date.now(), capacityGB: 10, lastActualStoredBytes: 0,
  smokeAddr: `addr-${pub}`, avgLatencyMs: 0, spotCheckPassRate: 1, score: 1, discovered: true,
});

/** A storage node: its own human's sub-account would do as well; a human keeps the test short. Its beacons are collected. */
async function server() {
  quiet();
  const app = await appKeyPair();
  const me = human(engineKeysFromAppPrivate(app.priv));
  const ledger = testLedger();
  const here = { deviceId: 'this-device' };
  vi.spyOn(ledger, 'storageProviders', 'get').mockImplementation(() => new Map([[me.pub, provider(me.pub, here.deviceId)]]) as never);
  const sm = new StorageManager(ledger, net() as never, store() as never, new Map([[me.pub, app]]));
  const posted: SignedPresence[] = [];
  sm.setPresenceTransport({ post: async (env: SignedPresence) => { posted.push(env); }, fetch: async () => [] } as never);
  const announce = async () => { await sm.broadcastStorageStats(me.pub, app); return posted.at(-1)!; };
  return { sm, me, posted, announce, here };
}

/** An owner holding one file on `holders`, all known from the relay page, their humans shown. */
async function owner(holders: Acct[]) {
  quiet();
  const me = human();
  const ledger = testLedger();
  ledger.setDiscoveredProviders(holders.map(h => provider(h.pub, `dev-${h.pub}`)));
  const sm = new StorageManager(ledger, net() as never, store() as never, new Map([[me.pub, { pub: me.pub, priv: me.keys.priv } as never]]));
  const genesis = new Map([...holders, me].map(a => [a.pub, blockToBase64(a.genesis)]));
  sm.setGenesisTransport(async pubs => [pubs.flatMap(p => genesis.has(p) ? [genesis.get(p)!] : [])]);
  const inner = sm as unknown as {
    trackedCids: Map<string, TrackedCid>; presence: { accept(raw: unknown): boolean };
    domains: { invalidate(): void }; reachableRetry: ReturnType<typeof setTimeout> | null;
  };
  inner.trackedCids.set(CID, { ownerPub: me.pub, confirmedProviders: new Set(holders.map(h => h.pub)), additionalCids: [], lastDistributed: 0, assigned: new Set() });
  stops.push(() => { if (inner.reachableRetry) clearTimeout(inner.reachableRetry); });
  await sm.showHumans();
  return {
    /** A beacon, and the holder seen serving then, as a spot check would. */
    accept: (env: SignedPresence) => { ledger.providerLedger.liveness.record(env.beacon.pub, true, Date.now()); return inner.presence.accept(env); },
    copies: () => { inner.domains.invalidate(); return sm.holderCounts(CID).live; },
  };
}

async function bucket(): Promise<FakeS3> {
  return (fake = await FakeS3.start({ bucket: 'shared', region: 'us-east-1', keys: { [KEY.accessKeyId]: KEY.secretAccessKey }, scopes: { STRANGER: 'x/' } }));
}

/** The program's shared key for a node on `prefix` of the bucket, handed to the node as headless-program.ts does. */
async function onBucket(f: FakeS3, s: { sm: StorageManager }, name: string, prefix: string): Promise<SharedKey> {
  const dir = join(root, name);
  await fs.mkdir(dir);
  const remote = new S3Backend({ endpoint: f.url, bucket: 'shared', region: 'us-east-1', prefix, ...KEY }, { budget: UNMETERED });
  const k = keepSharedKey({ remote, where: { endpoint: f.url, bucket: 'shared' }, dir, use: key => s.sm.setAccountGroup(key), log: () => {}, everyMs: 3_600_000 });
  stops.push(() => k.stop());
  await k.refresh();
  return k;
}

describe('nodes of different people on one bucket', () => {
  it('count as one copy for an owner, once each names the key it found in the bucket', async () => {
    const f = await bucket();
    const [a, b] = [await server(), await server()];
    const elsewhere = human();
    const o = await owner([a.me, b.me, elsewhere]);
    o.accept(await a.announce()); o.accept(await b.announce());
    expect(o.copies()).toBe(3);
    await onBucket(f, a, 'a', 'alice');
    await onBucket(f, b, 'b', 'bob');
    // Said at once, without waiting for the next beacon.
    await vi.waitFor(() => expect(a.posted.at(-1)!.backings).toHaveLength(1));
    o.accept(await a.announce()); o.accept(await b.announce());
    expect(provenGroups(a.posted.at(-1)!, NET)).toEqual(provenGroups(b.posted.at(-1)!, NET));
    expect(o.copies()).toBe(2);
  });

  it('a stranger cannot join them: one without access to the bucket names nothing, and naming their key without it proves nothing', async () => {
    const f = await bucket();
    const [a, b, mallory] = [await server(), await server(), await server()];
    const o = await owner([a.me, b.me, mallory.me]);
    const k = await onBucket(f, a, 'a', 'alice');
    await onBucket(f, b, 'b', 'bob');
    o.accept(await a.announce()); o.accept(await b.announce());
    expect(o.copies()).toBe(2);
    // Mallory's key reaches only its own prefix: it finds no key, and creates none.
    const dir = join(root, 'm');
    await fs.mkdir(dir);
    const stranger = keepSharedKey({
      remote: new S3Backend({ endpoint: f.url, bucket: 'shared', region: 'us-east-1', prefix: 'x', accessKeyId: 'STRANGER', secretAccessKey: 's' }, { budget: UNMETERED }),
      where: { endpoint: f.url, bucket: 'shared' }, dir, use: key => mallory.sm.setAccountGroup(key), log: () => {},
    });
    stops.push(() => stranger.stop());
    await stranger.refresh();
    expect(stranger.key()).toBeUndefined();
    // Naming the group's public key with a signature of its own, or a's signature taken from a's beacon: no group.
    const ts = Date.now() + 1_000;
    const beacon = { pub: mallory.me.pub, smokeAddr: 'm', ts };
    const taken = a.posted.at(-1)!.backings![0]!;
    for (const backings of [[signBacking(mallory.me.keys, NET, mallory.me.pub)].map(x => ({ ...x, group: k.key()!.pub })), [taken]]) {
      o.accept({ beacon, signature: sign(presencePayload(beacon), mallory.me.keys.priv), backings, backingsSignature: sign(backingsPayload(NET, beacon, backings), mallory.me.keys.priv) });
      expect(o.copies()).toBe(2);
    }
    // Nor can a stranger make an honest node name the stranger's key: it names only what is in its own bucket.
    a.sm.setAccountGroup(undefined);
    expect(provenGroups(await a.announce(), NET)).toBeUndefined();
  });

  it('a node that drops its declaration stays one copy with the others for a lease, then counts apart', async () => {
    const f = await bucket();
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    const [a, b] = [await server(), await server()];
    const o = await owner([a.me, b.me]);
    await onBucket(f, a, 'a', 'alice');
    await onBucket(f, b, 'b', 'bob');
    o.accept(await a.announce()); o.accept(await b.announce());
    expect(o.copies()).toBe(1);
    b.sm.setAccountGroup(undefined);
    const start = Date.now();
    for (const at of [MAX_OFFLINE_MS / 2, MAX_OFFLINE_MS - 60_000]) {
      vi.setSystemTime(start + at);
      o.accept(await a.announce()); o.accept(await b.announce());
      expect(o.copies()).toBe(1);
    }
    vi.setSystemTime(start + MAX_OFFLINE_MS + 60_000);
    o.accept(await a.announce()); o.accept(await b.announce());
    expect(o.copies()).toBe(2);
  });
});

describe('the beacon', () => {
  it('with no account it is what it was; with one, the account\'s key follows the device\'s, and the pause still fits', async () => {
    const f = await bucket();
    const s = await server();
    const bare = await s.announce();
    expect(Object.keys(bare).sort()).toEqual(['beacon', 'checkMe', 'kind', 'signature']);
    wire.deviceKey = generateKeyPair();
    const device = await s.announce();
    expect(device.backings).toEqual([signBacking(wire.deviceKey, NET, s.me.pub)]);
    const k = await onBucket(f, s, 'a', 'alice');
    s.sm.setPaused(Date.now() - 1_000);
    const full = await s.announce();
    expect(full.backings!.map(x => x.group)).toEqual([wire.deviceKey.pub, k.key()!.pub, expect.any(String)]);
    expect(provenGroups(full, NET)).toEqual([wire.deviceKey.pub, k.key()!.pub]);
    expect(pausedSinceOf(full, NET)).toBeDefined();
    // An account whose bytes are elsewhere is not this account's to speak for.
    s.here.deviceId = 'another-device';
    expect(Object.keys(await s.announce()).sort()).toEqual(['backings', 'backingsSignature', 'beacon', 'signature']);
    expect(provenGroups(s.posted.at(-1)!, NET)).toEqual([]);
    s.here.deviceId = 'this-device';
    // The same key again changes nothing and posts nothing.
    const n = s.posted.length;
    s.sm.setAccountGroup({ ...k.key()! });
    await new Promise(r => setTimeout(r, 20));
    expect(s.posted).toHaveLength(n);
  });
});
