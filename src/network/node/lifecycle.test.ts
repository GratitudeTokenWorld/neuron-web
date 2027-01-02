/**
 * NeuronNode's start-up timers and the provider-discovery retry chain must not
 * survive stop(): a stop()/start() cycle has to leave exactly ONE of each. The
 * browser-only collaborators (libp2p, smoke, storage) are stubbed; the ledger
 * is the real one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const calls = vi.hoisted(() => ({ fetchProviders: 0 }));

vi.mock('../libp2p-network', async () => {
  const { EventEmitter } = await import('../../core/events');
  class Libp2pNetwork extends EventEmitter {
    running = false;
    libp2p = {
      services: { pubsub: { publish: async () => {}, subscribe: () => {}, addEventListener: () => {}, removeEventListener: () => {} } },
      peerId: { toString: () => 'peer-self' },
      getConnections: () => [],
      getMultiaddrs: () => [],
      dial: async () => {},
    };
    async start() { this.running = true; }
    async stop() { this.running = false; }
    getKnownRelays() { return []; }
    recordRelaySeen() {}
    markRelayFailed() {}
    upsertKnownRelay() {}
    subscribeEngineShard() {}
    watchEngineShard() {}
    setBlockFilter() {}
    requestEngineDelta() {}
    forgetEngineBlock() {}
    watchInbox() {}
    publishEngineBlock() {}
    publishEngineVote() {}
    publishEngineConflict() {}
    saveAccount() {}
    async loadAccounts() { return new Map(); }
    async loadAllEngineBlocks() { return []; }
    async loadEngineBlockMeta() { return new Map(); }
    async loadChainStarts() { return []; }
    async deleteChainStart() {}
    async loadChangedAccounts() { return new Map(); }
    async loadEngineBlocksSince() { return []; }
    getAccountVersionCounter() { return 0; }
    getEngineBlockVersionCounter() { return 0; }
    getStats() { return { peerId: 'peer-self', peerCount: 0 }; }
  }
  return { Libp2pNetwork, bakedBootstrapAddrs: () => [] };
});

vi.mock('../smoke-store', () => ({
  SmokeStore: class {
    async start() {}
    async stop() {}
    async getSmokeHostname() { return null; }
    addPeerFallback() {}
    isStarted() { return false; }
    async listCached() { return []; }
  },
  setTurnCredentialBases: () => {},
}));

vi.mock('../storage-manager', async () => {
  const { EventEmitter } = await import('../../core/events');
  return {
    StorageManager: class extends EventEmitter {
      setArchiveProbe() {}
      setPresenceTransport() {}
      setGenesisTransport() {}
      async showHumans() {}
      setCalibrationTransport() {} setPayBases() {}
      setHolderListTransport() {} setSeatsTransport() {} setFeeLocker() {} setRelayWord() {}
      async refreshPresence() { return 0; }
      async start() {}
      stop() {}
      applyKnownPresence() {}
    },
  };
});

vi.mock('../account-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-resolver')>()),
  // Nothing found ⇒ the discovery chain keeps retrying (15 s, 30 s, 60 s).
  fetchProviders: async () => { calls.fetchProviders++; return []; },
}));

import { NeuronNode } from '../node';

describe('NeuronNode — stop() cancels what start() armed', () => {
  beforeEach(() => { vi.useFakeTimers(); calls.fetchProviders = 0; });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('a stop()/start() cycle leaves exactly one of each start-up task', async () => {
    const publish = vi.spyOn(NeuronNode.prototype, 'publishLocalData').mockResolvedValue();
    const syncFiles = vi.spyOn(NeuronNode.prototype, 'syncOwnFiles').mockResolvedValue(0);
    const node = new NeuronNode('testnet');
    await node.start();
    await node.stop();
    await node.start();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(publish).toHaveBeenCalledTimes(1);   // the 3 s task, once
    expect(syncFiles).toHaveBeenCalledTimes(1); // the 6 s task, once
    await node.stop();
  });

  it('a retry chain in flight does not survive a restart — one chain runs, not two', async () => {
    const node = new NeuronNode('testnet');
    await node.start();
    await vi.advanceTimersByTimeAsync(8_001);   // first discovery attempt; a 15 s retry is armed
    expect(calls.fetchProviders).toBe(1);
    await node.stop();
    await node.start();
    calls.fetchProviders = 0;
    // One chain: attempts at 8 s, +15 s, +30 s, +60 s = 4 within 120 s.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls.fetchProviders).toBe(4);
    await node.stop();
    // And after the final stop, nothing fires at all.
    calls.fetchProviders = 0;
    await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
    expect(calls.fetchProviders).toBe(0);
  });
});
