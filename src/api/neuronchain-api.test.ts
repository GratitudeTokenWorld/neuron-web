/**
 * The events NeuronChainAPI declares must reach a dApp: each is forwarded from
 * the collaborator that really emits it (ARCHITECTURE.md §13 — four storage
 * events were declared and never fired). The browser-only collaborators are
 * stubbed as in node/lifecycle.test.ts; the ledger is the real one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../network/libp2p-network', async () => {
  const { EventEmitter } = await import('../core/events');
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
    requestEngineDelta() {}
    forgetEngineBlock() {}
    watchInbox() {}
    publishEngineBlock() {}
    publishEngineVote() {}
    publishEngineConflict() {}
    saveAccount() {}
    async loadAccounts() { return new Map(); }
    async loadAllEngineBlocks() { return []; }
    async loadChainStarts() { return []; }
    async deleteChainStart() {}
    async loadEngineBlockMeta() { return new Map(); }
    async loadChangedAccounts() { return new Map(); }
    async loadEngineBlocksSince() { return []; }
    getAccountVersionCounter() { return 0; }
    getEngineBlockVersionCounter() { return 0; }
    getStats() { return { peerId: 'peer-self', peerCount: 0 }; }
  }
  return { Libp2pNetwork, bakedBootstrapAddrs: () => [] };
});

vi.mock('../network/smoke-store', () => ({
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

vi.mock('../network/storage-manager', async () => {
  const { EventEmitter } = await import('../core/events');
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

vi.mock('../network/account-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../network/account-resolver')>()),
  fetchProviders: async () => [],
}));

import { NeuronChainAPI } from './neuronchain-api';
import type { NeuronNode } from '../network/node';
import { generateKeyPair } from '../core/crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';

describe('NeuronChainAPI — declared events reach dApps', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function started() {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const api = new NeuronChainAPI('testnet');
    await api.start();
    const node = (api as unknown as { node: NeuronNode }).node;
    const got: Array<[string, unknown]> = [];
    const listen = (ev: string) => api.on(ev, (d: unknown) => { got.push([ev, d]); });
    return { api, node, got, listen };
  }

  it('forwards storage:registered/deregistered from the ledger and storage:deleted/replaced from storage', async () => {
    const { api, node, got, listen } = await started();
    for (const ev of ['storage:registered', 'storage:deregistered', 'storage:deleted', 'storage:replaced']) listen(ev);
    node.ledger.emit('storage:registered', { pub: 'p', capacityGB: 4 });
    node.ledger.emit('storage:deregistered', { pub: 'p' });
    node.storage.emit('storage:deleted', { ownerPub: 'o', cids: ['c'] });
    node.storage.emit('storage:replaced', { pub: 'p', oldCid: 'a', newCid: 'b' });
    expect(got).toEqual([
      ['storage:registered', { pub: 'p', capacityGB: 4 }],
      ['storage:deregistered', { pub: 'p' }],
      ['storage:deleted', { ownerPub: 'o', cids: ['c'] }],
      ['storage:replaced', { pub: 'p', oldCid: 'a', newCid: 'b' }],
    ]);
    await api.stop();
  });

  it('forwards storage:deleted raised by the node itself (the archive withdrawal sweep)', async () => {
    const { api, node, got, listen } = await started();
    listen('storage:deleted');
    node.emit('storage:deleted', { ownerPub: 'o', cids: ['c'] });
    expect(got).toEqual([['storage:deleted', { ownerPub: 'o', cids: ['c'] }]]);
    await api.stop();
  });

  it('forwards block:final from the ledger (committee finality) and nft:received raised by the node (claims)', async () => {
    const { api, node, got, listen } = await started();
    listen('block:final');
    listen('nft:received');
    node.ledger.emit('block:final', { hash: 'h' });
    node.emit('nft:received', { from: 'sender', tokenId: 't' });
    expect(got).toEqual([
      ['block:final', { hash: 'h' }],
      ['nft:received', { from: 'sender', tokenId: 't' }],
    ]);
    await api.stop();
  });

  it('no longer declares block:conflict — nothing in the engine ledger emits it', async () => {
    const { api, node, got, listen } = await started();
    listen('block:conflict');
    node.ledger.emit('block:conflict', { hash: 'h' });
    node.emit('block:conflict', { hash: 'h' });
    expect(got).toEqual([]);
    await api.stop();
  });
});

describe('NeuronChainAPI — a payment', () => {
  it('is signed with the account key the app holds', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const api = new NeuronChainAPI('testnet'), node = (api as unknown as { node: NeuronNode }).node, keys = await generateKeyPair(), me = engineKeysFromAppPrivate(keys.priv);
    vi.spyOn(node, 'resolveAccount').mockResolvedValue({ pub: 'x' } as never);
    const before = vi.spyOn(node, 'checkpointBeforeSend').mockResolvedValue(undefined as never);
    const create = vi.spyOn(node.ledger, 'createSend').mockResolvedValue({ error: 'no balance' });
    expect(await api.send(me.pub, 'bob', 5, keys)).toEqual({ error: 'no balance' });
    expect(create).toHaveBeenCalledWith(me.pub, 'bob', 5, me);
    expect(before).toHaveBeenCalledWith(me.pub, me, 5);
    vi.restoreAllMocks();
  });
});

describe('NeuronChainAPI — every read learns the file\'s sources first (S63)', () => {
  it('for each read method, before the store is asked', async () => {
    const api = new NeuronChainAPI('testnet');
    const node = (api as unknown as { node: NeuronNode }).node;
    const calls: string[] = [];
    vi.spyOn(node, 'prepareRead').mockImplementation(async (cid) => { calls.push(`learn ${cid}`); });
    const reads = ['retrieveWithMeta', 'retrieveWithMetaPublic', 'checkAvailability', 'retrieveStream', 'retrieveAuto', 'retrieveJSON', 'retrieveText'];
    Object.assign(node.store, { isStarted: () => true }, Object.fromEntries(reads.map(m => [m, async (cid: string) => {
      calls.push(`read ${cid}`);
      return { data: new Uint8Array(), meta: {} };
    }])));
    const keys = {} as never;
    for (const read of [
      () => api.retrieveContent('c', keys), () => api.retrieveContentPublic('c'), () => api.checkAvailability('c'), () => api.retrieveStream('c'),
      () => api.retrieveContentAuto('c'), () => api.retrieveJSON('c', keys), () => api.retrieveText('c', keys),
    ]) {
      calls.length = 0;
      await read();
      expect(calls).toEqual(['learn c', 'read c']);
    }
  });
});
