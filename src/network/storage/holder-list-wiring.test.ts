import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';

vi.mock('../node/device', () => ({ getDeviceId: () => 'this-device', getRegionHint: () => undefined, deviceGroupKey: () => undefined }));

import { StorageManager } from '../storage-manager';
import { generateKeyPair as appKeyPair, type KeyPair } from '../../core/crypto';
import { engineAccountId } from '../../ledger/key-bridge';
import { testLedger } from '../../ledger/test-ledger';
import { receiptSigningPayload, signStorageMsg } from '../storage-signing';
import type { HolderList } from '../../engine/content/holder-list';
import type { StorageReceipt } from './types';
import type { Block } from '../../engine/core/block';

/**
 * D32 (a) through the real StorageManager: a file published as public, a holder
 * this owner assigned and probed, and the 30 s timer — only the network is faked.
 */

let owner: KeyPair, ownerPub: string, holder: KeyPair, holderPub: string;
beforeAll(async () => {
  [owner, holder] = await Promise.all([appKeyPair(), appKeyPair()]);
  ownerPub = engineAccountId(owner.priv); holderPub = engineAccountId(holder.priv);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Rec = { cid: string };
async function device(disk: { tracked: Map<string, Rec>; files: Map<string, Rec> }) {
  for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  const announced: Record<string, unknown>[] = [];
  const net = {
    running: true, isRunning: () => true, on: () => {},
    saveTrackedCid: (r: Rec) => { disk.tracked.set(r.cid, structuredClone(r)); },
    deleteTrackedCid: (cid: string) => { disk.tracked.delete(cid); },
    loadTrackedCids: async () => [...disk.tracked.values()],
    saveFileIndexRecord: async (r: Rec) => { disk.files.set(r.cid, structuredClone(r)); },
    deleteFileIndexRecord: async (cid: string) => { disk.files.delete(cid); },
    loadFileIndex: async () => [...disk.files.values()],
    publishFileAnnouncement: (a: Record<string, unknown>) => { announced.push(a); },
  };
  const store = {
    setProviderClassifier() {}, setBlockPushHandler() {}, addPeerFallback() {},
    isStarted: () => true, getSmokeHostname: async () => 'addr-owner', storageUsedBytes: async () => 0,
    listCached: async () => [], getBlock: async () => null, pushBlock: async () => {}, deleteBlock: async () => {},
    fetchBlockFromProvider: async () => new Uint8Array([1]), verifyBlockIntegrity: async () => true,
    sendStorageMessage: async () => true,
  };
  const ledger = testLedger();
  ledger.setDiscoveredProviders([{
    pub: holderPub, deviceId: 'elsewhere', registeredAt: Date.now(), capacityGB: 10, lastActualStoredBytes: 0,
    smokeAddr: 'addr-holder', avgLatencyMs: 0, spotCheckPassRate: 1, score: 1, discovered: true,
  }]);
  vi.spyOn(ledger, 'getAccountChain').mockImplementation(pub => (pub === holderPub ? [{ type: 'open' } as Block] : []));   // its human is shown
  const sm = new StorageManager(ledger, net as never, store as never, new Map([[ownerPub, owner]]));
  const lists: HolderList[] = [];
  sm.setHolderListTransport(async (l) => { lists.push(l); return 1; });
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] });
  await sm.start();
  return { sm, lists, announced };
}

/** The holder's own signed receipt for a copy it keeps for this owner. */
function receipt(cid: string): StorageReceipt {
  const r = { cid, providerPub: holderPub, requesterPub: holderPub, latencyMs: 1, success: true, timestamp: Date.now(), ownerPub, providerSmokeAddr: 'addr-holder' };
  return { ...r, signature: signStorageMsg(receiptSigningPayload(r), holder) };
}

describe('an owner lists the proven holders of a public file', () => {
  it('publishes after the probe, once, across a restart; never a private file; nothing after withdrawal', async () => {
    const disk = { tracked: new Map<string, Rec>(), files: new Map<string, Rec>() };
    const a = await device(disk);
    for (const [cid, isPublic] of [['open-file', true], ['private-file', false]] as const) {
      expect((await a.sm.distributeContent(cid, ownerPub, owner)).providers).toEqual([holderPub]);
      await a.sm.announceFile(cid, 1, undefined, ownerPub, owner, isPublic);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.lists).toEqual([]);                                    // assigned, not yet proven

    for (const cid of ['open-file', 'private-file']) await a.sm.handleReceipt(receipt(cid));
    expect(a.sm.holderCounts('private-file').ever).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(a.lists.map(l => [l.cid, l.holders])).toEqual([['open-file', [holderPub]]]);
    for (const m of a.announced) expect(m).not.toHaveProperty('public');
    a.sm.stop();

    const b = await device(disk);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(b.lists).toEqual([]);
    await b.sm.removeFileAnnouncement('open-file', ownerPub, owner);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(b.lists).toEqual([]);
    expect(disk.tracked.has('open-file')).toBe(true);               // its bytes are still here
    b.sm.stillToClear('open-file', ownerPub, [])();                 // as deleteContent does once they are gone
    expect(disk.tracked.has('open-file')).toBe(false);
    b.sm.stop();
  });
});
