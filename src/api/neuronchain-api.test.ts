/**
 * The events NeuronChainAPI declares must reach a dApp: each is forwarded from
 * the collaborator that really emits it (ARCHITECTURE.md §13 — four storage
 * events were declared and never fired). The browser-only collaborators are
 * stubbed as in node/lifecycle.test.ts; the ledger is the real one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OfferGrowth } from '../network/storage/offer-growth';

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

import { NeuronChainAPI, type ApiEvents } from './neuronchain-api';
import { NeuronNode } from '../network/node';
import { RELAY_FAIL_EVICT } from '../network/p2p/known-relays';
import { generateKeyPair } from '../core/crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { NeuronError } from '../app/errors';
import { testIdentity, testIdentityPolicy } from '../engine/core/test-identity';
import type { Block } from '../engine/core/block';
import { generateKeyPair as generateKeyPairEngine } from '../engine/core/keys';
import { testLedger } from '../ledger/test-ledger';

const memory = () => { const m = new Map<string, string>(), kv = { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => { m.set(k, v); } }; return () => kv; };

describe('NeuronChainAPI — declared events reach dApps', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function started() {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const api = new NeuronChainAPI('testnet');
    await api.start();
    const node = (api as unknown as { node: NeuronNode }).node;
    const got: Array<[string, unknown]> = [];
    const listen = (ev: keyof ApiEvents) => api.on(ev, (d: unknown) => { got.push([ev, d]); });
    return { api, node, got, listen };
  }

  it('forwards storage:registered/deregistered from the ledger and storage:deleted/replaced from storage', async () => {
    const { api, node, got, listen } = await started();
    for (const ev of ['storage:registered', 'storage:deregistered', 'storage:deleted', 'storage:replaced'] as const) listen(ev);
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
    node.emit('nft:received', { from: 'sender', to: 'me', tokenId: 't' });
    expect(got).toEqual([
      ['block:final', { hash: 'h' }],
      ['nft:received', { from: 'sender', to: 'me', tokenId: 't' }],
    ]);
    await api.stop();
  });
});

/** What a call that must fail throws, as [code, text]. */
const refused = (p: Promise<unknown>) => p.then(() => { throw new Error('it was not refused'); }, (e: NeuronError) => { expect(e).toBeInstanceOf(NeuronError); return [e.code, e.message]; });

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
      Object.assign(node.store, { isStarted: () => true });
      Object.assign(node.net, { publishEngineBlock() {}, publishInboxSignal() {} });
      const opened = await node.ledger.openAccount(me.pub, me, testIdentity(me.pub, `nid-${me.pub.slice(0, 8)}`));
      const api = new NeuronChainAPI(node);
      expect(api.registerKey(keys)).toBe(me.pub);
      return { api, node, keys, pub: me.pub, name, open: opened };
    };
    const alice = await person('alice'), bob = await person('bob');
    for (const [a, b] of [[alice, bob], [bob, alice]] as const) {
      expect(b.node.ledger.addBlock(a.open).success).toBe(true);
      for (const p of [alice, bob]) a.node.ledger.registerAccount({ pub: p.pub, username: p.name, balance: 0, nonce: 0, createdAt: 1, faceMapHash: '' } as never);
      Object.assign(a.node.net, { publishEngineBlock: (x: Block) => { b.node.ledger.addBlock(x); } });
      vi.spyOn(a.node, 'checkpointBeforeSend').mockResolvedValue(undefined);
      vi.spyOn(a.node, 'checkpointBeforeNftSend').mockResolvedValue(undefined);
    }
    return { alice, bob };
  }

  it('one payment, one mint, one transfer, one claim and one burn', async () => {
    const { alice, bob } = await pair(), before = alice.api.getAccount(alice.pub).balance!;
    const paid = await alice.api.send({ from: alice.pub, to: ' Bob ', amount: 1_500n });
    expect(paid).toMatchObject({ type: 'send', recipient: bob.pub, amount: 1_500n });
    expect(alice.api.getAccount(alice.pub)).toEqual({ pub: alice.pub, known: true, username: 'alice', balance: before - 1_500, pending: 0, frozen: false });
    expect(alice.api.listWaitingSends(alice.pub)).toMatchObject([{ sendHash: paid.hash, to: bob.pub, amount: 1_500 }]);
    expect(bob.api.listIncoming(bob.pub)).toEqual({ payments: [{ from: alice.pub, amount: 1_500 }], nfts: [] });

    const { tokenId } = await alice.api.mintNft({ owner: alice.pub, contentRef: 'content', meta: { name: 'x' } });
    const kept = await alice.api.mintNft({ owner: alice.pub, contentRef: 'content' });
    await alice.api.transferNft({ from: alice.pub, tokenId, to: 'bob' });
    expect(alice.api.listNfts(alice.pub).map(n => n.tokenId)).toEqual([kept.tokenId]);
    await bob.api.claimNft({ owner: bob.pub, tokenId });
    expect(bob.api.listNfts(bob.pub).map(n => n.tokenId)).toEqual([tokenId]);
    await alice.api.burnNft({ owner: alice.pub, tokenId: kept.tokenId });
    expect(alice.api.listNfts(alice.pub)).toEqual([]);
    expect(bob.api.getChain(alice.pub)).toHaveLength(alice.api.getChain(alice.pub).length);
  });

  it('lists a chain newest first, in pages', async () => {
    const { alice } = await pair();
    for (let i = 1; i <= 3; i++) await alice.api.send({ from: alice.pub, to: 'bob', amount: i });
    const page = (o?: { limit?: number; before?: number }) => alice.api.getChain(alice.pub, o).map(b => b.index);
    expect([page(), page({ limit: 2 }), page({ limit: 2, before: 2 }), page({ limit: 0 })]).toEqual([[3, 2, 1, 0], [3, 2], [1, 0], []]);
    expect(() => alice.api.getChain(alice.pub, { limit: -1 })).toThrow('limit');
  });

  it('refuses an amount it would have to round, too much, and an account whose key it was not given, and writes no block', async () => {
    const { alice, bob } = await pair(), length = alice.api.getChain(alice.pub).length;
    for (const amount of [0.4, 1.5, 0, -1, NaN, 2 ** 53, '5' as never]) {
      expect((await refused(alice.api.send({ from: alice.pub, to: 'bob', amount })))[0], String(amount)).toBe('INVALID_INPUT');
    }
    expect(await refused(alice.api.send({ from: alice.pub, to: 'bob', amount: 10n ** 15n }))).toEqual(['INSUFFICIENT_BALANCE', 'Insufficient balance']);
    for (const p of [
      alice.api.send({ from: bob.pub, to: 'alice', amount: 5 }), alice.api.mintNft({ owner: bob.pub, contentRef: 'x' }),
      alice.api.transferNft({ from: bob.pub, tokenId: 't', to: 'alice' }), alice.api.burnNft({ owner: bob.pub, tokenId: 't' }),
      alice.api.serveStorage({ account: bob.pub, capacityGB: 1 }), alice.api.readFile('cid', { owner: bob.pub }),
    ]) expect((await refused(p))[0]).toBe('UNKNOWN_ACCOUNT');
    expect(alice.api.getChain(alice.pub)).toHaveLength(length);
    expect(alice.api.getAccount('nobody')).toEqual({ pub: 'nobody', known: false, frozen: false });
  });

  it('a payment or transfer to nobody known stops before anything is signed', async () => {
    const { alice } = await pair();
    vi.spyOn(alice.node, 'resolveAccount').mockResolvedValue(null);
    const { tokenId } = await alice.api.mintNft({ owner: alice.pub, contentRef: 'content' });
    for (const p of [alice.api.transferNft({ from: alice.pub, tokenId, to: 'nobody' }), alice.api.send({ from: alice.pub, to: 'nobody', amount: 1 })]) {
      expect(await refused(p)).toEqual(['NOT_FOUND', 'Recipient not found']);
    }
    expect(alice.api.listNfts(alice.pub)).toHaveLength(1);
  });

  it('a device that is behind takes in the newer blocks before it signs: signing on the old head would freeze the account', async () => {
    const { alice, bob } = await pair(), old = alice.api.getChain(alice.pub)[0]!;
    const phone = new NeuronNode('testnet', testIdentityPolicy('testnet'));
    Object.assign(phone.store, { isStarted: () => true });
    Object.assign(phone.net, { publishEngineBlock: (x: Block) => { alice.node.ledger.addBlock(x); }, publishInboxSignal() {} });
    for (const b of [old, bob.open]) phone.ledger.addBlock(b);
    phone.ledger.registerAccount({ pub: bob.pub, username: 'bob', balance: 0, nonce: 0, createdAt: 1, faceMapHash: '' } as never);
    vi.spyOn(phone, 'checkpointBeforeSend').mockResolvedValue(undefined);
    const api = new NeuronChainAPI(phone), claims = (phone as unknown as { claims: { ownChainIsCurrent(pub: string): Promise<boolean> } }).claims;
    api.registerKey(alice.keys);
    const newer = await alice.api.send({ from: alice.pub, to: 'bob', amount: 7 });
    let asked = 0;
    vi.spyOn(claims, 'ownChainIsCurrent').mockImplementation(async () => { if (asked++ === 0) { phone.ledger.addBlock(newer); return false; } return true; });
    const block = await api.send({ from: alice.pub, to: 'bob', amount: 8 });
    expect([asked, block.index, block.previousHash]).toEqual([2, newer.index + 1, newer.hash]);
    expect(alice.api.getAccount(alice.pub).frozen).toBe(false);

    // A relay that says "there is more" and never shows it holds a payment up for seconds, no longer.
    vi.useFakeTimers();
    vi.spyOn(claims, 'ownChainIsCurrent').mockResolvedValue(false);
    const held = api.send({ from: alice.pub, to: 'bob', amount: 9 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await held).index).toBe(newer.index + 2);
    vi.useRealTimers();
  });
});

describe('NeuronChainAPI — every read learns the file\'s sources first (S63)', () => {
  it('for each read method, before the store is asked; asking only this device asks nobody', async () => {
    const api = new NeuronChainAPI('testnet');
    const node = (api as unknown as { node: NeuronNode }).node;
    const calls: string[] = [];
    vi.spyOn(node, 'prepareRead').mockImplementation(async (cid) => { calls.push(`learn ${cid}`); });
    const meta = { mimeType: 'text/plain', size: 1 };
    Object.assign(node.store, { isStarted: () => true, hasLocalBlock: async () => false }, Object.fromEntries(['checkAvailability', 'retrieveStream'].map(m => [m, async (cid: string) => {
      calls.push(`read ${cid}`);
      return { stream: new Response(new Uint8Array([5])).body, meta, available: false };
    }])));
    for (const read of [() => api.readFile('c'), () => api.openFile('c'), () => api.checkFile('c')]) {
      calls.length = 0;
      expect(await read()).toMatchObject(meta);
      expect(calls).toEqual(['learn c', 'read c']);
    }
    expect((await api.readFile('c')).data).toEqual(new Uint8Array([5]));
    calls.length = 0;
    expect(await api.checkFile('c', { localOnly: true })).toEqual({ here: false });
    expect(calls).toEqual([]);
  });

  it('a file nobody shows is NOT_FOUND, and nothing works before the node runs', async () => {
    const api = new NeuronChainAPI('testnet'), node = (api as unknown as { node: NeuronNode }).node;
    expect((await refused(api.readFile('c')))[0]).toBe('NOT_STARTED');
    vi.spyOn(node, 'prepareRead').mockResolvedValue(undefined as never);
    Object.assign(node.store, { isStarted: () => true, retrieveStream: async () => null });
    expect((await refused(api.readFile('c')))[0]).toBe('NOT_FOUND');
    expect((await refused(api.openFile('c')))[0]).toBe('NOT_FOUND');
  });
});

describe('NeuronChainAPI — what the screens needed beside it (C3, C11, C12)', () => {
  function withNode() {
    const api = new NeuronChainAPI('testnet'), node = (api as unknown as { node: NeuronNode }).node;
    Object.assign(node.store, { isStarted: () => true });
    vi.spyOn(node, 'prepareRead').mockResolvedValue(undefined as never);
    return { api, node };
  }

  it('a relay is connected if its machine is, whichever of its addresses is listed; announcing one needs an account and its peer id', async () => {
    const { api, node } = withNode(), announced: unknown[] = [];
    Object.assign(node.net, {
      getKnownRelays: () => [{ addr: '/ip4/1.1.1.1/p2p/A', peerId: 'A', lastSeen: 5, failCount: 1 }, { addr: '/ip4/2.2.2.2/p2p/B', peerId: 'B', lastSeen: 6, failCount: 0 }],
      publishRelayAnnouncement: async (...a: unknown[]) => { announced.push(a); },
    });
    (node.net.libp2p as unknown as { getConnections(): unknown[] }).getConnections = () => [{ remotePeer: { toString: () => 'B' } }];
    expect(api.listRelays()).toEqual([
      { address: '/ip4/1.1.1.1/p2p/A', peerId: 'A', lastSeen: 5, failures: 1, connected: false },
      { address: '/ip4/2.2.2.2/p2p/B', peerId: 'B', lastSeen: 6, failures: 0, connected: true },
    ]);
    const address = '/dns4/x.org/tcp/443/wss/p2p/12D3KooWA';
    expect((await refused(api.announceRelay({ address, by: 'nobody' })))[0]).toBe('UNKNOWN_ACCOUNT');
    const keys = await generateKeyPair(), by = api.registerKey(keys);
    expect((await refused(api.announceRelay({ address: '/dns4/x.org/tcp/443/wss', by })))[0]).toBe('INVALID_INPUT');
    expect(announced).toEqual([]);
    await api.announceRelay({ address, by });
    expect(announced).toEqual([[address, keys]]);
  });

  it('forgetting a relay takes as many failures as evict one', async () => {
    const { api, node } = withNode(), failed: string[] = [];
    Object.assign(node.net, { markRelayFailed: async (a: string) => { failed.push(a); } });
    await api.forgetRelay('r');
    expect(failed).toEqual(Array(RELAY_FAIL_EVICT).fill('r'));
  });

  it('an account whose name is only its key has no name', () => {
    const { api, node } = withNode();
    node.ledger.registerAccount({ pub: 'p', username: 'p', balance: 0, nonce: 0, createdAt: 1, faceMapHash: '' } as never);
    expect(api.getAccount('p').username).toBeUndefined();
  });

  it('how many files there are is unknown, not zero, when no relay answers', async () => {
    const { api, node } = withNode(), ask = vi.spyOn(node, 'lookupFiles');
    ask.mockResolvedValue({ records: [], archiveTotals: [] });
    expect(await api.countFiles()).toBeNull();
    ask.mockResolvedValue({ records: [], archiveTotals: [3, 7] });
    expect(await api.countFiles()).toBe(7);
  });

  it('an offer says whether it is of this device, is live, and was ever measured', () => {
    const { api, node } = withNode(), p = { pub: 'p', capacityGB: 5, score: 1 };
    expect(api.getStorageOffer('p')).toBeNull();
    node.ledger.storageProviders.set('p', p as never);
    vi.spyOn(node.ledger, 'isProviderLive').mockReturnValue(true);
    Object.assign(node.storage, { registeredOnAnotherDevice: () => true, leavingAs: () => false, getReceipts: () => [], filledGB: () => null, growth: new OfferGrowth(memory()) });
    expect(api.getStorageOffer('p')).toEqual({ ...p, live: true, measured: false, onThisDevice: false, leaving: false, growToGB: null, filledGB: null });
    expect(api.listStorageProviders()).toMatchObject([{ pub: 'p', live: true, measured: false }]);
    p.capacityGB = 0;
    expect(api.getStorageOffer('p')).toBeNull();
  });

  it('leaving outlasts a change of the offered space, and an offer made anew starts without it', async () => {
    let left = '';
    const { api, node } = withNode(), p = { pub: 'p', capacityGB: 5, score: 1 }, keys = { pub: 'p', priv: '1'.repeat(64) };
    Object.assign(node, { localKeys: new Map([['p', keys]]) });
    Object.assign(node.storage, { registeredOnAnotherDevice: () => false, getReceipts: () => [], leaveAs: (pub: string, on: boolean) => { left = on ? pub : ''; }, leavingAs: (pub: string) => left === pub, filledGB: () => null, growth: new OfferGrowth(memory()) });
    expect(() => api.leaveStorage('p')).toThrow();                       // it offers nothing
    node.ledger.storageProviders.set('p', p as never);
    api.leaveStorage('p');
    expect(api.getStorageOffer('p')?.leaving).toBe(true);
    Object.assign(node, { writeOffer: async () => ({ success: true }) });
    await node.registerStorage('p', 7, keys as never);                   // only resized
    expect(api.getStorageOffer('p')?.leaving).toBe(true);
    p.capacityGB = 0;
    await node.registerStorage('p', 7, keys as never);
    p.capacityGB = 7;
    expect(api.getStorageOffer('p')?.leaving).toBe(false);
  });

  it('an offer may grow by itself up to a limit; saying only that writes no block, and without it the limit is gone', async () => {
    const { api, node } = withNode(), p = { pub: 'p', capacityGB: 15, score: 1 }, keys = { pub: 'p', priv: '1'.repeat(64) }, offered: number[] = [];
    Object.assign(node, { localKeys: new Map([['p', keys]]), registerStorage: async (_: string, gb: number) => { offered.push(gb); p.capacityGB = gb; return { success: true }; }, deregisterStorage: async () => ({ success: true }) });
    Object.assign(node.storage, { registeredOnAnotherDevice: () => false, getReceipts: () => [], leavingAs: () => false, filledGB: () => null, growth: new OfferGrowth(memory()) });
    node.ledger.storageProviders.set('p', p as never);
    const limit = () => api.getStorageOffer('p')?.growToGB;
    await api.serveStorage({ account: 'p', capacityGB: 15, growToGB: 50 });
    expect([offered, limit()]).toEqual([[], 50]);
    Object.assign(node.storage, { outgrown: async () => ({ pub: 'p', capacityGB: 30 }) });
    await (node as unknown as { growOffer(): Promise<void> }).growOffer();
    expect([offered, limit()]).toEqual([[30], 50]);                      // it grew, and may again
    await api.serveStorage({ account: 'p', capacityGB: 20 });
    expect([offered, limit()]).toEqual([[30, 20], null]);
    await api.serveStorage({ account: 'p', capacityGB: 20, growToGB: 20 });
    expect(limit()).toBeNull();                                          // no larger than it is
    await api.serveStorage({ account: 'p', capacityGB: 20, growToGB: 90 });
    await api.stopServing('p');
    expect(limit()).toBeNull();
  });

  it('a stream address is for a large file; for a small, a hidden or an absent one it says so', async () => {
    const { api, node } = withNode(), answer = (r: object) => Object.assign(node.store, { checkAvailability: async () => r });
    answer({ available: false, isStream: false });
    expect((await refused(api.openStreamUrl('c')))[0]).toBe('NOT_FOUND');
    answer({ available: true, isStream: false, meta: { mimeType: 'video/mp4', size: 9 } });
    expect((await refused(api.openStreamUrl('c')))[0]).toBe('INVALID_INPUT');
    answer({ available: true, isStream: true, meta: { mimeType: 'video/mp4', size: 9, encrypted: true, streamChunks: [{}, {}] } });
    expect(await api.checkFile('c')).toEqual({ here: true, mimeType: 'video/mp4', size: 9, visibility: 'private', pieces: 2 });
    expect(await refused(api.openStreamUrl('c'))).toEqual(['INTERNAL', 'This browser cannot play a file while it arrives']);
  });
});

describe('NeuronChainAPI — an account of the app\'s own (C9)', () => {
  const setup = async () => {
    const main = generateKeyPairEngine(), owner = testLedger();
    await owner.openAccount(main.pub, main, testIdentity(main.pub, 'nid-main'));
    const device = async () => {
      const api = new NeuronChainAPI('testnet'), node = (api as unknown as { node: NeuronNode }).node, sent = new Set<string>();
      Object.assign(node.store, { isStarted: () => true });
      Object.assign(node.net, { publishEngineBlock: (b: Block) => { sent.add(b.hash); } });
      vi.spyOn(node, 'relaysKnow').mockResolvedValue(true);
      return { api, node, sent };
    };
    const a = await device(), key = await a.api.createDeviceKey('shop'), answer = owner.answerJoinRequest(main.pub, main, key.request).answer!;
    return { a, device, o: { ...key, answer } };
  };

  it('joined twice at once, again later, and again from an empty browser it is one and the same first block', async () => {
    const { a, device, o } = await setup();
    const [x, y] = await Promise.all([a.api.joinAsDevice(o), a.api.joinAsDevice(o)]);
    expect(await a.api.joinAsDevice(o)).toBe(x);
    await new Promise(r => setTimeout(r, 5));
    const b = await device();
    expect([y, await b.api.joinAsDevice(o)]).toEqual([x, x]);
    expect([a.sent.size, [...b.sent]]).toEqual([1, [...a.sent]]);
    expect(a.api.getAccount(x).frozen).toBe(false);
  });

  it('is refused without the time the key was made at, or with another key', async () => {
    const { a, o } = await setup();
    expect((await refused(a.api.joinAsDevice({ ...o, madeAt: undefined as never })))[0]).toBe('INVALID_INPUT');
    expect((await refused(a.api.joinAsDevice({ ...o, madeAt: Date.now() + 60_000 })))[0]).toBe('INVALID_INPUT');
    expect((await refused(a.api.joinAsDevice({ ...o, keys: await generateKeyPair() })))[0]).toBe('INVALID_INPUT');
    expect(a.sent.size).toBe(0);
  });
});

describe('NeuronChainAPI — a payment goes to the key that was found', () => {
  it('whatever the name leads to on this device', async () => {
    const api = new NeuronChainAPI('testnet'), node = (api as unknown as { node: NeuronNode }).node, pub = api.registerKey(await generateKeyPair());
    Object.assign(node.store, { isStarted: () => true });
    vi.spyOn(node, 'resolveAccount').mockResolvedValue('the key found');
    vi.spyOn(node, 'writeOwn').mockImplementation(async (_, make) => make());
    const made = vi.spyOn(node.ledger, 'createSend').mockResolvedValue({ error: 'x' } as never), given = vi.spyOn(node.ledger, 'createTransferNft').mockResolvedValue({ error: 'x' } as never);
    await refused(api.send({ from: pub, to: 'maria', amount: 5 }));
    await refused(api.transferNft({ from: pub, tokenId: 't', to: 'maria' }));
    expect([made.mock.calls[0]![1], given.mock.calls[0]![2]]).toEqual(['the key found', 'the key found']);
  });
});
