import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SmokeStore } from '../network/smoke-store';
import { createBlockHandler } from '../network/smoke/block-server';
import { computeCID } from '../network/smoke/cid';
import { FileSystemBackend } from '../storage/fs-backend';
import { ServedBlocks } from './block-store-served';
import { RecordDir } from './file-records-dir';

/** The app's SmokeStore and block handler on a server's disk and records, real files, no transport. */

vi.setConfig({ testTimeout: 30_000 });
let dir: string;
const open: Array<{ stop(): Promise<void> } | ServedBlocks> = [];
beforeEach(async () => {
  dir = await fs.mkdtemp(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'headless-serving-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // smoke builds a loopback pair at construction; nothing here dials.
  vi.stubGlobal('RTCPeerConnection', class extends EventTarget { close() {} });
});
afterEach(async () => {
  for (const o of open.splice(0).reverse()) await (o instanceof ServedBlocks ? o.close() : o.stop());
  vi.unstubAllGlobals(); vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

const gossip = { peerId: 'me', networkId: 'testnet', publish: () => {}, subscribe: () => {}, addEventListener: () => {}, removeEventListener: () => {} };

async function node(limitBytes = 1 << 20) {
  const blocks = await ServedBlocks.open(new FileSystemBackend(join(dir, 'blocks')), { dir: join(dir, 'index'), limitBytes });
  const store = new SmokeStore({ blocks, records: await RecordDir.open(join(dir, 'records')) });
  await store.start(gossip);
  open.push(blocks, store);
  const pushes: string[] = [];
  const handler = createBlockHandler({
    fs: {} as never, opfs: {} as never, blocks, onReadReceipt: () => undefined,
    onBlockPush: () => ({ admit: () => true, received: (cid) => pushes.push(cid) }),
  });
  return { blocks, store, handler, pushes };
}
const stopAll = async () => { for (const o of open.splice(0).reverse()) await (o instanceof ServedBlocks ? o.close() : o.stop()); };

describe('a server node: SmokeStore on ServedBlocks and RecordDir', () => {
  it('holds what it took in for its owner across a restart, leased, and counts it without a walk', async () => {
    let n = await node();
    const bytes = new Uint8Array(randomBytes(40_000));
    const cid = await computeCID(bytes);
    const res = await n.handler(new Request(`http://me:5891/block/${cid}`, { method: 'POST', body: bytes }));
    expect([res.status, n.pushes]).toEqual([200, [cid]]);
    await n.store.markCached(cid);
    await n.store.recordOwner(cid, { uploaderPub: 'alice', publishedAt: 5 });
    expect(await n.store.noteLease(cid, [cid])).toEqual([]);
    await stopAll();

    n = await node();
    expect((await n.store.getClaims(cid))?.claims).toEqual([{ uploaderPub: 'alice', publishedAt: 5 }]);
    expect(n.blocks.keeper.leases()).toEqual([[cid, [cid]]]);
    const walk = vi.spyOn(fs, 'readdir');
    expect(await n.store.storageUsedBytes()).toBe(40_000);
    expect(walk).not.toHaveBeenCalled();
    const probe = await n.handler(new Request(`http://me:5891/block/${cid}`, { headers: { Range: 'bytes=0-16383' } }));
    expect([probe.status, (await probe.arrayBuffer()).byteLength]).toEqual([206, 16384]);
    // A withdrawal deletes it: the keeper forgets the block and the lease, and nobody hears of a loss.
    const lost: string[][] = [];
    n.store.onCustodyLost = (f) => lost.push(f);
    await n.store.deleteHeld(cid);
    expect([await n.store.hasLocalBlock(cid), n.blocks.keeper.leases(), lost]).toEqual([false, [], []]);
    expect((await n.handler(new Request(`http://me:5891/block/${cid}`))).status).toBe(404);
  });

  it('a push past the space offered is 507 and leaves nothing; a disk gone while running answers 503', async () => {
    const n = await node(50_000);
    const kept = new Uint8Array(randomBytes(30_000)), keptCid = await computeCID(kept);
    await n.store.store(kept);
    await n.store.noteLease(keptCid, [keptCid]);
    const big = new Uint8Array(randomBytes(30_000)), bigCid = await computeCID(big);
    const res = await n.handler(new Request(`http://me:5891/block/${bigCid}`, { method: 'POST', body: big }));
    expect([res.status, n.pushes, await n.store.hasLocalBlock(bigCid)]).toEqual([507, [], false]);
    await fs.rename(join(dir, 'blocks'), join(dir, 'unmounted'));
    expect((await n.handler(new Request(`http://me:5891/block/${keptCid}`))).status).toBe(503);
    await expect(n.store.hasLocalBlock(keptCid)).rejects.toThrow(/not on the disk/);
  });

  it('a lowered limit evicts a leased file and tells whoever the storage manager set', async () => {
    const n = await node(100_000);
    const lost: string[][] = [];
    n.store.onCustodyLost = (f) => lost.push(f);
    const a = new Uint8Array(randomBytes(30_000)), aCid = await computeCID(a);
    await push(n, aCid, a);
    await n.store.noteLease(aCid, [aCid]);
    await n.store.noteLapsed();
    expect(n.blocks.keeper.classOf(aCid)).toBe('spare');
    await n.store.noteLease(aCid, [aCid]);
    await n.blocks.keeper.setLimit(10_000);
    expect(lost).toEqual([[aCid]]);
  });

  it('a lapsed file still filed as cached is told lost when a push evicts its spare; an own upload is never evicted', async () => {
    const n = await node(70_000);
    const lost: string[][] = [];
    n.store.onCustodyLost = (f) => lost.push(f);
    const own = new Uint8Array(randomBytes(30_000)), ownCid = await computeCID(own);
    await n.store.store(own);
    const a = new Uint8Array(randomBytes(30_000)), aCid = await computeCID(a);
    await push(n, aCid, a);
    await n.store.markCached(aCid);
    await n.store.noteLease(aCid, [aCid]);
    await n.store.noteLapsed();
    const b = new Uint8Array(randomBytes(30_000)), bCid = await computeCID(b);
    expect(await push(n, bCid, b)).toBe(200);
    await vi.waitFor(() => expect(lost).toEqual([[aCid]]));
    expect([await n.store.hasLocalBlock(aCid), await n.store.hasLocalBlock(ownCid)]).toEqual([false, true]);
    const c = new Uint8Array(randomBytes(30_000)), cCid = await computeCID(c);
    expect(await push(n, cCid, c)).toBe(200);   // b goes, never the own upload
    expect([await n.store.hasLocalBlock(bCid), await n.store.hasLocalBlock(ownCid)]).toEqual([false, true]);
  });

  it('a loss nobody handled before a kill is reported again at the next start', async () => {
    let n = await node(100_000);
    const a = new Uint8Array(randomBytes(30_000)), aCid = await computeCID(a);
    await push(n, aCid, a);
    await n.store.markCached(aCid);
    await n.store.noteLease(aCid, [aCid]);
    await n.blocks.keeper.setLimit(10_000);   // evicted; no storage manager listening yet
    await stopAll();
    n = await node(100_000);
    const lost: string[][] = [];
    n.store.onCustodyLost = (f) => lost.push(f);
    expect(lost).toEqual([[aCid]]);
  });
});

async function push(n: Awaited<ReturnType<typeof node>>, cid: string, bytes: Uint8Array): Promise<number> {
  return (await n.handler(new Request(`http://me:5891/block/${cid}`, { method: 'POST', body: bytes as BodyInit }))).status;
}
