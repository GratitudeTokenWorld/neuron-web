import './test-data-dir.js';
import { describe, it, expect } from 'vitest';
import { decodeBlock, encodeBlock } from '../src/engine/core/block.js';
import type { Block } from '../src/engine/core/block.js';
import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { selectDiscoveryBlocks } from '../src/engine/content/provider-discovery.js';
import { MAX_OFFLINE_MS } from '../src/engine/content/provider-ledger.js';
import { EngineRowStore, type EngineRow } from './engine-row-store.js';
import {
  buildHeadProof, buildTokenProof, deltaRows, findPendingSends, highestIndex, isContiguous, selectProviderBlockHexes,
} from './block-queries.js';
import { TestChain, hexOf } from './test-chains.js';
import { MAX_FUTURE_SKEW_MS } from './files.js';

// ── The oracle: the per-request scans the indexes replaced, as they were ──────
// (minus the in-query backfill of legacy rows, which the store now does on set),
// plus the bound on tombstones the scan lacked: at most `limit`, the newest,
// none dated past now + MAX_FUTURE_SKEW_MS.

/** A signer-chosen timestamp as a number; NaN and unconvertible as +Infinity (never served). */
const tsKey = (ts: unknown) => { try { const t = Number(ts); return Number.isNaN(t) ? Infinity : t; } catch { return Infinity; } };

const scan = {
  providers(rows: Iterable<EngineRow>, network: string, limit: number, now: number, salt = '', ringKey = '') {
    const blocks = [];
    for (const row of rows) {
      if (row.network !== network) continue;
      const rowType = String(row.type || '');
      if (rowType !== 'storage-register' && rowType !== 'storage-deregister') continue;
      try { blocks.push(decodeBlock(hexToBytes(row.blockHex))); } catch { /* skip bad row */ }
    }
    const served = selectDiscoveryBlocks(blocks, limit, now, { salt, ringKey });
    const regs = served.filter(b => b.type === 'storage-register');
    const tombs = served.filter(b => b.type === 'storage-deregister')
      .map((b, pos) => ({ b, pos, t: tsKey(b.timestamp) }))
      .filter(x => x.t <= now + MAX_FUTURE_SKEW_MS)
      .sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : x.pos - y.pos))
      .slice(-Math.max(0, limit) || Infinity)
      .sort((x, y) => x.pos - y.pos)
      .map(x => x.b);
    return [...regs, ...(limit > 0 ? tombs : [])].map(b => bytesToHex(encodeBlock(b)));
  },
  chain(rows: Iterable<EngineRow>, accountId: string, network: string) {
    return [...rows].filter(r => r.accountId === accountId && r.network === network).sort((a, b) => a.index - b.index);
  },
  headProof(rows: EngineRow[], network: string, pub: string, send: string) {
    const chain = scan.chain(rows, pub, network);
    const contiguous = isContiguous(chain);
    const sendRow = chain.find(r => r.hash === send);
    if (!contiguous || !sendRow || sendRow.index < 1) {
      return { ok: false, haveIndex: contiguous && chain.length > 0 ? chain[chain.length - 1].index : -1 };
    }
    const acc = new AccountAccumulator();
    for (const r of chain) acc.append(r.hash);
    return { ok: true, body: {
      openHex: chain[0].blockHex, headHex: chain[chain.length - 1].blockHex, sendHex: sendRow.blockHex,
      prevHex: chain[sendRow.index - 1].blockHex,
      openProof: acc.proofHex(0), sendProof: acc.proofHex(sendRow.index),
    } };
  },
  token(rows: EngineRow[], network: string, tokenId: string) {
    let mintRow: EngineRow | null = null;
    for (const r of rows) {
      if (r.network !== network) continue;
      if (r.type === 'nft-mint' && r.tokenId === tokenId) { mintRow = r; break; }
    }
    const chain = mintRow ? scan.chain(rows, mintRow.accountId, network) : [];
    if (!mintRow || !isContiguous(chain)) return null;
    const acc = new AccountAccumulator();
    for (const r of chain) acc.append(r.hash);
    return {
      openHex: chain[0].blockHex, headHex: chain[chain.length - 1].blockHex, mintHex: mintRow.blockHex,
      openProof: acc.proofHex(0), mintProof: acc.proofHex(mintRow.index),
    };
  },
  pending(rows: EngineRow[], network: string, pub: string) {
    const sends = [];
    let headIndex = -1;
    for (const r of rows) {
      if (r.network !== network) continue;
      if (r.accountId === pub && r.index > headIndex) headIndex = r.index;
      if ((r.type === 'send' || r.type === 'nft-send') && r.recipient === pub) {
        sends.push({ sender: r.accountId, blockHash: r.hash, shard: r.shard, type: r.type });
      }
    }
    return { headIndex, sends };
  },
  delta(rows: EngineRow[], accountId: string, network: string, haveIndex: number) {
    return rows.filter(r => r.accountId === accountId && r.network === network && r.index > haveIndex)
      .sort((a, b) => a.index - b.index);
  },
};

// ── A mixed archive: forks, rank ties, duplicate token ids, departures ───────

const OUTSIDER = '02' + 'a1'.repeat(32);
const T1 = 'aa'.repeat(32);
const T2 = 'bb'.repeat(32);
const NOW = 50_000_000;
const RECENT = NOW - MAX_OFFLINE_MS;            // inside the tombstone window
const STALE = NOW - 3 * MAX_OFFLINE_MS;         // past it

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(xs: readonly T[], rand: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function buildArchive() {
  const [a, b, c, d, e, f, m] = Array.from({ length: 7 }, (_, i) => new TestChain(1_000 + i));
  const reg = (ch: TestChain, capacityGB: unknown, timestamp: number) =>
    ch.append('storage-register', { storage: { capacityGB: capacityGB as number, deviceId: 'dev' }, timestamp });
  // `unknown`: a signed block carries whatever JSON its signer chose.
  const dereg = (ch: TestChain, timestamp: unknown) =>
    ch.append('storage-deregister', { storage: {}, timestamp: timestamp as number });

  a.append('send', { recipient: b.pub, amount: 1n });
  a.append('send', { recipient: OUTSIDER, amount: 1n });
  a.append('nft-mint', { tokenId: T1, contentRef: 'cid-1' });
  a.append('nft-send', { tokenId: T1, recipient: c.pub });
  reg(a, 5, 10_000); dereg(a, RECENT); reg(a, 8, 20_000);       // re-registered: live, newest register
  b.append('send', { recipient: a.pub, amount: 1n });
  reg(b, 0, 30_000);                                             // unusable capacity
  c.append('nft-mint', { tokenId: T1, contentRef: 'cid-dup' });   // a second minter claims T1
  c.append('nft-mint', { tokenId: T2, contentRef: 'cid-2' });
  reg(c, 3, 20_000);                                             // ties a's newest register on time
  reg(d, 4, 15_000); dereg(d, RECENT + 1);                       // departed, recently
  dereg(e, STALE);                                               // departed long ago, never registered
  reg(f, '7', 25_000); reg(f, -1, 26_000); reg(f, 6, 27_000);    // junk capacities, then a real one
  m.append('send', { recipient: a.pub, amount: 1n });            // mainnet only
  reg(m, 9, 40_000);
  // An honest recent departure, then deregisters from fresh keys with junk
  // timestamps archived after it: a non-numeric one sorted by archive order
  // alone, so later old ones landed behind the honest tombstone and the cutoff
  // search dropped it. NaN stays off the register side: the old sort's order
  // under a NaN comparator is implementation-defined, so it is no oracle.
  const [h, ...junk] = Array.from({ length: 9 }, (_, i) => new TestChain(2_000 + i));
  dereg(h, RECENT + 2);
  ['x', STALE, STALE, undefined, null, '5', 0, 0].forEach((ts, i) => dereg(junk[i], ts));

  const forks = [
    b.fork(1),                                                    // a forked chain is not contiguous
    c.fork(3, 'storage-register', { storage: { capacityGB: 11, deviceId: 'x' }, timestamp: 21_000 }), // same index: first-archived wins
  ];
  const rows: Array<{ block: Block; network: string }> = [];
  for (const ch of [a, b, c, d, e, f, h, ...junk]) for (const blk of ch.blocks) rows.push({ block: blk, network: 'testnet' });
  for (const blk of m.blocks) rows.push({ block: blk, network: 'mainnet' });
  for (const blk of forks) rows.push({ block: blk, network: 'testnet' });
  return { chains: [a, b, c, d, e, f, m, h, ...junk], rows, honestDeparture: h.blocks[1] };
}

const rowOf = (block: Block, network: string): EngineRow => ({
  hash: block.hash, accountId: block.accountId, index: block.index, shard: block.shard, network,
  blockHex: hexOf(block), type: block.type, recipient: block.recipient, tokenId: block.tokenId,
});

function expectAgreement(store: EngineRowStore, chains: TestChain[]) {
  const rows = [...store.values()];
  const pubs = [...chains.map(c => c.pub), OUTSIDER, 'nobody'];
  const hashes = [...new Set(rows.map(r => r.hash)), 'f'.repeat(64)];
  // Each departure's last instant inside the tombstone window, and the next.
  const nows = [0, NOW, 1e15, ...[RECENT + 1, RECENT + 2, STALE, 0, 5].flatMap(t => [t + 2 * MAX_OFFLINE_MS, t + 2 * MAX_OFFLINE_MS + 1])];
  for (const network of ['testnet', 'mainnet']) {
    for (const limit of [0, 1, 2, 3, 50]) {
      for (const now of nows) {
        for (const salt of ['', 'a', 'salt-2', 'ff'.repeat(16)]) {
          expect(selectProviderBlockHexes(store, network, limit, now, salt), `providers ${network} ${limit} ${now} ${salt}`)
            .toEqual(scan.providers(rows, network, limit, now, salt, store.discoveryRingKey));
        }
      }
    }
    for (const pub of pubs) {
      expect(store.chain(network, pub)).toEqual(scan.chain(rows, pub, network));
      expect(findPendingSends(store, network, pub)).toEqual(scan.pending(rows, network, pub));
      expect(highestIndex(store, network, pub)).toBe(scan.pending(rows, network, pub).headIndex);
      for (let have = -1; have <= 8; have++) {
        expect(deltaRows(store, pub, network, have)).toEqual(scan.delta(rows, pub, network, have));
      }
      for (const send of hashes) {
        expect(buildHeadProof(store, network, pub, send)).toEqual(scan.headProof(rows, network, pub, send));
      }
    }
    for (const tokenId of [T1, T2, 'cc'.repeat(32), '']) {
      expect(buildTokenProof(store, network, tokenId)).toEqual(scan.token(rows, network, tokenId));
    }
  }
}

describe('the indexed archive queries agree with the scans they replaced', () => {
  const { chains, rows, honestDeparture } = buildArchive();

  it('on a shuffled archive with forks, rank ties, duplicate token ids and departures', () => {
    for (const seed of [1, 2, 3]) {
      const rand = mulberry32(seed);
      const store = new EngineRowStore();
      for (const { block, network } of shuffled(rows, rand)) store.set(block.hash, rowOf(block, network));
      expectAgreement(store, chains);
    }
  });

  it('the fixture exercises what it claims (so agreement is not vacuous)', () => {
    const store = new EngineRowStore();
    for (const { block, network } of rows) store.set(block.hash, rowOf(block, network));
    expect(selectProviderBlockHexes(store, 'testnet', 50, NOW).length).toBeGreaterThan(3);   // ranked + a tombstone
    expect(selectProviderBlockHexes(store, 'mainnet', 50, NOW).length).toBe(1);
    expect(selectProviderBlockHexes(store, 'testnet', 50, NOW)).toContain(hexOf(honestDeparture));   // what the junk must not hide
    expect(findPendingSends(store, 'testnet', chains[0].pub).sends.length).toBe(1);
    expect(buildTokenProof(store, 'testnet', T1)).not.toBeNull();
    expect(buildHeadProof(store, 'testnet', chains[0].pub, chains[0].blocks[1].hash).ok).toBe(true);
    expect(buildHeadProof(store, 'testnet', chains[1].pub, chains[1].blocks[1].hash).ok).toBe(false);   // forked
  });

  it('after rows are removed, re-added (a new place in archive order) and replaced in place', () => {
    for (const seed of [4, 5]) {
      const rand = mulberry32(seed);
      const store = new EngineRowStore();
      for (const { block, network } of rows) store.set(block.hash, rowOf(block, network));
      const removed = rows.filter(() => rand() < 0.3);
      for (const { block } of removed) expect(store.delete(block.hash)).toBe(true);
      expect(store.delete('not-a-key')).toBe(false);
      expectAgreement(store, chains);

      for (const { block, network } of removed.slice(0, removed.length >> 1)) store.set(block.hash, rowOf(block, network));
      expectAgreement(store, chains);

      // Replacement under a held key — the same row again, and another block's row
      // (another account, type and network), which must move every index entry.
      const held = [...store.keys()];
      for (let i = 0; i < 6; i++) {
        const key = held[Math.floor(rand() * held.length)];
        const other = rows[Math.floor(rand() * rows.length)];
        store.set(key, i % 2 ? store.get(key)! : rowOf(other.block, other.network === 'testnet' ? 'mainnet' : 'testnet'));
      }
      expectAgreement(store, chains);
    }
  });

  it('every index entry goes with its row: delete-all and clear both leave nothing behind', () => {
    const store = new EngineRowStore();
    for (const { block, network } of rows) store.set(block.hash, rowOf(block, network));
    expect(store.indexEntries).toBeGreaterThan(rows.length);
    for (const { block } of rows) store.delete(block.hash);
    expect(store.size).toBe(0);
    expect(store.indexEntries).toBe(0);

    for (const { block, network } of rows) store.set(block.hash, rowOf(block, network));
    store.clear();
    expect(store.indexEntries).toBe(0);
    expectAgreement(store, chains);
  });

  it('a timestamp no number can be made of neither throws on archiving nor hides a departure — nor is it served', () => {
    // `now - ts` throws on it (the old scan failed the whole request), so it
    // has no oracle; like any time past the skew bound, it is never served.
    const unconvertible = JSON.parse('{"toString":1}') as unknown as number;
    const store = new EngineRowStore();
    const honest = new TestChain().append('storage-deregister', { storage: {}, timestamp: NOW });
    const junk = [unconvertible, STALE, STALE].map(timestamp =>
      new TestChain().append('storage-deregister', { storage: {}, timestamp }));
    for (const b of [honest, ...junk]) expect(() => store.set(b.hash, rowOf(b, 'testnet'))).not.toThrow();
    expect(selectProviderBlockHexes(store, 'testnet', 5, NOW)).toEqual([hexOf(honest)]);
  });

  it('tombstones are bounded: none dated past the skew, at most `limit`, the newest kept', () => {
    const store = new EngineRowStore();
    // Fresh keys, no register needed: each one a deregister its signer dated.
    const far = ['x', null, 1e300, NOW + MAX_FUTURE_SKEW_MS + 1].map(timestamp =>
      new TestChain().append('storage-deregister', { storage: {}, timestamp: timestamp as number }));
    const edge = new TestChain().append('storage-deregister', { storage: {}, timestamp: NOW + MAX_FUTURE_SKEW_MS });
    const recent = Array.from({ length: 30 }, (_, i) =>
      new TestChain().append('storage-deregister', { storage: {}, timestamp: NOW - 1_000 * (30 - i) }));
    for (const b of [...far, edge, ...recent]) store.set(b.hash, rowOf(b, 'testnet'));
    const served = selectProviderBlockHexes(store, 'testnet', 5, NOW);
    expect(served).toHaveLength(5);
    for (const b of far) expect(served).not.toContain(hexOf(b));
    expect(served).toEqual([edge, ...recent.slice(-4)].map(hexOf));   // the newest five, in archive order
    expect(selectProviderBlockHexes(store, 'testnet', 0, NOW)).toEqual([]);
  });

  it('the newest register leaving re-ranks the provider on the one before it', () => {
    const store = new EngineRowStore();
    const p = new TestChain();
    const r1 = p.append('storage-register', { storage: { capacityGB: 2 }, timestamp: 100 });
    const r2 = p.append('storage-register', { storage: { capacityGB: 0 }, timestamp: 200 });   // unusable
    for (const b of p.blocks) store.set(b.hash, rowOf(b, 'testnet'));
    expect(selectProviderBlockHexes(store, 'testnet', 5, 0)).toEqual([]);
    store.delete(r2.hash);
    expect(selectProviderBlockHexes(store, 'testnet', 5, 0)).toEqual([hexOf(r1)]);
  });
});
