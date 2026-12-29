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
import { NeuronNode } from '../network/node';
import { generateKeyPair } from '../core/crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { testIdentity, testIdentityPolicy } from '../engine/core/test-identity';
import type { Block } from '../engine/core/block';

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

/**
 * Two people, each with a node of their own over the real ledger, joined by a wire: what one publishes the other
 * receives. Driven through the public class only, with the key pair an app holds.
 */
describe('NeuronChainAPI — two nodes, the app\'s own key pair', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  async function pair() {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const person = async (name: string) => {
      const node = new NeuronNode('testnet', testIdentityPolicy('testnet')), keys = await generateKeyPair(), me = engineKeysFromAppPrivate(keys.priv);
      const opened = await node.ledger.openAccount(me.pub, me, testIdentity(me.pub, `nid-${me.pub.slice(0, 8)}`));
      return { api: new NeuronChainAPI(node), node, keys, pub: me.pub, name, open: opened };
    };
    const alice = await person('alice'), bob = await person('bob');
    for (const [a, b] of [[alice, bob], [bob, alice]] as const) {
      expect(b.node.ledger.addBlock(a.open).success).toBe(true);
      for (const p of [alice, bob]) a.node.ledger.registerAccount({ pub: p.pub, username: p.name, balance: 0, nonce: 0, createdAt: 1, faceMapHash: '' } as never);
      Object.assign(a.node.net, { publishEngineBlock: (x: Block) => { b.node.ledger.addBlock(x); }, publishInboxSignal() {} });
      vi.spyOn(a.node, 'checkpointBeforeSend').mockResolvedValue(undefined);
      vi.spyOn(a.node, 'checkpointBeforeNftSend').mockResolvedValue(undefined);
    }
    return { alice, bob };
  }

  it('one payment, one mint, one transfer and one burn', async () => {
    const { alice, bob } = await pair(), before = alice.api.getBalance(alice.pub);
    const paid = await alice.api.send(alice.pub, 'bob', 1_500n, alice.keys);
    expect(paid.error).toBeUndefined();
    expect(alice.api.getBalance(alice.pub)).toBe(before - 1_500);
    expect(bob.node.ledger.getUnclaimedForAccount(bob.pub).map(u => u.amount)).toEqual([1_500]);

    const { tokenId, error } = await alice.api.mintNft(alice.pub, 'content', { name: 'x' }, alice.keys);
    expect(error).toBeUndefined();
    const kept = await alice.api.mintNft(alice.pub, 'content', { name: 'y' }, alice.keys);
    expect(await alice.api.transferNft(alice.pub, tokenId!, 'bob', alice.keys)).toEqual({ ok: true });
    expect(alice.api.listNfts(alice.pub).map(n => n.tokenId)).toEqual([kept.tokenId]);
    expect(bob.node.ledger.getUnclaimedNftsForAccount(bob.pub).map(u => u.tokenId)).toEqual([tokenId]);
    expect(await alice.api.burnNft(alice.pub, kept.tokenId!, alice.keys)).toEqual({ ok: true });
    expect(alice.api.listNfts(alice.pub)).toEqual([]);
    expect(bob.api.getChain(alice.pub)).toHaveLength(alice.api.getChain(alice.pub).length);
  });

  it('refuses an amount it would have to round, and another account\'s key, and writes no block', async () => {
    const { alice, bob } = await pair(), length = alice.api.getChain(alice.pub).length;
    for (const amount of [0.4, 1.5, 0, -1, NaN, 2 ** 53, '5' as never]) {
      expect(await alice.api.send(alice.pub, 'bob', amount, alice.keys), String(amount)).toEqual({ error: 'Amount must be a whole, positive number of milli-UNIT' });
    }
    const refused = { error: 'This key does not belong to this account' };
    expect(await alice.api.send(alice.pub, 'bob', 5, bob.keys)).toEqual(refused);
    expect(await alice.api.mintNft(alice.pub, 'content', {}, bob.keys)).toEqual(refused);
    expect(await alice.api.transferNft(alice.pub, 'token', 'bob', bob.keys)).toEqual(refused);
    expect(await alice.api.burnNft(alice.pub, 'token', bob.keys)).toEqual(refused);
    expect(alice.api.getChain(alice.pub)).toHaveLength(length);
  });

  it('a transfer to nobody known stops before anything is signed', async () => {
    const { alice } = await pair();
    vi.spyOn(alice.node, 'resolveAccount').mockResolvedValue(null);
    const { tokenId } = await alice.api.mintNft(alice.pub, 'content', {}, alice.keys);
    expect(await alice.api.transferNft(alice.pub, tokenId!, 'nobody', alice.keys)).toEqual({ error: 'Recipient not found' });
    expect(alice.api.listNfts(alice.pub)).toHaveLength(1);
  });
});

describe('NeuronChainAPI — a file given out', () => {
  /** What the store says of each root; the record as the storage manager keeps it. */
  function files(described: Record<string, { size: number; mimeType: string; encrypted: boolean }>) {
    const api = new NeuronChainAPI('testnet'), node = (api as unknown as { node: NeuronNode }).node, did: string[] = [], index = new Map<string, { uploaderPub: string }>();
    Object.assign(node.store, {
      isStarted: () => true, blockSize: async () => 700,
      checkAvailability: async (cid: string) => { did.push('described'); return { available: true, isStream: false, meta: described[cid] }; },
    });
    const announce = vi.fn(async (cid: string, _size: number, _mime: string | undefined, uploaderPub: string) => { did.push('recorded'); index.set(cid, { uploaderPub }); });
    Object.assign(node.storage, { getFileIndex: () => index, announceFile: announce });
    const out = async () => { did.push('sent'); return { providers: ['h'] }; };
    vi.spyOn(node, 'distributeContent').mockImplementation(out);
    vi.spyOn(node, 'replaceContent').mockImplementation(out);
    return { api, announce, did, index };
  }
  const keys = {} as never;

  it('is entered in its owner\'s record, public only when it is readable without a key', async () => {
    const f = files({ open: { size: 5, mimeType: 'image/png', encrypted: false }, shut: { size: 6, mimeType: 'text/plain', encrypted: true } });
    expect(await f.api.distributeContent(['open', 'inner'], 'me', keys)).toEqual({ providers: ['h'] });
    await f.api.distributeContent('shut', 'me', keys);
    expect(f.announce.mock.calls).toEqual([['open', 5, 'image/png', 'me', keys, true], ['shut', 6, 'text/plain', 'me', keys, false]]);
    expect(f.did).toEqual(['described', 'sent', 'recorded', 'described', 'sent', 'recorded']);
  });

  it('with no description, as JSON has none, is private and as large as its blocks', async () => {
    const f = files({});
    await f.api.distributeContent(['a', 'b'], 'me', keys);
    expect(f.announce.mock.calls).toEqual([['a', 1_400, undefined, 'me', keys, false]]);
  });

  it('is recorded once, however often it is given out; a new version is recorded as well', async () => {
    const f = files({ v1: { size: 5, mimeType: 'a/b', encrypted: true }, v2: { size: 9, mimeType: 'a/b', encrypted: true } });
    await f.api.distributeContent('v1', 'me', keys);
    await f.api.distributeContent('v1', 'me', keys);
    await f.api.replaceContent(['v1'], ['v2'], 'me', keys);
    expect(f.announce.mock.calls.map(c => c[0])).toEqual(['v1', 'v2']);
  });

  it('that could not be placed yet is recorded all the same: it is stored here and goes out later', async () => {
    const f = files({ v1: { size: 5, mimeType: 'a/b', encrypted: true } });
    vi.spyOn((f.api as unknown as { node: NeuronNode }).node, 'distributeContent').mockResolvedValue({ providers: [], error: 'no providers' });
    expect(await f.api.distributeContent('v1', 'me', keys)).toEqual({ providers: [], error: 'no providers' });
    expect(f.announce).toHaveBeenCalledOnce();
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
