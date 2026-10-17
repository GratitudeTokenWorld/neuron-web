import { describe, it, expect } from 'vitest';
import { GossipObservations, MAX_SCORE_RECEIPTS_PER_PROVIDER, MAX_ADDRS_PER_CID } from './gossip-observations';
import type { StorageReceipt } from './types';

const WINDOW = 1_000_000;

function setup() {
  const known = new Map<string, string | undefined>([['p1', 'addr-p1'], ['p2', undefined]]);
  const tracked = new Set<string>(['own-cid']);
  const o = new GossipObservations({
    isKnownProvider: pub => known.has(pub),
    isTracked: cid => tracked.has(cid),
    knownAddrOf: pub => known.get(pub),
    windowMs: () => WINDOW,
  });
  return { o, known, tracked };
}

const R = (o: Partial<StorageReceipt>): StorageReceipt => ({
  providerPub: 'p1', requesterPub: 'r', cid: 'own-cid', latencyMs: 10, success: true, timestamp: 0, signature: 's', ...o,
});

describe('GossipObservations — score windows', () => {
  it('stores nothing for a provider that does not exist', () => {
    const { o } = setup();
    for (let i = 0; i < 50; i++) expect(o.recordScore(R({ providerPub: `ghost-${i}` }), 0)).toBeUndefined();
    expect(o.sizes().providers).toBe(0);
  });

  it('caps one provider\'s window however many receipts arrive inside it', () => {
    const { o } = setup();
    let list: StorageReceipt[] | undefined;
    for (let i = 0; i < MAX_SCORE_RECEIPTS_PER_PROVIDER + 500; i++) {
      list = o.recordScore(R({ timestamp: 10 + i, requesterPub: `r${i}` }), 100);
    }
    expect(list).toHaveLength(MAX_SCORE_RECEIPTS_PER_PROVIDER);
    expect(o.receiptsFor('p1')).toHaveLength(MAX_SCORE_RECEIPTS_PER_PROVIDER);
  });

  it('sweep drops expired windows and providers no longer known', () => {
    const { o, known } = setup();
    o.recordScore(R({ providerPub: 'p1', timestamp: 0 }), 0);
    o.recordScore(R({ providerPub: 'p2', timestamp: 5 * WINDOW }), 5 * WINDOW);
    known.delete('p2');
    o.sweep(5 * WINDOW);                       // p1's receipt has aged out; p2 is gone
    expect(o.sizes().providers).toBe(0);
  });
});

describe('GossipObservations — holder addresses', () => {
  it('believes an (unsigned) address only when it is the known provider\'s own', () => {
    const { o } = setup();
    expect(o.routableAddr(R({ providerSmokeAddr: 'addr-p1' }))).toBe('addr-p1');
    expect(o.routableAddr(R({ providerSmokeAddr: 'attacker-addr' }))).toBeUndefined();
    expect(o.routableAddr(R({ providerPub: 'ghost', providerSmokeAddr: 'attacker-addr' }))).toBeUndefined();
    expect(o.routableAddr(R({ providerPub: 'p2', providerSmokeAddr: 'any' }))).toBeUndefined();  // no address on file
    expect(o.routableAddr(R({}))).toBeUndefined();
  });

  it('learns addresses for tracked CIDs only, capped per CID', () => {
    const { o } = setup();
    for (let i = 0; i < 100; i++) o.learnAddr(`foreign-${i}`, 'a');
    expect(o.sizes().cids).toBe(0);
    for (let i = 0; i < MAX_ADDRS_PER_CID + 40; i++) o.learnAddr('own-cid', `addr-${i}`);
    const kept = [...o.addrsFor('own-cid')!];
    expect(kept).toHaveLength(MAX_ADDRS_PER_CID);
    expect(kept.at(-1)).toBe(`addr-${MAX_ADDRS_PER_CID + 39}`);   // newest kept
  });

  it('sweep drops CIDs we stopped tracking; a replace carries holders across', () => {
    const { o } = setup();
    o.learnAddr('own-cid', 'addr-p1');
    o.moveCid('own-cid', 'new-cid');
    expect([...o.addrsFor('new-cid')!]).toEqual(['addr-p1']);
    expect(o.addrsFor('own-cid')).toBeUndefined();
    o.sweep(0);                                // new-cid never became tracked
    expect(o.sizes().cids).toBe(0);
  });
});
