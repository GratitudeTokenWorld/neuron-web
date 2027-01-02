import './test-data-dir.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import { sign } from '../src/engine/core/keys.js';
import { archiveEngineBlock, clearEngineBlocks, engineBlockStore } from './engine-blocks.js';
import { accountStore, archiveAccountRecord, clearAccounts } from './accounts.js';
import { handleBlock, handleFiles, handleHeadProof, handlePendingSends, handleProviders, handleResolve, handleToken, MAX_GENESIS_QUERY } from './routes-archive.js';
import { GENESIS_QUERY_MAX } from '../src/network/account-resolver.js';
import { createSubOpenBlock } from '../src/engine/core/sub-accounts.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { nftTokenId } from '../src/engine/core/nft.js';
import { TestChain, b64Of } from './test-chains.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { blockFromBase64 } from '../src/engine/core/block-codec.js';
import { presencePayload, PRESENCE_MAX_SKEW_MS, type PresenceBeacon } from '../src/engine/content/presence.js';
import {
  acceptPresence, clearPresence, lookupPresence, sweepPresence, DISCOVERY_LISTED_MS, PRESENCE_TTL_MS,
} from './presence.js';
import { IP_LOG_SWEEP_MS, PROOF_IP_MAX, ipProofLog, sweepIpLogs } from './rate-limit.js';
import { archiveFileRecord, clearFiles } from './files.js';
import { acceptHolderList, clearHolderLists } from './holder-lists.js';
import { holderListPayload, parseHolderList, MAX_LISTS_PER_ANSWER } from '../src/engine/content/holder-list.js';
import { payloadFor, type FileRecord } from '../src/engine/content/file-index.js';
import { generateKeyPair, type KeyPair } from '../src/engine/core/keys.js';
import { backfill } from './backfill-limiter.js';

/** Run a GET handler against a bare req/res pair; the parsed JSON body and status. */
function get(handler: (req: IncomingMessage, res: ServerResponse) => void, url: string) {
  let status = 0;
  let body = '';
  const res = {
    writeHead(s: number) { status = s; return res; },
    end(b: string) { body = b; },
  } as unknown as ServerResponse;
  handler({ url } as IncomingMessage, res);
  return { status, body: JSON.parse(body) as Record<string, unknown> };
}

describe('proofs are limited by address', () => {
  it('counts both questions together, answers others, and forgets after a minute', () => {
    vi.useFakeTimers();
    try {
      const from = (handler: typeof handleToken, url: string, remoteAddress: string) => {
        let status = 0;
        const res = { writeHead(s: number) { status = s; return res; }, end() {} } as unknown as ServerResponse;
        handler({ url, headers: {}, socket: { remoteAddress } } as unknown as IncomingMessage, res);
        return status;
      };
      const token = '/token?network=testnet&id=x', proof = '/head-proof?network=testnet&pub=x&send=x';
      for (let i = 0; i < PROOF_IP_MAX; i++) expect(from(i % 2 ? handleToken : handleHeadProof, i % 2 ? token : proof, '203.0.113.7')).toBe(404);
      expect([from(handleToken, token, '203.0.113.7'), from(handleHeadProof, proof, '203.0.113.7')]).toEqual([429, 429]);
      expect(from(handleHeadProof, proof, '203.0.113.8')).toBe(404);
      vi.advanceTimersByTime(61_000);
      sweepIpLogs();
      expect(ipProofLog.size).toBe(0);
      expect(from(handleToken, token, '203.0.113.7')).toBe(404);
    } finally { vi.useRealTimers(); ipProofLog.clear(); }
  });
});

const ITERATORS = ['values', 'keys', 'entries', 'forEach', Symbol.iterator] as const;
/** Make every way of walking `store` throw, so a per-request scan cannot pass unnoticed. */
function forbidScans(store: Map<string, unknown>) {
  for (const m of ITERATORS) {
    Object.defineProperty(store, m, { configurable: true, value: () => { throw new Error('archive scanned per request'); } });
  }
}
function allowScans(store: Map<string, unknown>) {
  for (const m of ITERATORS) delete (store as unknown as Record<PropertyKey, unknown>)[m];
}

/** A signed record for an account whose attested open is archived (the directory admits no other — S40 (c)). */
function accountRecord(username: string) {
  const c = new TestChain();
  archiveEngineBlock(encodeBlock(c.blocks[0]!), 'testnet');
  const kp = c.kp;
  const createdAt = 1_700_000_000_000;
  const faceMapHash = 'ab'.repeat(32);
  const _sig = sign(`account:${kp.pub}:${username}:${createdAt}:${faceMapHash}`, kp.priv);
  return { pub: kp.pub, username, createdAt, faceMapHash, _sig };
}

beforeEach(() => { clearEngineBlocks(); clearAccounts(); clearPresence(); });
afterEach(() => { allowScans(engineBlockStore); allowScans(accountStore); });

describe('archive queries answer from indexes — a request never walks the archive', () => {
  it('/head-proof, /pending-sends, /token and /providers', () => {
    const me = new TestChain();
    const sender = new TestChain();
    const send = sender.append('send', { recipient: me.pub, amount: 1n, balance: sender.blocks[0].balance - 1n });
    const minter = new TestChain();
    const tokenId = nftTokenId(minter.pub, 1, 'cid');
    // A stranger's mint naming the same id, archived first: it mints nothing and must not answer for the token.
    const squatter = new TestChain();
    squatter.append('nft-mint', { tokenId, contentRef: 'cid' });
    const mint = minter.append('nft-mint', { tokenId, contentRef: 'cid' });
    const provider = new TestChain();
    const reg = provider.append('storage-register', { storage: { capacityGB: 5, deviceId: 'dev' } });
    // Unrelated archive bulk the queries must not touch.
    const others = Array.from({ length: 3 }, () => new TestChain());
    for (const c of [me, sender, squatter, minter, provider, ...others]) for (const b of c.blocks) archiveEngineBlock(encodeBlock(b), 'testnet');

    forbidScans(engineBlockStore);
    // Hearing a beacon re-places one provider; it walks nothing either.
    expect(acceptPresence(beaconOf(provider, Date.now()), 'testnet', Date.now(), () => true)).toBe('stored');

    const head = get(handleHeadProof, `/head-proof?network=testnet&pub=${sender.pub}&send=${send.hash}`);
    expect(head.status).toBe(200);
    expect(head.body.send).toBe(b64Of(send));
    expect((head.body.history as string[]).map(blockFromBase64)).toEqual([sender.blocks[0]]);

    const pending = get(handlePendingSends, `/pending-sends?network=testnet&pub=${me.pub}`);
    expect(pending.body).toEqual({ headIndex: 0, whole: 0, sends: [{ sender: sender.pub, blockHash: send.hash, shard: send.shard, type: 'send' }] });

    const token = get(handleToken, `/token?network=testnet&id=${tokenId}`);
    expect(token.status).toBe(200);
    expect(token.body.mint).toBe(b64Of(mint));

    const providers = get(handleProviders, '/providers?network=testnet&limit=10');
    expect(providers.body).toEqual({ blocks: [b64Of(reg)] });

    const block = get(handleBlock, `/block?network=testnet&hash=${mint.hash}`);
    expect(block.body).toEqual({ block: b64Of(mint) });
  });

  it('/resolve by an unattested username', () => {
    const rec = accountRecord('Erin');
    archiveAccountRecord(rec, 'testnet');
    for (let i = 0; i < 3; i++) archiveAccountRecord(accountRecord(`other${i}`), 'testnet');

    forbidScans(accountStore);

    const got = get(handleResolve, '/resolve?network=testnet&username=erin');
    expect(got.status).toBe(200);
    expect(got.body.pub).toBe(rec.pub);
  });
});

// ── Discovery lists the present (T9, 2026-12-20) ─────────────────────────────

const DEAD = 60;
const SALTS = Array.from({ length: 12 }, (_, i) => `salt-${i}`);

/** A provider's own signed beacon, as StorageManager posts it. */
function beaconOf(c: TestChain, ts: number) {
  const b: PresenceBeacon = { pub: c.pub, smokeAddr: `addr-${c.pub.slice(0, 8)}`, capacityGB: 5, ts };
  return { beacon: b, signature: sign(presencePayload(b), c.kp.priv) };
}
function registered(): { chain: TestChain; reg: ReturnType<TestChain['append']> } {
  const chain = new TestChain();
  const reg = chain.append('storage-register', { storage: { capacityGB: 5, deviceId: 'dev' } });
  for (const b of chain.blocks) archiveEngineBlock(encodeBlock(b), 'testnet');
  return { chain, reg };
}
const page = (salt: string) =>
  get(handleProviders, `/providers?network=testnet&salt=${salt}`).body.blocks as string[];

describe('/providers lists registered providers this relay has heard from lately', () => {
  it('a fresh provider is on its FIRST page however many dead registrations the archive holds (T9 steps 1–2)', () => {
    // Every browser that ever registered and then went away: registered, silent.
    for (let i = 0; i < DEAD; i++) registered();
    const now = Date.now();
    const fresh = registered();
    expect(acceptPresence(beaconOf(fresh.chain, now), 'testnet', now, () => true)).toBe('stored');
    for (const salt of SALTS) expect(page(salt), salt).toContain(b64Of(fresh.reg));
  });

  it('the window is three re-post periods, and the sweep that unlists runs well inside it', () => {
    expect(DISCOVERY_LISTED_MS).toBe(90 * 60 * 1000);            // 3 × 30 min at production timing
    expect(DISCOVERY_LISTED_MS).toBeLessThan(PRESENCE_TTL_MS);   // a quiet provider still routes after it is unlisted
    expect(IP_LOG_SWEEP_MS).toBeLessThan(DISCOVERY_LISTED_MS / 3);
  });

  it('silence past the window unlists — the sweep is the remover — and the next beacon lists again', () => {
    const now = Date.now();
    const p = registered();
    expect(page('a')).toEqual([]);                                 // registered, never heard: not offered
    acceptPresence(beaconOf(p.chain, now), 'testnet', now, () => true);
    expect(page('a')).toEqual([b64Of(p.reg)]);
    expect(engineBlockStore.listedProviders('testnet')).toBe(1);

    sweepPresence(now + DISCOVERY_LISTED_MS);                      // the window's last instant
    expect(page('a')).toEqual([b64Of(p.reg)]);
    sweepPresence(now + DISCOVERY_LISTED_MS + 1);
    expect(page('a')).toEqual([]);
    expect(engineBlockStore.listedProviders('testnet')).toBe(0);
    // Unlisted is not forgotten: the beacon still routes for its lease, and the block stays archived.
    expect(lookupPresence('testnet', [p.chain.pub], now + DISCOVERY_LISTED_MS + 1)).toHaveLength(1);
    expect(engineBlockStore.has(`testnet:${p.reg.hash}`)).toBe(true);

    const later = now + DISCOVERY_LISTED_MS + 2;
    acceptPresence(beaconOf(p.chain, later), 'testnet', later, () => true);
    expect(page('a')).toEqual([b64Of(p.reg)]);
  });

  it('a beacon may arrive before its registration is archived', () => {
    const chain = new TestChain();
    const reg = chain.append('storage-register', { storage: { capacityGB: 5, deviceId: 'dev' } });
    acceptPresence(beaconOf(chain, Date.now()), 'testnet', Date.now(), () => true);
    for (const b of chain.blocks) archiveEngineBlock(encodeBlock(b), 'testnet');
    expect(page('a')).toEqual([b64Of(reg)]);
  });

  it('neither a replay nor the signer\'s clock extends the listing', () => {
    const now = Date.now();
    const p = registered();
    // Signed long ago (within the lease, so it still routes): not listed.
    expect(acceptPresence(beaconOf(p.chain, now - DISCOVERY_LISTED_MS - 1), 'testnet', now, () => true)).toBe('stored');
    expect(page('a')).toEqual([]);

    // Dated ahead by the whole allowed skew: still unlisted one window after the relay heard it.
    const q = registered();
    const ahead = beaconOf(q.chain, now + PRESENCE_MAX_SKEW_MS);
    expect(acceptPresence(ahead, 'testnet', now, () => true)).toBe('stored');
    sweepPresence(now + DISCOVERY_LISTED_MS + 1);
    expect(page('a')).toEqual([]);
    // Anyone can re-post a served beacon; an unchanged one is not news.
    expect(acceptPresence(ahead, 'testnet', now + DISCOVERY_LISTED_MS + 2, () => true)).toBe('stale');
    expect(page('a')).toEqual([]);
  });

  it('Sybil crowding: a register and a beacon cost a keypair each, so neither lists without an archived (attested) open', () => {
    const now = Date.now();
    // Keypair-only "providers": a self-signed register at index 1, a signed beacon, no open here.
    const sybils = Array.from({ length: DEAD }, () => {
      const c = new TestChain();
      const reg = c.append('storage-register', { storage: { capacityGB: 5, deviceId: 'dev' } });
      archiveEngineBlock(encodeBlock(reg), 'testnet');
      expect(acceptPresence(beaconOf(c, now), 'testnet', now, () => true)).toBe('stored');
      return { c, reg };
    });
    const honest = registered();
    acceptPresence(beaconOf(honest.chain, now), 'testnet', now, () => true);
    expect(engineBlockStore.listedProviders('testnet')).toBe(1);
    for (const salt of SALTS) expect(page(salt), salt).toEqual([b64Of(honest.reg)]);

    // An open that does arrive (backfill, late gossip) lists its account then.
    archiveEngineBlock(encodeBlock(sybils[0].c.blocks[0]), 'testnet');
    expect(engineBlockStore.listedProviders('testnet')).toBe(2);
    expect(page('a')).toContain(b64Of(sybils[0].reg));
  });

  it('a departed provider is not listed by its beacon; its tombstone is still served', () => {
    const now = Date.now();
    const p = registered();
    acceptPresence(beaconOf(p.chain, now), 'testnet', now, () => true);
    const dr = p.chain.append('storage-deregister', { storage: {}, timestamp: now });
    archiveEngineBlock(encodeBlock(dr), 'testnet');
    expect(page('a')).toEqual([b64Of(dr)]);
    expect(engineBlockStore.listedProviders('testnet')).toBe(0);
  });

  it('bounded: listed ≤ registered providers AND ≤ beacons held; a beacon alone lists nothing', () => {
    const now = Date.now();
    const heard = Array.from({ length: 5 }, () => registered());
    for (let i = 0; i < 10; i++) registered();                     // registered, silent
    const unregistered = Array.from({ length: 7 }, () => new TestChain());
    for (const c of [...heard.map(h => h.chain), ...unregistered]) {
      expect(acceptPresence(beaconOf(c, now), 'testnet', now, () => true)).toBe('stored');
    }
    expect(engineBlockStore.listedProviders('testnet')).toBe(5);
    expect(engineBlockStore.listedProviders('mainnet')).toBe(0);   // per network
    const served = get(handleProviders, '/providers?network=testnet&limit=50&salt=x').body.blocks as string[];
    expect(new Set(served)).toEqual(new Set(heard.map(h => b64Of(h.reg))));
  });

  it('wipe clears it: presence or archive, either way nothing stays listed', () => {
    const now = Date.now();
    const ps = Array.from({ length: 3 }, () => registered());
    for (const p of ps) acceptPresence(beaconOf(p.chain, now), 'testnet', now, () => true);
    expect(engineBlockStore.listedProviders('testnet')).toBe(3);
    clearPresence();
    expect(engineBlockStore.listedProviders('testnet')).toBe(0);
    expect(page('a')).toEqual([]);

    for (const p of ps) acceptPresence(beaconOf(p.chain, now + 1), 'testnet', now + 1, () => true);
    expect(engineBlockStore.listedProviders('testnet')).toBe(3);
    clearEngineBlocks();
    expect(engineBlockStore.listedProviders('testnet')).toBe(0);
    expect(engineBlockStore.indexEntries).toBe(0);
  });
});

describe('/files?holders=1 — the owners\' holder lists, on request (D32 (a))', () => {
  const CID = 'bafy-popular';
  const HOLDER = '02' + '1'.repeat(64);
  const announce = (kp: KeyPair, timestamp: number, removed?: true) => {
    const r: FileRecord = { cid: CID, sizeBytes: removed ? 0 : 1, timestamp, uploaderPub: kp.pub, signature: '', ...(removed && { removed }) };
    return archiveFileRecord({ ...r, signature: sign(payloadFor(r), kp.priv) }, 'testnet');
  };
  const list = (kp: KeyPair, timestamp: number) => {
    const l = { cid: CID, owner: kp.pub, timestamp, holders: [HOLDER], standIns: [], parts: '0'.repeat(64) };
    return acceptHolderList({ ...l, signature: sign(holderListPayload(l, 'testnet'), kp.priv) }, 'testnet', Date.now(), () => true);
  };
  const ask = (q: string) => get(handleFiles, `/files?network=testnet&${q}`).body as { records: FileRecord[]; lists?: unknown[] };
  beforeEach(() => { clearFiles(); clearHolderLists(); backfill.clear(); vi.restoreAllMocks(); });

  it('only with holders=1 and a cid: a browse lists no holders', async () => {
    const kp = generateKeyPair(), now = Date.now();
    await announce(kp, now - 2);
    expect(list(kp, now - 1)).toBe('stored');
    expect(ask(`cid=${CID}`)).not.toHaveProperty('lists');
    expect(ask('holders=1')).not.toHaveProperty('lists');
    expect(ask(`owner=${kp.pub}&holders=1`)).not.toHaveProperty('lists');
    const { lists } = ask(`cid=${CID}&holders=1`);
    expect(lists!.map(parseHolderList)).toEqual([expect.objectContaining({ owner: kp.pub, holders: [HOLDER] })]);
  });

  it('strangers announcing the same cid later hide neither the owner\'s list nor the record it stands on', async () => {
    const owner = generateKeyPair(), now = Date.now();
    await announce(owner, now - 1_000);
    list(owner, now - 999);
    for (let i = 0; i < 60; i++) await announce(generateKeyPair(), now + i);
    const { records, lists } = ask(`cid=${CID}&holders=1&limit=10`);
    expect(lists).toHaveLength(1);
    expect(records.some(r => r.uploaderPub === owner.pub)).toBe(true);
    expect(records.length).toBeLessThanOrEqual(10 + MAX_LISTS_PER_ANSWER);
  });

  it('at most five lists; above that every uploader gets its turn', async () => {
    const now = Date.now(), all = Array.from({ length: 9 }, () => generateKeyPair());
    for (const kp of all) { await announce(kp, now - 2); list(kp, now - 1); }
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const { lists } = ask(`cid=${CID}&holders=1`);
      expect(lists).toHaveLength(MAX_LISTS_PER_ANSWER);
      for (const l of lists!) seen.add(parseHolderList(l)!.owner);
    }
    expect(seen.size).toBe(9);
  });

  it('a withdrawal ends the answer at once, before any sweep', async () => {
    const kp = generateKeyPair(), now = Date.now();
    await announce(kp, now - 3);
    list(kp, now - 2);
    await announce(kp, now - 1, true);
    expect(ask(`cid=${CID}&holders=1`)).toMatchObject({ lists: [], records: [{ removed: true }] });
  });
});

// ── Which human is behind a provider (D33.2) ─────────────────────────────────

describe('/providers?pub=… shows the human behind each named account', () => {
  const ask = (...pubs: string[]) => get(handleProviders, `/providers?network=testnet&limit=1${pubs.map(p => `&pub=${p}`).join('')}`);
  function subOf(main: TestChain) {
    const keys = generateKeyPair();
    return { keys, genesis: createSubOpenBlock({ network: 'testnet', child: keys, parent: main.kp, label: 'home', timestamp: 2_000 }, new AccountAccumulator()) };
  }

  it('an account: its open; a device: its delegation and its main\'s open, each once; nothing about a stranger; no walk', () => {
    const main = new TestChain();
    const other = new TestChain();
    const a = subOf(main), b = subOf(main);
    for (const x of [main.blocks[0]!, other.blocks[0]!, a.genesis, b.genesis]) archiveEngineBlock(encodeBlock(x), 'testnet');
    forbidScans(engineBlockStore);
    expect(ask(other.pub).body).toEqual({ blocks: [], genesis: [b64Of(other.blocks[0]!)] });
    expect(ask(a.keys.pub, b.keys.pub, main.pub).body.genesis).toEqual([b64Of(a.genesis), b64Of(main.blocks[0]!), b64Of(b.genesis)]);
    expect(ask(generateKeyPair().pub).body.genesis).toEqual([]);
    expect(get(handleProviders, `/providers?network=mainnet&pub=${main.pub}`).body.genesis).toEqual([]);
  });

  it('a device its main revoked: its delegation and the revoke, after every genesis, and no more blocks than two per name', () => {
    const main = new TestChain();
    const cut = subOf(main), kept = subOf(main);
    for (const x of [main.blocks[0]!, cut.genesis, kept.genesis]) archiveEngineBlock(encodeBlock(x), 'testnet');
    const rv = main.append('sub-revoke', { recipient: cut.keys.pub, sourceHash: cut.genesis.hash, cutIndex: 0, amount: 0n });
    archiveEngineBlock(encodeBlock(rv), 'testnet');
    forbidScans(engineBlockStore);
    // Without its main's open, an older client shows nobody behind it; a newer one reads the revoke.
    expect(ask(cut.keys.pub).body.genesis).toEqual([b64Of(cut.genesis), b64Of(rv)]);
    expect(ask(cut.keys.pub, kept.keys.pub).body.genesis).toEqual([b64Of(cut.genesis), b64Of(kept.genesis), b64Of(main.blocks[0]!), b64Of(rv)]);
  });

  it('names at most MAX_GENESIS_QUERY accounts', () => {
    expect(MAX_GENESIS_QUERY).toBe(GENESIS_QUERY_MAX);
    expect(ask(...Array.from({ length: MAX_GENESIS_QUERY + 1 }, (_, i) => `p${i}`)).status).toBe(400);
  });
});
