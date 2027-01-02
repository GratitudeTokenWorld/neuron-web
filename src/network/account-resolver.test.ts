import { describe, it, expect, vi } from 'vitest';
import { generateKeyPair, sign } from '../engine/core/keys';
import {
  accountRecordPayload,
  verifyAccountRecordSig,
  relayHttpBase,
  tlsRelayAddr,
  peerRelayHttpBase,
  looksLikeAccountPub,
  resolveAccountFromRelays,
  resolveAccountDetailed,
  fetchPendingSends,
  fetchProviders, fetchPresence, postPresence, PRESENCE_QUERY_MAX, PRESENCE_NOT_YET_RETRY_MS,
  fetchCalibration, postCalibration, CALIBRATION_QUERY_MAX,
  fetchFileRecords, postHolderList,
  type AccountRecord,
  type PendingSendHint,
} from './account-resolver';
import { newestVerifiedFor, payloadFor, verifiedWithdrawals, foldFileRecords, type FileRecord } from '../engine/content/file-index';
import { presenceRepostMs } from '../engine/content/presence';

/** A well-formed, engine-signed account record for tests. */
function signedRecord(overrides: Partial<AccountRecord> = {}): AccountRecord {
  const keys = generateKeyPair();
  const rec: AccountRecord = {
    pub: keys.pub,
    username: 'alice',
    createdAt: 1_754_700_000_000,
    faceMapHash: 'f'.repeat(64),
    _version: 3,
    ...overrides,
  };
  rec._sig = sign(accountRecordPayload(rec), keys.priv);
  return rec;
}

/** fetch stub: base URL prefix → handler. Unlisted bases reject (unreachable). */
function fakeFetch(routes: Record<string, () => { status: number; body: unknown }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    for (const [prefix, handler] of Object.entries(routes)) {
      if (url.startsWith(`${prefix}/resolve?`) || url.startsWith(`${prefix}/pending-sends?`) || url.startsWith(`${prefix}/block?`)) {
        const { status, body } = handler();
        return new Response(JSON.stringify(body), { status });
      }
    }
    throw new Error(`unreachable: ${url}`);
  }) as typeof fetch;
}

describe('G1 — on-demand account resolution', () => {
  it('accepts only records whose self-signature verifies', () => {
    const rec = signedRecord();
    expect(verifyAccountRecordSig(rec)).toBe(true);
    // Any signed-field tamper breaks it: the served username is bound to the pub.
    expect(verifyAccountRecordSig({ ...rec, username: 'mallory' })).toBe(false);
    expect(verifyAccountRecordSig({ ...rec, faceMapHash: '0'.repeat(64) })).toBe(false);
    expect(verifyAccountRecordSig({ ...rec, _sig: undefined })).toBe(false);
  });

  it('derives relay HTTP bases from multiaddrs (dns → https, bare ip → PORT+2)', () => {
    expect(relayHttpBase('/dns4/neuronweb.org/tcp/443/wss/http-path/relay-ws/p2p/12D3KooW'))
      .toBe('https://neuronweb.org');
    expect(relayHttpBase('/ip4/185.104.183.48/tcp/9090/ws/p2p/12D3KooW'))
      .toBe('http://185.104.183.48:9092');
    expect(relayHttpBase(undefined)).toBe('');
    expect(relayHttpBase('/ip4/10.0.0.1/tcp/9091/p2p/12D3KooW')).toBe(''); // tcp, not ws
  });

  it('a TLS-fronted relay address maps back to its https base and its wss endpoint', async () => {
    const addr = `${tlsRelayAddr('185-104-183-48.nip.io')}/p2p/12D3KooWEzfPFtKNYrp9VegJmyPxJGUMzZqc3XyFsku6bxJzEh9Z`;
    expect(relayHttpBase(addr)).toBe('https://185-104-183-48.nip.io');
    expect(peerRelayHttpBase(addr)).toBe('https://185-104-183-48.nip.io');
    // What the browser's websocket transport actually opens — the proxy routes
    // /relay-ws to the libp2p port and everything else to the HTTP API.
    const { multiaddrToUri } = await import('@multiformats/multiaddr-to-uri');
    expect(multiaddrToUri(addr)).toBe('wss://185-104-183-48.nip.io/relay-ws');
  });

  it('derives PEER HTTP bases from tcp multiaddrs, which the client helper refuses', () => {
    // The two exist separately on purpose. `relayHttpBase` feeds the CLIENT's
    // archive fan-out, where every extra base is another request on every
    // lookup, so it ignores tcp addresses. Relays have the opposite need: their
    // peers ARE configured as tcp multiaddrs.
    expect(peerRelayHttpBase('/ip4/185.104.183.235/tcp/9091/p2p/12D3KooW'))
      .toBe('http://185.104.183.235:9092');
    expect(peerRelayHttpBase('/ip4/10.0.0.5/tcp/9091')).toBe('http://10.0.0.5:9092');
    // ws is two past, tcp is one past — both land on the same HTTP port.
    expect(peerRelayHttpBase('/ip4/185.104.183.48/tcp/9090/ws/p2p/12D3KooW'))
      .toBe('http://185.104.183.48:9092');
    expect(peerRelayHttpBase('/p2p/12D3KooW')).toBe('');
    expect(peerRelayHttpBase(undefined)).toBe('');
    // And the client helper still refuses tcp, or every client would silently
    // start querying bases it was never meant to know about.
    expect(relayHttpBase('/ip4/10.0.0.1/tcp/9091/p2p/12D3KooW')).toBe('');
  });

  it('tells engine account pubs (compressed P-256 hex) from usernames', () => {
    expect(looksLikeAccountPub('02' + 'a'.repeat(64))).toBe(true);
    expect(looksLikeAccountPub('03' + '1'.repeat(64))).toBe(true);
    expect(looksLikeAccountPub('alice')).toBe(false);
    expect(looksLikeAccountPub('04' + 'a'.repeat(64))).toBe(false); // uncompressed prefix
  });

  it('resolves from any healthy relay; 404s and dead relays are skipped', async () => {
    const rec = signedRecord();
    const fetchFn = fakeFetch({
      'http://relay1:9092': () => ({ status: 404, body: { error: 'not found' } }),
      'http://relay2:9092': () => ({ status: 200, body: rec }),
      // relay3 intentionally absent → fetch throws (unreachable)
    });
    const got = await resolveAccountFromRelays(
      ['http://relay1:9092', 'http://relay2:9092', 'http://relay3:9092'],
      { username: 'alice' },
      'testnet',
      fetchFn,
    );
    expect(got?.pub).toBe(rec.pub);
  });

  it('rejects forged and mismatched records — a relay cannot answer with a lie', async () => {
    const real = signedRecord();
    // Forged: valid-shaped record whose signature does not verify.
    const forged = { ...signedRecord({ username: 'alice' }), _sig: 'ab'.repeat(32) };
    // Mismatched: validly signed record for a DIFFERENT username than asked.
    const wrongName = signedRecord({ username: 'mallory' });

    expect(
      await resolveAccountFromRelays(['http://bad:9092'], { username: 'alice' }, 'testnet',
        fakeFetch({ 'http://bad:9092': () => ({ status: 200, body: forged }) })),
    ).toBeNull();
    expect(
      await resolveAccountFromRelays(['http://bad:9092'], { username: 'alice' }, 'testnet',
        fakeFetch({ 'http://bad:9092': () => ({ status: 200, body: wrongName }) })),
    ).toBeNull();
    // And a pub query must return exactly that pub.
    expect(
      await resolveAccountFromRelays(['http://bad:9092'], { pub: real.pub }, 'testnet',
        fakeFetch({ 'http://bad:9092': () => ({ status: 200, body: signedRecord() }) })),
    ).toBeNull();
  });

  it('pending-send discovery: unions relays, dedups by hash, reports the freshest head', async () => {
    const hintA: PendingSendHint = { sender: '02' + 'a'.repeat(64), blockHash: 'h1', shard: 7, type: 'send' };
    const hintB: PendingSendHint = { sender: '02' + 'b'.repeat(64), blockHash: 'h2', shard: 9, type: 'nft-send' };
    const dev = (i: number) => '02' + String(i).padStart(64, '0');
    const result = await fetchPendingSends(
      ['http://r1:9092', 'http://r2:9092', 'http://dead:9092'],
      '02' + 'c'.repeat(64),
      'testnet',
      fakeFetch({
        'http://r1:9092': () => ({ status: 200, body: { headIndex: 4, whole: 2, sends: [hintA, hintB], devices: [dev(1), 'junk', 7, ...Array.from({ length: 30 }, (_, i) => dev(i + 1))] } }),
        // r2: pre-headIndex relay shape (bare array) still accepted mid-rollout
        'http://r2:9092': () => ({ status: 200, body: [hintA, { garbage: true }] }), // overlap + junk row
        // http://dead:9092 unreachable
      }),
    );
    expect(result.sends.map((h) => h.blockHash).sort()).toEqual(['h1', 'h2']);
    // The freshest archive view of OUR chain wins — the claim safety gate.
    expect(result.headIndex).toBe(4);
    expect(result.whole).toBe(2);   // an older relay says nothing of it
    // As many devices as an account may have, of one relay; junk is dropped.
    expect(result.devices).toEqual(Array.from({ length: 13 }, (_, i) => dev(i + 1)));

    // All relays down / empty ⇒ empty result, never a throw.
    expect(await fetchPendingSends(['http://dead:9092'], 'x', 'testnet', fakeFetch({})))
      .toEqual({ headIndex: -1, sends: [] });
    expect(
      await fetchPendingSends(['http://r1:9092'], 'x', 'testnet',
        fakeFetch({ 'http://r1:9092': () => ({ status: 200, body: { headIndex: -1, sends: [] } }) })),
    ).toEqual({ headIndex: -1, sends: [] });
  });

  it('block lookup: verifies the served block and rejects forgeries', async () => {
    const { buildSenderChain } = await import('../engine/sim/counterparty.js');
    const { blockToBase64 } = await import('../engine/core/block-codec.js');
    const { fetchBlockByHash } = await import('./account-resolver.js');
    const recipient = '03' + 'cafe01'.repeat(10) + 'cafe';
    const chain = buildSenderChain(4, 2, recipient);
    const target = chain.blocks[2]!;
    const served = (block: string | object) => fakeFetch({ 'http://r1:9092': () => ({ status: 200, body: { block } }) });

    const ok = await fetchBlockByHash(['http://r1:9092'], target.hash, 'testnet', served(blockToBase64(target)));
    expect(ok?.hash).toBe(target.hash);
    expect(ok?.recipient).toBe(recipient);

    // Wrong block served for the asked hash → rejected.
    expect(await fetchBlockByHash(['http://r1:9092'], target.hash, 'testnet', served(blockToBase64(chain.blocks[1]!)))).toBeNull();
    // Tampered payload → content hash breaks → rejected.
    expect(await fetchBlockByHash(['http://r1:9092'], target.hash, 'testnet', served(blockToBase64({ ...target, amount: 999n })))).toBeNull();
    // Not base64 of a block, or not a string at all → rejected, never thrown.
    expect(await fetchBlockByHash(['http://r1:9092'], target.hash, 'testnet', served('AAAA'))).toBeNull();
    expect(await fetchBlockByHash(['http://r1:9092'], target.hash, 'testnet', served({ toString: 1 }))).toBeNull();
    // 404 / dead relay → null.
    expect(await fetchBlockByHash(['http://dead:9092'], target.hash, 'testnet', fakeFetch({}))).toBeNull();
  });

  it('S15 attack: one relay serving a later-dated record for a name cannot redirect it', async () => {
    // Attacker's goal: make "alice" resolve to a key they hold, so payments to
    // "alice" land with them. Cost of the forgery: one fresh keypair — a
    // self-signed account record needs no attestation, and createdAt is a
    // field the signer chooses. Relay A is honest (it attested alice, first
    // come); relay B is the attacker's, or an honest non-attester that took the
    // attacker's gossiped record.
    const owner = signedRecord({ username: 'alice', createdAt: 1_000 });
    const attacker = signedRecord({ username: 'alice', createdAt: 9_999_999_999_999 });
    const bases = ['http://honest:9092', 'http://evil:9092'];
    const fetchFn = fakeFetch({
      'http://honest:9092': () => ({ status: 200, body: owner }),
      'http://evil:9092': () => ({ status: 200, body: attacker }),
    });
    const got = await resolveAccountFromRelays(bases, { username: 'alice' }, 'testnet', fetchFn);
    expect(got?.pub).not.toBe(attacker.pub);   // the redirect
    // Disagreement on WHO owns the name is ambiguity, not a ranking problem.
    expect(got).toBeNull();
    const detailed = await resolveAccountDetailed(bases, { username: 'alice' }, 'testnet', fetchFn);
    expect(detailed.record).toBeNull();
    expect(new Set(detailed.conflict)).toEqual(new Set([owner.pub, attacker.pub]));
    // Order of answers must not matter either.
    const reversed = await resolveAccountFromRelays([...bases].reverse(), { username: 'alice' }, 'testnet', fetchFn);
    expect(reversed).toBeNull();
  });

  it('S15: relays that AGREE on the owner still resolve, whatever extra copies say', async () => {
    const owner = signedRecord({ username: 'alice', createdAt: 1_000 });
    const got = await resolveAccountDetailed(
      ['http://r1:9092', 'http://r2:9092', 'http://r3:9092'],
      { username: 'alice' },
      'testnet',
      fakeFetch({
        'http://r1:9092': () => ({ status: 200, body: owner }),
        'http://r2:9092': () => ({ status: 200, body: owner }),
        // a forged copy (bad signature) is not an answer, so it is not a dissent
        'http://r3:9092': () => ({ status: 200, body: { ...owner, pub: signedRecord().pub } }),
      }),
    );
    expect(got.record?.pub).toBe(owner.pub);
    expect(got.conflict).toEqual([]);
  });

  it('two ACCOUNTS claiming one username: ambiguous, never ranked by self-reported createdAt or _version', async () => {
    // The 2026-08-09 misroute: a relay still serving the pre-reset "bob"
    // (huge per-browser _version) vs the re-registered bob (small _version).
    // _version is meaningless across accounts — and so is createdAt, which the
    // signer chooses (S15: "newest createdAt wins" was the redirect). A stale
    // archive and an attack look identical from here; neither may route value.
    const oldBob = signedRecord({ username: 'bob', createdAt: 1_000, _version: 31_000 });
    const newBob = signedRecord({ username: 'bob', createdAt: 2_000, _version: 5 });
    const got = await resolveAccountDetailed(
      ['http://stale:9092', 'http://fresh:9092'],
      { username: 'bob' },
      'testnet',
      fakeFetch({
        'http://stale:9092': () => ({ status: 200, body: oldBob }),
        'http://fresh:9092': () => ({ status: 200, body: newBob }),
      }),
    );
    expect(got.record).toBeNull();
    expect(new Set(got.conflict)).toEqual(new Set([oldBob.pub, newBob.pub]));
  });

  it('prefers the freshest record when relays disagree (owner _version wins)', async () => {
    const keys = generateKeyPair();
    const make = (version: number, faceMapHash: string): AccountRecord => {
      const rec: AccountRecord = {
        pub: keys.pub, username: 'alice', createdAt: 1, faceMapHash, _version: version,
      };
      rec._sig = sign(accountRecordPayload(rec), keys.priv);
      return rec;
    };
    const stale = make(2, 'a'.repeat(64));
    const fresh = make(7, 'b'.repeat(64));
    const got = await resolveAccountFromRelays(
      ['http://r1:9092', 'http://r2:9092'],
      { username: 'alice' },
      'testnet',
      fakeFetch({
        'http://r1:9092': () => ({ status: 200, body: stale }),
        'http://r2:9092': () => ({ status: 200, body: fresh }),
      }),
    );
    expect(got?._version).toBe(7);
    expect(got?.faceMapHash).toBe('b'.repeat(64));
  });
});

// ── Per-base outcome reporting ───────────────────────────────────────────────

describe('BaseResultReporter — retiring a base that never answers', () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const bases = ['https://good.example', 'https://dead.example', ''];

  it('reports success and failure per base, not just overall', async () => {
    const seen: Array<[string, boolean]> = [];
    const fetchFn = (async (url: string | URL) => {
      const u = String(url);
      if (u.startsWith('https://dead.example')) throw new Error('ERR_NAME_NOT_RESOLVED');
      if (u.startsWith('/')) return new Response(null, { status: 502 });
      return ok({ blocks: [] });
    }) as unknown as typeof fetch;

    await fetchProviders(bases, 'testnet', 20, fetchFn, 1_000, (b, o) => seen.push([b, o]));

    expect(seen).toHaveLength(3);
    expect(new Map(seen).get('https://good.example')).toBe(true);
    // A DNS failure and a 502 are both "did not answer" — one throws, the other
    // resolves with !res.ok, and a reporter that only saw thrown errors would
    // keep retrying a relay that is up but broken.
    expect(new Map(seen).get('https://dead.example')).toBe(false);
    expect(new Map(seen).get('')).toBe(false);
  });

  it('pairs each outcome with the base that produced it', async () => {
    // allSettled preserves input order; if that ever stopped holding, every
    // outcome would be attributed to the wrong relay and the healthy ones would
    // be evicted instead.
    const seen: Array<[string, boolean]> = [];
    const many = Array.from({ length: 8 }, (_, i) => `https://r${i}.example`);
    const fetchFn = (async (url: string | URL) => {
      const i = Number(/r(\d+)\./.exec(String(url))?.[1]);
      if (i % 2 === 0) throw new Error('down');
      return ok({ blocks: [] });
    }) as unknown as typeof fetch;

    await fetchProviders(many, 'testnet', 20, fetchFn, 1_000, (b, o) => seen.push([b, o]));
    for (const [base, good] of seen) {
      const i = Number(/r(\d+)\./.exec(base)![1]);
      expect(good).toBe(i % 2 === 1);
    }
  });

  it('still returns the healthy relays\' data while reporting the dead one', async () => {
    const fetchFn = (async (url: string | URL) => {
      if (String(url).startsWith('https://dead.example')) throw new Error('down');
      return ok({ blocks: [] });
    }) as unknown as typeof fetch;
    const seen: Array<[string, boolean]> = [];
    const out = await fetchProviders(bases, 'testnet', 20, fetchFn, 1_000, (b, o) => seen.push([b, o]));
    expect(Array.isArray(out)).toBe(true);            // one dead base does not fail the query
    expect(seen.some(([, o]) => o)).toBe(true);
  });

  it('is optional — callers that do not care are unaffected', async () => {
    const fetchFn = (async () => ok({ blocks: [] })) as unknown as typeof fetch;
    await expect(fetchProviders(bases, 'testnet', 20, fetchFn, 1_000)).resolves.toEqual([]);
  });

  it('reports for file lookups too, and per archive', async () => {
    const seen: Array<[string, boolean]> = [];
    const fetchFn = (async (url: string | URL) => {
      if (String(url).startsWith('https://dead.example')) throw new Error('down');
      return ok({ records: [], total: 7 });
    }) as unknown as typeof fetch;
    const out = await fetchFileRecords(bases, 'testnet', {}, fetchFn, 1_000, (b, o) => seen.push([b, o]));
    expect(new Map(seen).get('https://dead.example')).toBe(false);
    expect(new Map(seen).get('https://good.example')).toBe(true);
    // One entry PER ARCHIVE that answered, never summed: two archives each
    // holding the same 7 files are 7 files, not 14. The caller takes the max
    // and labels it as what an archive can see.
    expect(out.archiveTotals).toEqual([7, 7]);
    expect(Math.max(...out.archiveTotals)).toBe(7);
  });
});

describe('fetchFileRecords — a timestamp orders only its own signer (SCREENING.md §15)', () => {
  const OWNER = 'owner-pub';
  const STRANGER = 'stranger-pub';
  const CID = 'bafy-held';
  const row = (uploaderPub: string, timestamp: number, removed: boolean, signature = 'ok'): FileRecord =>
    ({ cid: CID, uploaderPub, timestamp, removed, signature, sizeBytes: 1 });
  const fromRelays = (byBase: Record<string, FileRecord[]>): typeof fetch =>
    (async (input: RequestInfo | URL) => {
      const base = Object.keys(byBase).find((b) => String(input).startsWith(`${b}/files?`));
      if (base === undefined) throw new Error('down');
      return new Response(JSON.stringify({ records: byBase[base] }), { status: 200 });
    }) as unknown as typeof fetch;
  const verify = (_p: string, _pub: string, sig: string) => sig === 'ok';

  it("a stranger's later announcement for the same CID does not hide the owner's tombstone", async () => {
    const fetchFn = fromRelays({
      'http://a': [row(OWNER, 100, true)],
      'http://b': [row(STRANGER, 200, false)],
    });
    const { records } = await fetchFileRecords(['http://a', 'http://b'], 'testnet', { cid: CID }, fetchFn, 1_000);
    const withdrawn = await verifiedWithdrawals(records, verify);
    expect(withdrawn.get(CID)?.has(OWNER)).toBe(true);
  });

  it("one relay's forged, future-dated row for the owner cannot hide another relay's genuine withdrawal", async () => {
    const fetchFn = fromRelays({
      'http://a': [row(OWNER, 100, true)],
      'http://evil': [row(OWNER, 9e15, false, 'forged')],
    });
    const { records } = await fetchFileRecords(['http://a', 'http://evil'], 'testnet', { cid: CID }, fetchFn, 1_000);
    expect((await verifiedWithdrawals(records, verify)).get(CID)?.has(OWNER)).toBe(true);
  });

  it('a relay that sends the genuine withdrawal with one field changed does not hide it: the changed one fails its check, the real one is there', async () => {
    const gone = { ...row(OWNER, 100, true), upTo: 300 }, { upTo: _, ...bare } = gone;
    const signed = (payload: string, _pub: string, sig: string) => sig === 'ok' && payload === payloadFor(gone);
    for (const changed of [bare, { ...gone, upTo: 200 }, { ...gone, sizeBytes: -1 }, { ...gone, formAt: 5 }]) {
      const fetchFn = fromRelays({ 'http://evil': [row(OWNER, 50, false), changed], 'http://a': [gone] });
      const { records } = await fetchFileRecords(['http://evil', 'http://a'], 'testnet', { cid: CID }, fetchFn, 1_000);
      expect((await newestVerifiedFor(records, CID, OWNER, signed))?.removed, JSON.stringify(changed)).toBe(true);
    }
  });

  it('a relay whose answer is no list, or holds rows that are none, hides nobody else\'s: and no field nobody knows is handed on', async () => {
    const gone = { ...row(OWNER, 100, true), upTo: 300 }, deep = (n: number) => '['.repeat(n) + ']'.repeat(n);
    for (const [said, answered] of [
      ['{"records":5}', 1], ['{"records":{"length":1}}', 1], ['{}', 1], ['null', 1], ['7', 1],
      ['{"records":[null,7,[],{"cid":"c"}]}', 2],
      [`{"records":[{"cid":"c","x":${deep(20_000)}}]}`, 2],
      [`{"records":[{"cid":${deep(20_000)}}]}`, 2],
      [`{"records":[${JSON.stringify(gone).slice(0, -1)},"x":${deep(20_000)}}]}`, 2],
    ] as const) {
      const fetchFn = (async (url: RequestInfo | URL) => new Response(String(url).startsWith('http://evil') ? said : JSON.stringify({ records: [gone] }))) as unknown as typeof fetch;
      const out = await fetchFileRecords(['http://evil', 'http://a'], 'testnet', { cid: CID }, fetchFn, 1_000);
      expect([out.records, out.answered], said.slice(0, 60)).toEqual([[gone], answered]);
    }
  });

  it('takes no more rows from one relay than a page holds', async () => {
    const fetchFn = fromRelays({ 'http://evil': Array.from({ length: 5_000 }, (_, i) => row(OWNER, i + 1, false)) });
    expect((await fetchFileRecords(['http://evil'], 'testnet', {}, fetchFn, 1_000)).records.length).toBeLessThan(300);
  });

  it('the same row from several archives is kept once; display still picks one record per CID', async () => {
    const live = row(STRANGER, 200, false);
    const fetchFn = fromRelays({ 'http://a': [live], 'http://b': [live, row(OWNER, 100, false)] });
    const { records } = await fetchFileRecords(['http://a', 'http://b'], 'testnet', { cid: CID }, fetchFn, 1_000);
    expect(records).toHaveLength(2);
    const folded = await foldFileRecords(records, verify);
    expect(folded.size).toBe(1);
    expect(folded.get(CID)?.uploaderPub).toBe(STRANGER);
  });

  it('reports how many archives answered — 0 when every relay is down', async () => {
    const fetchFn = fromRelays({ 'http://a': [] });
    expect((await fetchFileRecords(['http://a', 'http://down'], 'testnet', {}, fetchFn, 1_000)).answered).toBe(1);
    expect((await fetchFileRecords(['http://down'], 'testnet', {}, fetchFn, 1_000)).answered).toBe(0);
  });
});

describe('holder lists — asked with a file\'s records, posted by the owner (D32 (a))', () => {
  it('asks only when told to, takes at most five from each relay, and a dead one hides nobody\'s', async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      if (url.startsWith('http://down')) throw new Error('down');
      const n = url.startsWith('http://evil') ? 1_000 : 1;
      return new Response(JSON.stringify({ records: [], lists: Array.from({ length: n }, (_, i) => `${url[7]}${i}`) }));
    }) as unknown as typeof fetch;
    const bases = ['http://down', 'http://evil', 'http://good'];
    const { lists } = await fetchFileRecords(bases, 'testnet', { cid: 'c', holders: true }, fetchFn, 1_000);
    expect(lists).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'g0']);
    expect(urls.every(u => u.includes('holders=1'))).toBe(true);
    urls.length = 0;
    expect((await fetchFileRecords(bases, 'testnet', { cid: 'c' }, fetchFn, 1_000)).lists).toEqual([]);
    await fetchFileRecords(bases, 'testnet', { holders: true }, fetchFn, 1_000);
    expect(urls.some(u => u.includes('holders'))).toBe(false);
  });

  it('postHolderList counts the relays that took it, and never throws', async () => {
    const seen: Array<[string, RequestInit | undefined]> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push([url, init]);
      if (url.startsWith('http://down')) throw new Error('down');
      return new Response(JSON.stringify({ ok: true, stored: !url.startsWith('http://stale') }), { status: url.startsWith('http://not-yet') ? 404 : 200 });
    }) as unknown as typeof fetch;
    // `stale` keeps a newer list of this owner: this one is not out there.
    expect(await postHolderList(['http://ok', 'http://down', 'http://not-yet', 'http://stale'], 'testnet', { cid: 'c' }, fetchFn, 1_000)).toBe(1);
    expect(seen[0]![0]).toBe('http://ok/holders');
    expect((seen[0]![1]!.headers as Record<string, string>)['x-network']).toBe('testnet');
  });
});

describe('fetchPresence / postPresence — presence is asked, not gossiped (D8)', () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it('asks every relay in pages of PRESENCE_QUERY_MAX, and keeps at most one beacon per account named', async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      const named = new URL(url, 'http://x').searchParams.getAll('pub');
      // A hostile relay answers far more than it was asked.
      return ok({ beacons: Array.from({ length: named.length * 10 }, (_, i) => ({ i })) });
    }) as unknown as typeof fetch;
    const pubs = Array.from({ length: PRESENCE_QUERY_MAX + 1 }, (_, i) => `p${i}`);
    const out = await fetchPresence(['https://r1', 'https://r2'], 'testnet', pubs, fetchFn, 1_000);
    expect(urls).toHaveLength(4);                                   // 2 relays × 2 pages
    expect(urls.every(u => new URL(u).searchParams.getAll('pub').length <= PRESENCE_QUERY_MAX)).toBe(true);
    expect(out).toHaveLength(2 * pubs.length);                      // ≤ one per account per relay
  });

  it('hands on what a relay counted, with the accounts it was asked for', async () => {
    const heard: unknown[] = [];
    await fetchPresence(['https://r1'], 'testnet', ['a', 'b'], (async () => ok({ beacons: [], got: [['a', 5]] })) as unknown as typeof fetch, 1_000, undefined, undefined, (g, of) => heard.push([g, of]));
    expect(heard).toEqual([[[['a', 5]], ['a', 'b']]]);
  });

  it('never throws: an unreachable relay is absent and reported', async () => {
    const seen: Array<[string, boolean]> = [];
    const fetchFn = (async (url: string) => {
      if (url.startsWith('https://down')) throw new Error('offline');
      return ok({ beacons: [{ b: 1 }] });
    }) as unknown as typeof fetch;
    const out = await fetchPresence(['https://down', 'https://up'], 'testnet', ['a'], fetchFn, 1_000, (b, o) => seen.push([b, o]));
    expect(out).toEqual([{ b: 1 }]);
    expect(seen.sort()).toEqual([['https://down', false], ['https://up', true]]);
  });

  it('posts the signed envelope to every relay with the network header, and counts who took it', async () => {
    const posts: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      posts.push({ url, init });
      return url.startsWith('https://bad') ? new Response('{}', { status: 403 }) : ok({ ok: true, stored: true });
    }) as unknown as typeof fetch;
    const n = await postPresence(['https://r1', 'https://bad'], 'testnet', { beacon: { pub: 'a', ts: 1 }, signature: 's' }, fetchFn, 1_000);
    expect(n).toBe(1);
    expect(posts.map(p => p.url)).toEqual(['https://r1/presence', 'https://bad/presence']);
    expect((posts[0].init.headers as Record<string, string>)['x-network']).toBe('testnet');
    expect(JSON.parse(String(posts[0].init.body))).toEqual({ beacon: { pub: 'a', ts: 1 }, signature: 's' });
  });
  it('a relay that has not archived the open yet (404) is retried on the delays, alone, until it takes the beacon', async () => {
    vi.useFakeTimers();
    try {
      let openArrived = false;
      const urls: string[] = [];
      const fetchFn = (async (url: string) => {
        urls.push(url);
        if (url.startsWith('https://late') && !openArrived) return new Response('{"code":"no-attested-open"}', { status: 404 });
        if (url.startsWith('https://bad')) return new Response('{}', { status: 403 });
        return ok({ ok: true, stored: true });
      }) as unknown as typeof fetch;
      const env = { beacon: { pub: 'a', ts: 1 }, signature: 's' };
      expect(await postPresence(['https://r1', 'https://late', 'https://bad'], 'testnet', env, fetchFn, 1_000, [100, 200, 400])).toBe(1);
      expect(urls).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(100);
      expect(urls.slice(3)).toEqual(['https://late/presence']);         // only the not-yet relay; a 403 is final
      openArrived = true;
      await vi.advanceTimersByTimeAsync(200);
      expect(urls.slice(3)).toEqual(['https://late/presence', 'https://late/presence']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(urls).toHaveLength(5);                                    // taken: no third retry
    } finally { vi.useRealTimers(); }
  });

  it('gives up after the last delay — the next period\'s beacon takes over', async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const fetchFn = (async () => { n++; return new Response('{}', { status: 404 }); }) as unknown as typeof fetch;
      expect(await postPresence(['https://late'], 'testnet', {}, fetchFn, 1_000, [10, 10])).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(n).toBe(3);
    } finally { vi.useRealTimers(); }
  });

  it('by default retries only inside one re-post period', () => {
    expect(PRESENCE_NOT_YET_RETRY_MS.every(d => d > 0)).toBe(true);
    expect(Math.max(...PRESENCE_NOT_YET_RETRY_MS)).toBeLessThan(presenceRepostMs());
  });
});

describe('fetchCalibration / postCalibration — signed probe results are asked, not gossiped (D11)', () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it('asks every relay in pages, caps what a relay may answer, and keeps every relay\'s open per prober', async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      const named = new URL(url, 'http://x').searchParams.getAll('provider');
      // A hostile relay answers far more than 8 per provider named.
      return ok({ results: Array.from({ length: named.length * 100 }, (_, i) => ({ i })), opens: { pA: `${new URL(url).host}-open` } });
    }) as unknown as typeof fetch;
    const providers = Array.from({ length: CALIBRATION_QUERY_MAX + 1 }, (_, i) => `p${i}`);
    const out = await fetchCalibration(['https://r1', 'https://r2'], 'testnet', providers, fetchFn, 1_000);
    expect(urls).toHaveLength(4);                                   // 2 relays × 2 pages
    expect(urls.every(u => new URL(u).searchParams.getAll('provider').length <= CALIBRATION_QUERY_MAX)).toBe(true);
    expect(out.results).toHaveLength(2 * providers.length * 8);     // ≤ 8 per provider per relay
    // One relay's open does not hide another's: the caller tries each.
    expect(new Set(out.opens.get('pA'))).toEqual(new Set(['r1-open', 'r2-open']));
  });

  it('never throws: an unreachable relay is absent and reported', async () => {
    const seen: Array<[string, boolean]> = [];
    const fetchFn = (async (url: string) => {
      if (url.startsWith('https://down')) throw new Error('offline');
      return ok({ results: [{ r: 1 }], opens: {} });
    }) as unknown as typeof fetch;
    const out = await fetchCalibration(['https://down', 'https://up'], 'testnet', ['a'], fetchFn, 1_000, (b, o) => seen.push([b, o]));
    expect(out.results).toEqual([{ r: 1 }]);
    expect(seen.sort()).toEqual([['https://down', false], ['https://up', true]]);
  });

  it('posts the result and open to every relay with the network header, and counts who took it', async () => {
    const posts: string[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      posts.push(url);
      expect((init.headers as Record<string, string>)['x-network']).toBe('testnet');
      return url.startsWith('https://bad') ? new Response('{}', { status: 403 }) : ok({ ok: true });
    }) as unknown as typeof fetch;
    expect(await postCalibration(['https://r1', 'https://bad'], 'testnet', { result: {}, signature: 's', open: 'o' }, fetchFn, 1_000)).toBe(1);
    expect(posts).toEqual(['https://r1/calibration', 'https://bad/calibration']);
  });
});
