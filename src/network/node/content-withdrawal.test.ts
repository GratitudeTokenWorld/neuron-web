/**
 * NeuronNode's own withdrawal paths — replaceContent on the owner's node and
 * the archive tombstone sweep — through the real SmokeStore (over an in-memory
 * smoke FS, as in smoke-store.test.ts) and the real StorageManager. Only the
 * transport and the archive query are faked.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';

const archive = vi.hoisted(() => ({ records: [] as unknown[] }));

vi.mock('../libp2p-network', async () => {
  const { EventEmitter } = await import('../../core/events');
  class Libp2pNetwork extends EventEmitter {
    running = false;
    getKnownRelays() { return []; }
    recordRelaySeen() {}
    markRelayFailed() {}
    deleteTrackedCid() {}
    async deleteFileIndexRecord() {}
    async saveFileIndexRecord() {}
  }
  return { Libp2pNetwork, bakedBootstrapAddrs: () => [] };
});

vi.mock('../account-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-resolver')>()),
  fetchFileRecords: async () => ({ records: archive.records, answered: 1, archiveTotals: [] }),
}));

import { generateKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { signStorageMsg } from '../storage-signing';
import { fileRemovePayload, type FileRecord } from '../../engine/content/file-index';
import { NeuronNode } from '../node';

let alice: KeyPair, mallory: KeyPair, alicePub: string, malloryPub: string;
beforeAll(async () => {
  [alice, mallory] = await Promise.all([generateKeyPair(), generateKeyPair()]);
  alicePub = engineAccountId(alice.priv);
  malloryPub = engineAccountId(mallory.priv);
});
afterEach(() => { archive.records = []; vi.restoreAllMocks(); });

/** A node whose SmokeStore holds `present` as bytes already here (own uploads, or what a holder got). */
function node(present: string[]) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const files = new Map<string, Uint8Array>();
  for (const c of present) files.set(`/blocks/${c}`, new Uint8Array([1]));
  const fs = {
    exists: async (p: string) => files.has(p),
    read: async (p: string) => { const f = files.get(p); if (!f) throw new Error(`ENOENT ${p}`); return f; },
    write: async (p: string, d: Uint8Array) => { files.set(p, d); },
    delete: async (p: string) => { files.delete(p); },
    readdir: async (dir: string) => [...files.keys()].filter(k => k.startsWith(`${dir}/`)).map(k => k.slice(dir.length + 1)),
  };
  const n = new NeuronNode('testnet');
  Object.assign(n.store as unknown as Record<string, unknown>, { fs, started: true });
  return { n, files };
}

const tombstone = (cid: string, signer: KeyPair, signerPub: string, timestamp: number): FileRecord => ({
  cid, uploaderPub: signerPub, sizeBytes: 1, timestamp, removed: true,
  signature: signStorageMsg(fileRemovePayload(cid, signerPub, timestamp), signer),
});

describe('owner\'s node: replaceContent', () => {
  it('keeps the bytes the new version still lists (same content, new meta)', async () => {
    const { n, files } = node(['m1', 'c', 'm2']);
    vi.spyOn(n.storage, 'replaceContent').mockResolvedValue({ providers: [] });
    await n.replaceContent(['m1', 'c'], ['m2', 'c'], alicePub, alice);
    expect(files.has('/blocks/m1')).toBe(false);
    expect(files.has('/blocks/c')).toBe(true);
    expect(files.has('/blocks/m2')).toBe(true);
  });
});

describe('holder: the archive withdrawal sweep is gated like a gossip delete', () => {
  it('a tombstone by a key that cached-meta names, for an inner CID of an own tracked upload, deletes nothing', async () => {
    const { n, files } = node(['meta', 'content']);
    (n.storage as unknown as { track(cid: string, e: unknown): void }).track('meta', {
      ownerPub: alicePub, confirmedProviders: new Set(), additionalCids: ['content'], lastDistributed: 0, publishedAt: 1_000,
    });
    // A claim recorded before this node tracked the file (delete-replace.test.ts → same shape).
    await n.store.markCached('content');
    await n.store.recordOwner('content', { uploaderPub: malloryPub, publishedAt: 1 });
    archive.records = [tombstone('content', mallory, malloryPub, 2)];
    expect(await n.sweepWithdrawnContent()).toBe(0);
    expect(files.has('/blocks/content')).toBe(true);
  });

  it('a tombstone the owner signed before re-publishing the same bytes spares the re-published copy', async () => {
    const { n, files } = node(['file']);
    await n.store.markCached('file');
    await n.store.recordOwner('file', { uploaderPub: alicePub, publishedAt: 3_000 });
    archive.records = [tombstone('file', alice, alicePub, 2_000)];
    expect(await n.sweepWithdrawnContent()).toBe(0);
    expect(files.has('/blocks/file')).toBe(true);
  });

  it('the owner\'s newer tombstone still drops the copy', async () => {
    const { n, files } = node(['file']);
    await n.store.markCached('file');
    await n.store.recordOwner('file', { uploaderPub: alicePub, publishedAt: 1_000 });
    archive.records = [tombstone('file', alice, alicePub, 2_000)];
    expect(await n.sweepWithdrawnContent()).toBe(1);
    expect(files.has('/blocks/file')).toBe(false);
    expect(await n.store.listCached()).toEqual([]);
  });
});
