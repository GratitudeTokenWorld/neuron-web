import './test-data-dir.js';
import { describe, it, expect } from 'vitest';
import { createBlock, decodeBlock, encodeBlock } from '../src/engine/core/block.js';
import type { Block } from '../src/engine/core/block.js';
import { BlockCodecError, bytesToBase64 } from '../src/engine/core/block-codec.js';
import { AccountAccumulator, MerkleTree, segmentPath } from '../src/engine/core/accumulator.js';
import { hashHex, utf8ToBytes } from '../src/engine/core/hash.js';
import { selectDiscoveryBlocks } from '../src/engine/content/provider-discovery.js';
import { MAX_OFFLINE_MS } from '../src/engine/content/provider-ledger.js';
import { EngineRowStore, type EngineRow } from './engine-row-store.js';
import {
  SegmentTrees, buildEarlierAnswer, buildHeadProof, buildStartAnswer, buildTokenProof, deltaRows, findPendingSends, isContiguous, selectProviderBlocks, wholeThrough,
} from './block-queries.js';
import { TestChain, b64Of } from './test-chains.js';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { createSubOpenBlock } from '../src/engine/core/sub-accounts.js';
import { MAX_FUTURE_SKEW_MS } from './files.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { all, checkpoint, mint, open, pub, send } from '../src/ledger/test-chains.js';
import { testLedger } from '../src/ledger/test-ledger.js';
import { testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { verifyMintProof, verifyPacket } from '../src/engine/core/counterparty-proof.js';
import { fetchCheckpointStart, fetchEarlierBlock, fetchHeadProof, fetchMintProof } from '../src/network/account-resolver.js';

// ── The oracle: the per-request scans the indexes replaced, as they were ──────
// (minus the in-query backfill of legacy rows, which the store now does on set),
// plus the bound on tombstones the scan lacked: at most `limit`, the newest,
// none dated past now + MAX_FUTURE_SKEW_MS.

/** A signer-chosen timestamp as a number; NaN and unconvertible as +Infinity (never served). */
const tsKey = (ts: unknown) => { try { const t = Number(ts); return Number.isNaN(t) ? Infinity : t; } catch { return Infinity; } };

const scan = {
  providers(
    rows: Iterable<EngineRow>, network: string, limit: number, now: number, salt = '', ringKey = '',
    listed: (network: string, account: string) => boolean = LIST_ALL,
  ) {
    const blocks = [];
    // Listed: present, AND its open archived here (an index-0 row is admitted only as an attested open).
    const opened = new Set([...rows].filter(r => r.network === network && r.index === 0).map(r => r.accountId));
    for (const row of rows) {
      if (row.network !== network) continue;
      const rowType = String(row.type || '');
      if (rowType !== 'storage-register' && rowType !== 'storage-deregister') continue;
      try { blocks.push(decodeBlock(row.block)); } catch { /* skip bad row */ }
    }
    const served = selectDiscoveryBlocks(blocks, limit, now, { salt, ringKey, listed: a => opened.has(a) && listed(network, a) });
    const regs = served.filter(b => b.type === 'storage-register');
    const tombs = served.filter(b => b.type === 'storage-deregister')
      .map((b, pos) => ({ b, pos, t: tsKey(b.timestamp) }))
      .filter(x => x.t <= now + MAX_FUTURE_SKEW_MS)
      .sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : x.pos - y.pos))
      .slice(-Math.max(0, limit) || Infinity)
      .sort((x, y) => x.pos - y.pos)
      .map(x => x.b);
    return [...regs, ...(limit > 0 ? tombs : [])].map(b => bytesToBase64(encodeBlock(b)));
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
    const anchor = Math.max(0, ...chain.filter(r => r.index < sendRow.index && r.type === 'checkpoint').map(r => r.index));
    const acc = new MerkleTree();
    for (const r of chain) acc.add(r.hash);
    return { ok: true, body: {
      open: bytesToBase64(chain[0].block), head: bytesToBase64(chain[chain.length - 1].block), send: bytesToBase64(sendRow.block),
      // D19: the history runs from the latest checkpoint before the send (or the open).
      history: chain.slice(anchor, sendRow.index).map(r => bytesToBase64(r.block)),
      ...(anchor > 0 ? { anchorParent: bytesToBase64(chain[anchor - 1].block) } : {}),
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
    const acc = new MerkleTree();
    for (const r of chain) acc.add(r.hash);
    return {
      open: bytesToBase64(chain[0].block), head: bytesToBase64(chain[chain.length - 1].block), mint: bytesToBase64(mintRow.block),
      openProof: acc.proofHex(0), mintProof: acc.proofHex(mintRow.index),
    };
  },
  pending(rows: EngineRow[], network: string, pub: string) {
    const sends = [], claimed = new Set(rows.filter(r => r.network === network && r.accountId === pub && /^(nft-)?receive$/.test(r.type!)).map(r => r.sourceHash));
    let headIndex = -1;
    for (const r of rows) {
      if (r.network !== network) continue;
      if (r.accountId === pub && r.index > headIndex) headIndex = r.index;
      if ((r.type === 'send' || r.type === 'nft-send') && r.recipient === pub && !claimed.has(r.hash)) {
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
/** The scans predate presence listing: every usable registration is listed. */
const LIST_ALL = () => true;

const NOW = 50_000_000 + 3 * MAX_OFFLINE_MS;      // so STALE is a timestamp a block can carry (≥ 0)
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
  const dereg = (ch: TestChain, timestamp: number) =>
    ch.append('storage-deregister', { storage: {}, timestamp });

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
  reg(f, -7, 25_000); reg(f, -1, 26_000); reg(f, 6, 27_000);     // junk capacities, then a real one
  b.append('receive', { sourceHash: a.blocks[1].hash, amount: 1n });   // the recipient's claim…
  d.append('receive', { sourceHash: a.blocks[1].hash, amount: 1n });   // …and a stranger's, naming the same send
  m.append('send', { recipient: a.pub, amount: 1n });            // mainnet only
  reg(m, 9, 40_000);
  // An honest recent departure, then deregisters from fresh keys with junk
  // timestamps archived after it, which must not land in front of the honest
  // tombstone. (A non-numeric timestamp can no longer be signed: the block
  // codec types it — block-codec.ts.)
  const [h, ...junk] = Array.from({ length: 9 }, (_, i) => new TestChain(2_000 + i));
  dereg(h, RECENT + 2);
  [Number.MAX_SAFE_INTEGER, STALE, STALE, 0, 0, 5, 0, 0].forEach((ts, i) => dereg(junk[i], ts));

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
  block: encodeBlock(block), type: block.type, recipient: block.recipient, tokenId: block.tokenId, sourceHash: block.sourceHash,
});

function expectAgreement(
  store: EngineRowStore, chains: TestChain[], listed: (network: string, account: string) => boolean = LIST_ALL,
) {
  const rows = [...store.values()];
  const pubs = [...chains.map(c => c.pub), OUTSIDER, 'nobody'];
  const hashes = [...new Set(rows.map(r => r.hash)), 'f'.repeat(64)];
  // Each departure's last instant inside the tombstone window, and the next.
  const nows = [0, NOW, 1e15, ...[RECENT + 1, RECENT + 2, STALE, 0, 5].flatMap(t => [t + 2 * MAX_OFFLINE_MS, t + 2 * MAX_OFFLINE_MS + 1])];
  for (const network of ['testnet', 'mainnet']) {
    for (const limit of [0, 1, 2, 3, 50]) {
      for (const now of nows) {
        for (const salt of ['', 'a', 'salt-2', 'ff'.repeat(16)]) {
          expect(selectProviderBlocks(store, network, limit, now, salt), `providers ${network} ${limit} ${now} ${salt}`)
            .toEqual(scan.providers(rows, network, limit, now, salt, store.discoveryRingKey, listed));
        }
      }
    }
    for (const pub of pubs) {
      expect(store.chain(network, pub)).toEqual(scan.chain(rows, pub, network));
      expect(findPendingSends(store, network, pub)).toEqual(scan.pending(rows, network, pub));
      const held = new Set(scan.chain(rows, pub, network).map(r => r.index));
      expect(wholeThrough(store, network, pub)).toBe([...Array(held.size + 1).keys()].find(i => !held.has(i))! - 1);
      for (let have = -1; have <= 8; have++) {
        expect(deltaRows(store, pub, network, have)).toEqual(scan.delta(rows, pub, network, have));
      }
      for (const send of hashes) {
        expect(buildHeadProof(store, network, pub, send)).toEqual(scan.headProof(rows, network, pub, send));
        expect(store.claimedBy(network, send, pub)).toBe(rows.some(r =>
          r.network === network && r.type === 'receive' && r.sourceHash === send && r.accountId === pub));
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
      const store = new EngineRowStore(LIST_ALL);
      for (const { block, network } of shuffled(rows, rand)) store.set(block.hash, rowOf(block, network));
      expectAgreement(store, chains);
    }
  });

  it('the fixture exercises what it claims (so agreement is not vacuous)', () => {
    const store = new EngineRowStore(LIST_ALL);
    for (const { block, network } of rows) store.set(block.hash, rowOf(block, network));
    expect(selectProviderBlocks(store, 'testnet', 50, NOW).length).toBeGreaterThan(3);   // ranked + a tombstone
    expect(selectProviderBlocks(store, 'mainnet', 50, NOW).length).toBe(1);
    expect(selectProviderBlocks(store, 'testnet', 50, NOW)).toContain(b64Of(honestDeparture));   // what the junk must not hide
    expect(findPendingSends(store, 'testnet', chains[0].pub).sends.length).toBe(1);
    expect(buildTokenProof(store, 'testnet', T1)).not.toBeNull();
    expect(buildHeadProof(store, 'testnet', chains[0].pub, chains[0].blocks[1].hash).ok).toBe(true);
    expect(buildHeadProof(store, 'testnet', chains[1].pub, chains[1].blocks[1].hash).ok).toBe(false);   // forked
    const claimed = chains[0].blocks[1].hash;
    expect([chains[1], chains[3], chains[2]].map(c => store.claimedBy('testnet', claimed, c.pub))).toEqual([true, true, false]);
    expect(store.claimedBy('mainnet', claimed, chains[1].pub)).toBe(false);
  });

  it('after rows are removed, re-added (a new place in archive order) and replaced in place', () => {
    for (const seed of [4, 5]) {
      const rand = mulberry32(seed);
      const store = new EngineRowStore(LIST_ALL);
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

  it('with presence: the page is the same salted ring slice, cut from the LISTED providers only (T4)', () => {
    for (const seed of [6, 7]) {
      const rand = mulberry32(seed);
      const heard = new Set<string>();
      const listed = (network: string, account: string) => heard.has(`${network}\0${account}`);
      const store = new EngineRowStore(listed);
      const relist = (network: string, account: string, on: boolean) => {
        if (on) heard.add(`${network}\0${account}`); else heard.delete(`${network}\0${account}`);
        store.relistProvider(network, account);
      };
      const accounts = [...chains.map(c => c.pub), OUTSIDER];
      // Half heard before their rows arrive, the rest after.
      for (const a of accounts) if (rand() < 0.5) relist('testnet', a, true);
      for (const { block, network } of shuffled(rows, rand)) store.set(block.hash, rowOf(block, network));
      const all = new EngineRowStore(LIST_ALL);
      for (const { block, network } of rows) all.set(block.hash, rowOf(block, network));
      // Not vacuous: some registered providers are listed and some are not.
      expect(store.listedProviders('testnet')).toBeGreaterThan(0);
      expect(store.listedProviders('testnet')).toBeLessThan(all.listedProviders('testnet'));
      expectAgreement(store, chains, listed);
      for (const a of accounts) relist('testnet', a, rand() < 0.5);
      relist('mainnet', chains[6].pub, true);
      expectAgreement(store, chains, listed);
      for (const a of accounts) relist('testnet', a, false);
      expectAgreement(store, chains, listed);
      expect(store.listedProviders('testnet')).toBe(0);
    }
  });

  it('every index entry goes with its row: delete-all and clear both leave nothing behind', () => {
    const store = new EngineRowStore(LIST_ALL);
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

  it('a timestamp no number can be made of cannot be signed, so it can never reach the archive', () => {
    // Under JSON `now - ts` threw on it (the old scan failed the whole request).
    const unconvertible = JSON.parse('{"toString":1}') as unknown as number;
    expect(() => new TestChain().append('storage-deregister', { storage: {}, timestamp: unconvertible })).toThrow(BlockCodecError);
  });

  it('tombstones are bounded: none dated past the skew, at most `limit`, the newest kept', () => {
    const store = new EngineRowStore(LIST_ALL);
    // Fresh keys, no register needed: each one a deregister its signer dated.
    const far = [Number.MAX_SAFE_INTEGER, 2 ** 52, NOW + MAX_FUTURE_SKEW_MS + 1].map(timestamp =>
      new TestChain().append('storage-deregister', { storage: {}, timestamp }));
    const edge = new TestChain().append('storage-deregister', { storage: {}, timestamp: NOW + MAX_FUTURE_SKEW_MS });
    const recent = Array.from({ length: 30 }, (_, i) =>
      new TestChain().append('storage-deregister', { storage: {}, timestamp: NOW - 1_000 * (30 - i) }));
    for (const b of [...far, edge, ...recent]) store.set(b.hash, rowOf(b, 'testnet'));
    const served = selectProviderBlocks(store, 'testnet', 5, NOW);
    expect(served).toHaveLength(5);
    for (const b of far) expect(served).not.toContain(b64Of(b));
    expect(served).toEqual([edge, ...recent.slice(-4)].map(b64Of));   // the newest five, in archive order
    expect(selectProviderBlocks(store, 'testnet', 0, NOW)).toEqual([]);
  });

  it('the newest register leaving re-ranks the provider on the one before it', () => {
    const store = new EngineRowStore(LIST_ALL);
    const p = new TestChain();
    const r1 = p.append('storage-register', { storage: { capacityGB: 2 }, timestamp: 100 });
    const r2 = p.append('storage-register', { storage: { capacityGB: 0 }, timestamp: 200 });   // unusable
    for (const b of p.blocks) store.set(b.hash, rowOf(b, 'testnet'));
    expect(selectProviderBlocks(store, 'testnet', 5, 0)).toEqual([]);
    store.delete(r2.hash);
    expect(selectProviderBlocks(store, 'testnet', 5, 0)).toEqual([b64Of(r1)]);
  });
});

describe('proofs across a permanent checkpoint, as the client reads them', () => {
  it('a send and a mint behind the head\'s segment verify from the relay\'s JSON', async () => {
    clearEngineBlocks();
    const alice = open(), bob = open();
    const token = mint(alice).tokenId!;
    const before = send(alice, bob, 100n);
    const v = testLedger();
    for (const b of all(alice)) v.addBlock(b);
    const cp = checkpoint(alice, v);
    const after = send(alice, bob, 200n);
    for (const b of alice.blocks) archiveEngineBlock(encodeBlock(b), 'testnet');
    const relay = (async (url: string) => {
      const q = new URL(url).searchParams;
      const body = url.includes('/token') ? buildTokenProof(engineBlockStore, 'testnet', q.get('id')!)
        : buildHeadProof(engineBlockStore, 'testnet', q.get('pub')!, q.get('send')!);
      return { ok: true, json: async () => JSON.parse(JSON.stringify('body' in body! ? body.body : body)) };
    }) as unknown as typeof fetch;
    const policy = testIdentityPolicy('testnet');
    for (const s of [before, after]) {
      const p = (await fetchHeadProof(['http://r'], pub(alice), s.hash, 'testnet', relay))!;
      expect([p.base?.hash, p.sendClosed?.checkpoint.hash]).toEqual([cp.hash, s === before ? cp.hash : undefined]);
      expect(verifyPacket(p, pub(bob), policy)).toEqual({ ok: true });
    }
    expect(verifyMintProof((await fetchMintProof(['http://r'], token, 'testnet', relay))!, token, policy)).toEqual({ ok: true });
    clearEngineBlocks();
  });
});

describe('/checkpoint-start and /checkpoint-earlier, as the client reads them', () => {
  it('start a chain from the relay\'s JSON; a lying relay hides no honest one; a gap or a fork serves nothing', async () => {
    clearEngineBlocks();
    const alice = open(), bob = open();
    const old = send(alice, bob, 100n);
    send(alice, bob, 1n);
    const v = testLedger();
    for (const b of all(alice, bob)) v.addBlock(b);
    const cp = checkpoint(alice, v);
    v.addBlock(cp);
    const after = send(alice, bob, 200n);
    v.addBlock(after);
    for (const b of alice.blocks) archiveEngineBlock(encodeBlock(b), 'testnet');
    const policy = v.checkpointPolicy;
    const relays = (async (url: string) => {
      const q = new URL(url).searchParams;
      const body = url.includes('/checkpoint-earlier') ? buildEarlierAnswer(engineBlockStore, 'testnet', q.get('hash')!, policy.periodMs)
        : buildStartAnswer(engineBlockStore, 'testnet', q.get('pub')!, policy);
      const lie = url.startsWith('http://liar') && body ? { ...body, ...('state' in body ? { state: '010000000100' + 'ab'.repeat(32) } : { proof: [] }) } : body;
      return { ok: !!body, json: async () => JSON.parse(JSON.stringify(lie)) };
    }) as unknown as typeof fetch;
    const l = testLedger();
    const bases = ['http://liar', 'http://r'];
    expect(await fetchCheckpointStart(bases.slice(0, 1), pub(alice), 'testnet', s => l.startFromCheckpoint(s).success, relays)).toBeNull();
    expect((await fetchCheckpointStart(bases, pub(alice), 'testnet', s => l.startFromCheckpoint(s).success, relays))!.checkpoint.hash).toBe(cp.hash);
    for (const r of deltaRows(engineBlockStore, pub(alice), 'testnet', cp.index)) expect(l.addBlock(decodeBlock(r.block)).success).toBe(true);
    expect(l.checkpointStatement(pub(alice))).toEqual(v.checkpointStatement(pub(alice)));
    expect(l.unclaimedSends.has(old.hash)).toBe(false);
    expect(await fetchEarlierBlock(bases, old.hash, 'testnet', e => l.showEarlierBlock(e).success, relays)).not.toBeNull();
    expect(l.unclaimedSends.has(old.hash)).toBe(true);
    // The head's own segment is closed by nothing yet; the other network holds nothing.
    expect(buildEarlierAnswer(engineBlockStore, 'testnet', after.hash, policy.periodMs)).toBeNull();
    expect(buildEarlierAnswer(engineBlockStore, 'mainnet', old.hash, policy.periodMs)).toBeNull();
    engineBlockStore.delete(`testnet:${old.hash}`);
    expect(buildStartAnswer(engineBlockStore, 'testnet', pub(alice), policy)).toBeNull();
    expect(buildEarlierAnswer(engineBlockStore, 'testnet', alice.blocks[0]!.hash, policy.periodMs)).toBeNull();
    clearEngineBlocks();
  });
});

// ── Trees of long segments are kept (SCREENING §1: what bounds them) ─────────

describe('the trees of long segments', () => {
  const chainOf = (name: string, n: number) => Array.from({ length: n }, (_, i) => ({ hash: hashHex(utf8ToBytes(`${name} ${i}`)) }));
  const fresh = (chain: { hash: string }[], from: number, to: number) => { const t = new MerkleTree(); for (const b of chain.slice(from, to)) t.add(b.hash); return t; };

  it('a kept tree answers as a fresh one: again, for a longer chain, and for one that now shows another block', () => {
    const trees = new SegmentTrees(), a = chainOf('a', 900);
    const same = (chain: { hash: string }[], from = 0) => {
      const kept = trees.over(chain, from, chain.length), want = fresh(chain, from, chain.length);
      expect([kept.size, kept.rootHex(), kept.proofHex(3)]).toEqual([want.size, want.rootHex(), want.proofHex(3)]);
      return kept;
    };
    const first = same(a.slice(0, 700));
    expect(same(a.slice(0, 700))).toBe(first);
    expect(same(a)).toBe(first);                        // grown by what is new
    const other = [...a]; other[400] = chainOf('b', 1)[0]!;
    expect(same(other)).not.toBe(first);                // one signed block of two at a height
    same(other.slice(0, 600));                          // and a shorter one
    same(a, 100);                                       // a later segment of the same chain
    expect(segmentPath(a, [0], 5, trees.over)).toEqual(segmentPath(a, [0], 5));
  });

  it('keeps no more blocks than its limit, drops the longest unused, and leaves short segments out', () => {
    const trees = new SegmentTrees(2_000), [a, b, c] = ['a', 'b', 'c'].map(n => chainOf(n, 900)) as [{ hash: string }[], { hash: string }[], { hash: string }[]];
    trees.over(a, 0, 100);
    expect(trees.size).toEqual({ segments: 0, blocks: 0 });
    const ta = trees.over(a, 0, 900), tb = trees.over(b, 0, 900);
    expect(trees.over(a, 0, 900)).toBe(ta);
    trees.over(c, 0, 900);
    expect(trees.size).toEqual({ segments: 2, blocks: 1_800 });
    expect(trees.over(a, 0, 900)).toBe(ta);
    expect(trees.over(b, 0, 900)).not.toBe(tb);
    trees.over(chainOf('d', 2_001), 0, 2_001);          // longer than the limit alone: answered, not kept
    expect(trees.size.blocks).toBeLessThanOrEqual(2_000);
    for (let i = 0; i < 20; i++) trees.over(chainOf(`e${i}`, 600), 0, 600);
    expect(trees.size).toEqual({ segments: 3, blocks: 1_800 });
  });
});

// ── A device its main revoked (storage-node.md §3) ───────────────────────────

describe('discovery leaves out a device its own main revoked', () => {
  function device(main: TestChain) {
    const keys = generateKeyPair();
    const acc = new AccountAccumulator();
    const genesis = createSubOpenBlock({ network: 'testnet', child: keys, parent: main.kp, label: 'rack1', timestamp: 2_000 }, acc);
    const register = createBlock({
      accountId: keys.pub, index: 1, type: 'storage-register', previousHash: genesis.hash, shard: genesis.shard, timestamp: NOW - 1_000,
      balance: 0n, storage: { capacityGB: 5, deviceId: 'rack' },
    }, keys.priv, acc);
    return { keys, genesis, register };
  }
  const revoke = (by: TestChain, dev: ReturnType<typeof device>) => by.append('sub-revoke', {
    recipient: dev.keys.pub, sourceHash: dev.genesis.hash, cutIndex: 0, amount: 0n,
  });
  const listed = (store: EngineRowStore) => selectProviderBlocks(store, 'testnet', 50, NOW).map(t => decodeBlock(Buffer.from(t, 'base64')).accountId);

  it('listed until its main\'s revoke is archived, in either order; a stranger\'s revoke delists nothing', () => {
    const main = new TestChain(), stranger = new TestChain();
    const dev = device(main), early = device(main);
    const store = new EngineRowStore(LIST_ALL);
    const put = (b: Block) => store.set(b.hash, rowOf(b, 'testnet'));
    for (const b of [main.blocks[0]!, stranger.blocks[0]!, dev.genesis, dev.register]) put(b);
    expect(listed(store)).toEqual([dev.keys.pub]);
    put(revoke(stranger, dev));
    expect(listed(store)).toEqual([dev.keys.pub]);
    const cut = revoke(main, dev);
    put(cut);
    expect(listed(store)).toEqual([]);
    store.delete(cut.hash);
    expect(listed(store)).toEqual([dev.keys.pub]);
    // The revoke archived before the device's own genesis.
    put(revoke(main, early));
    for (const b of [early.register, early.genesis]) put(b);
    expect(listed(store)).toEqual([dev.keys.pub]);
    store.clear();
    expect(store.indexEntries).toBe(0);
  });

  it('the revoke index is counted, and emptied row by row (the remover test)', () => {
    const main = new TestChain(), [s1, s2] = [new TestChain(), new TestChain()];
    const dev = device(main);
    const store = new EngineRowStore(LIST_ALL);
    const put = (b: Block) => store.set(b.hash, rowOf(b, 'testnet'));
    for (const b of [main.blocks[0]!, s1.blocks[0]!, s2.blocks[0]!, dev.genesis, dev.register]) put(b);
    const grows = (b: Block) => { const n = store.indexEntries; put(b); return store.indexEntries - n; };
    // Two like rows; only the first opens the sub's revoke bucket.
    expect(grows(revoke(s1, dev))).toBe(grows(revoke(s2, dev)) + 1);
    put(revoke(main, dev));
    expect(store.revokesOf('testnet', dev.keys.pub)).toHaveLength(1);
    for (const key of [...store.keys()]) store.delete(key);
    expect(store.indexEntries).toBe(0);
  });
});
