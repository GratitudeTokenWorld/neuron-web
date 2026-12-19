/**
 * NeuronNode's own withdrawal paths through the real SmokeStore (over an in-memory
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
  }
  return { Libp2pNetwork, bakedBootstrapAddrs: () => [] };
});

vi.mock('../account-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-resolver')>()),
  fetchFileRecords: async () => ({ records: archive.records, answered: 1, archiveTotals: [] }),
}));

import { generateKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { NeuronNode } from '../node';

let alice: KeyPair, alicePub: string;
beforeAll(async () => {
  alice = await generateKeyPair();
  alicePub = engineAccountId(alice.priv);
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
