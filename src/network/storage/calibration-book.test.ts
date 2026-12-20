import { describe, it, expect } from 'vitest';
import {
  CalibrationBook, PROBER_CEILING, THROUGHPUT_LEGS_PER_WINDOW, type CalibrationTransport, type ProberIdentity,
} from './calibration-book';
import { generateKeyPair, sign, type KeyPair } from '../../engine/core/keys';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { createOpenBlock } from '../../engine/core/block';
import { blockToBase64 } from '../../engine/core/block-codec';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt, testIdentityPolicy } from '../../engine/core/test-identity';
import { probeResultPayload, calibrationWindowMs, type ProbeResult, type SignedProbeResult } from '../../engine/content/probe-result';
import { MIN_DISTINCT_PROBERS, MIN_SAMPLES_PER_LEVEL, THROUGHPUT_SAMPLE_BYTES } from '../../engine/content/calibration';
import { MAX_PROBERS_PER_PROVIDER } from '../../engine/content/probe-result';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { StorageProviderState } from '../../engine/content/provider-ledger';

const policy = testIdentityPolicy();
const provider = generateKeyPair();
const WINDOW = calibrationWindowMs();

/** An attested account's open block, as a request carries it. */
function openOf(kp: KeyPair, attesters?: KeyPair[]): string {
  const commitment = deriveCommitment(kp.pub.slice(0, 16), kp.pub);
  const t = Date.now();
  return blockToBase64(createOpenBlock(
    { accountId: kp.pub, identityCommitment: commitment, attestations: attestAt(kp.pub, commitment, t, attesters ? { attesters } : {}), timestamp: t },
    kp.priv, new AccountAccumulator()));
}

function result(prober: KeyPair, over: Partial<ProbeResult> = {}, signer = prober): SignedProbeResult {
  const r: ProbeResult = {
    network: 'testnet', prober: prober.pub, provider: provider.pub, size: 'small',
    knee: 8, ceiling: 16, judged: 4, samples: 30, ts: Date.now(), ...over,
  };
  return { result: r, signature: sign(probeResultPayload(r), signer.priv) };
}

/** The book's slot salt in the S39 (b) tests, and the rank recomputed here independently of probe-result.ts. */
const SALT = new Uint8Array(32).fill(9);
const rankOf = (prober: string) => bytesToHex(sha256(new Uint8Array([...SALT, ...utf8ToBytes(`${provider.pub}\n${prober}`)])));
const byRank = (kps: KeyPair[]) => [...kps].sort((a, b) => (rankOf(a.pub) < rankOf(b.pub) ? -1 : 1));

/** What the provider holds, by CID → size, for ranged reads; and every ranged read asked of it. */
interface Disk { blocks: Map<string, number>; bytesPerMs: number; ranged: Array<{ cid: string; bytes: number }>; fail?: boolean }

function book(opts: {
  me?: ProberIdentity; transport?: CalibrationTransport; declared?: number;
  fetchMs?: (level: number) => number;
  disk?: Disk;
} = {}) {
  const p = { pub: provider.pub, smokeAddr: 'addr', declaredConcurrency: opts.declared ?? 64 } as unknown as StorageProviderState;
  let inFlight = 0;
  return new CalibrationBook({
    providerOf: pub => pub === provider.pub ? p : undefined,
    store: {
      fetchBlockFromProvider: async () => {
        inFlight++;
        const ms = opts.fetchMs?.(inFlight) ?? 40;   // well above timer jitter, so no rung reads as degraded
        await new Promise(r => setTimeout(r, ms));
        inFlight--;
        return new Uint8Array(1);
      },
      fetchRangeTimed: async (_addr: string, cid: string, bytes: number) => {
        const d = opts.disk;
        d?.ranged.push({ cid, bytes });
        const size = d?.blocks.get(cid);
        if (!d || size === undefined || d.fail) throw new Error('404');
        const got = Math.min(bytes, size);
        return { bytes: got, total: size, bodyMs: got / d.bytesPerMs };
      },
    },
    proberId: () => opts.me?.pub ?? 'self',
    network: () => 'testnet',
    identityPolicy: () => policy,
    prober: () => opts.me,
    transport: () => opts.transport,
    slotSalt: SALT,
  });
}

const only = new Set([provider.pub]);
const opensOf = (...kps: KeyPair[]) => new Map(kps.map(k => [k.pub, [openOf(k)]]));

describe('CalibrationBook — results counted only when signed by an ATTESTED account (D11)', () => {
  const probers = Array.from({ length: 4 }, () => generateKeyPair());

  it(`${MIN_DISTINCT_PROBERS} attested probers' results make the provider's capacity measured`, () => {
    const b = book();
    const rs = [result(probers[0]!, { knee: 4 }), result(probers[1]!, { knee: 8 }), result(probers[2]!, { knee: 16, ceiling: 32 })];
    expect(b.ingest({ results: rs, opens: opensOf(...probers) }, only)).toBe(3);
    expect(b.sharedOf(provider.pub)).toMatchObject({ confident: true, distinctProbers: 3, maxConcurrentReads: 4 });
    expect(b.capacity(provider.pub)).toBe(4);
  });

  it('a forged signature counts nothing', () => {
    const b = book();
    const mallory = generateKeyPair();
    const rs = probers.slice(0, 3).map(p => result(p, {}, mallory));
    expect(b.ingest({ results: rs, opens: opensOf(...probers) }, only)).toBe(0);
    expect(b.capacity(provider.pub)).toBe(1);
  });

  it('an unattested key — no open, another account\'s open, untrusted attesters — counts nothing', () => {
    const b = book();
    const [a, c, d] = [generateKeyPair(), generateKeyPair(), generateKeyPair()];
    const opens = new Map<string, unknown[]>([
      [c.pub, [openOf(a)]],                                          // someone else's open
      [d.pub, [openOf(d, [generateKeyPair(), generateKeyPair()])]],  // attested by nobody we trust
    ]);
    expect(b.ingest({ results: [result(a), result(c), result(d)], opens }, only)).toBe(0);
    expect(b.sharedOf(provider.pub).distinctProbers).toBe(0);
  });

  it('a relay serving a bogus open does not hide the real one another relay serves', () => {
    const b = book();
    const a = probers[0]!;
    expect(b.ingest({ results: [result(a)], opens: new Map([[a.pub, ['garbage', openOf(a)]]]) }, only)).toBe(1);
  });

  it('one account posting many results counts once', () => {
    const b = book();
    const spam = Array.from({ length: 20 }, (_, i) => result(probers[0]!, { knee: 128, ceiling: 128, ts: Date.now() - i }));
    b.ingest({ results: [...spam, result(probers[1]!, { knee: 128, ceiling: 128 })], opens: opensOf(...probers) }, only);
    expect(b.sharedOf(provider.pub).distinctProbers).toBe(2);
    expect(b.capacity(provider.pub)).toBe(1);
  });

  it('S39 (b): fresher results from other attested accounts — another relay\'s union — cannot push the held probers out', () => {
    // Relay A serves the 8 that rank lowest under this book's salt, an hour
    // old; relay B serves 8 others, fresh. Under freshness eviction B's took
    // every slot, whichever relay answered first.
    const ranked = byRank(Array.from({ length: 16 }, () => generateKeyPair()));
    const honest = ranked.slice(0, 8);
    const attackers = ranked.slice(8);
    const fromA = honest.map(p => result(p, { ts: Date.now() - 3_600_000 }));
    const fromB = attackers.map(p => result(p, { knee: 1, ceiling: 1 }));
    for (const order of [[...fromA, ...fromB], [...fromB, ...fromA]]) {
      const b = book();
      b.ingest({ results: order, opens: opensOf(...ranked) }, only);
      expect(b.sharedOf(provider.pub).distinctProbers).toBe(8);
      const held = new Set([...(b as unknown as { shared: Map<string, Map<string, unknown>> }).shared.get(provider.pub)!.keys()]);
      expect(held).toEqual(new Set(honest.map(h => h.pub)));
    }
  });

  it('the provider\'s own result about itself counts nothing', () => {
    const b = book();
    expect(b.ingest({ results: [result(provider)], opens: opensOf(provider) }, only)).toBe(0);
  });

  it('results about providers this node did not ask about are dropped unread', () => {
    const b = book();
    const other = generateKeyPair();
    expect(b.ingest({ results: [result(probers[0]!, { provider: other.pub })], opens: opensOf(...probers) }, only)).toBe(0);
  });

  it('a replay older than the window counts nothing', () => {
    const b = book();
    const old = probers.slice(0, 3).map(p => result(p, { ts: Date.now() - WINDOW - 1 }));
    expect(b.ingest({ results: old, opens: opensOf(...probers) }, only)).toBe(0);
  });

  it('relays withholding everything: the smallest rung, never the declared 64', async () => {
    const transport: CalibrationTransport = { post: async () => undefined, fetch: async () => ({ results: [], opens: new Map() }) };
    const b = book({ transport, declared: 64 });
    expect(await b.askShared(only)).toBe(0);
    expect(b.capacity(provider.pub)).toBe(1);
    const down: CalibrationTransport = { post: async () => undefined, fetch: async () => { throw new Error('down'); } };
    const b2 = book({ transport: down, declared: 64 });
    expect(await b2.askShared(only)).toBe(0);
    expect(b2.capacity(provider.pub)).toBe(1);
  });

  it('the sweep drops results past the window and the probers no result names', () => {
    const b = book();
    b.ingest({ results: probers.slice(0, 3).map(p => result(p)), opens: opensOf(...probers) }, only);
    expect(b.capacity(provider.pub)).toBe(8);
    b.sweep({ has: () => true }, Date.now() + WINDOW + 1);
    expect(b.sharedOf(provider.pub).distinctProbers).toBe(0);
    // An attested prober forgotten must prove itself again: no open, no count.
    expect(b.ingest({ results: [result(probers[0]!)], opens: new Map() }, only)).toBe(0);
  });
});

describe('CalibrationBook — this node as a prober', () => {
  // Spot checks add level-1 samples between walks; a baseline slower than the
  // test's timer resolution keeps the judged rungs from reading as degraded.
  const warm = (b: CalibrationBook) => { for (let i = 0; i < 3; i++) b.recordProbe(provider.pub, 1, true, 50); };

  it('one walk alone judges its rungs: every rung gets MIN_SAMPLES_PER_LEVEL fetches, in batches of its concurrency', async () => {
    const meKey = generateKeyPair();
    const me: ProberIdentity = { pub: meKey.pub, open: openOf(meKey), sign: p => sign(p, meKey.priv) };
    const posted: SignedProbeResult[] = [];
    let peak = 0;
    const b = book({ me, fetchMs: n => { peak = Math.max(peak, n); return 40; },
      transport: { post: async body => { posted.push(body as SignedProbeResult); }, fetch: async () => ({ results: [], opens: new Map() }) } });
    await b.calibrate(provider.pub, 'cid', 4);   // no warm-up: the walk alone
    expect(posted).toHaveLength(1);
    expect(posted[0]!.result).toMatchObject({ judged: 3, samples: 3 + 4 + 4 });   // the warm-up dial is not a sample
    expect(peak).toBe(4);                        // never more in flight than the rung
  });

  it('signs what it measured, counts it like anyone else\'s, and posts it with its open', async () => {
    const meKey = generateKeyPair();
    const me: ProberIdentity = { pub: meKey.pub, open: openOf(meKey), sign: p => sign(p, meKey.priv) };
    const posted: unknown[] = [];
    const b = book({ me, transport: { post: async body => { posted.push(body); }, fetch: async () => ({ results: [], opens: new Map() }) } });
    await b.calibrate(provider.pub, 'cid', 4);
    expect(posted).toHaveLength(1);
    const body = posted[0] as SignedProbeResult & { open: string };
    expect(body.open).toBe(me.open);
    expect(body.result).toMatchObject({ prober: me.pub, provider: provider.pub, ceiling: 4, size: 'small' });
    expect(b.sharedOf(provider.pub).distinctProbers).toBe(1);
    // Alone it is one prober: still the smallest rung.
    expect(b.capacity(provider.pub)).toBe(1);
    // Two other attested accounts agree: now three, ours among them.
    const [x, y] = [generateKeyPair(), generateKeyPair()];
    b.ingest({ results: [result(x, { knee: 4, ceiling: 4 }), result(y, { knee: 4, ceiling: 4 })], opens: opensOf(x, y) }, only);
    expect(b.sharedOf(provider.pub)).toMatchObject({ distinctProbers: 3, confident: true });
  });

  it('a walk is due by when the LADDER last ran, not when a spot check last sampled', async () => {
    const b = book();
    warm(b);   // spot-check samples, as every sweep adds
    const tracked = new Map([['cid', { confirmedProviders: new Set([provider.pub]), additionalCids: [] }]]);
    let walks = 0;
    const orig = b.calibrate.bind(b);
    b.calibrate = async (...a: Parameters<typeof orig>) => { walks++; return orig(...a); };
    await b.runDue(tracked as never);
    expect(walks).toBe(1);
    await b.runDue(tracked as never);   // walked within the window: not again
    expect(walks).toBe(1);
  });

  it('a local account whose open is not attested posts nothing', async () => {
    const meKey = generateKeyPair();
    const me: ProberIdentity = { pub: meKey.pub, open: openOf(meKey, [generateKeyPair(), generateKeyPair()]), sign: p => sign(p, meKey.priv) };
    const posted: unknown[] = [];
    const b = book({ me, transport: { post: async body => { posted.push(body); }, fetch: async () => ({ results: [], opens: new Map() }) } });
    await b.calibrate(provider.pub, 'cid', 4);
    expect(posted).toHaveLength(0);
  });

  it('without an attested local account it measures but publishes nothing', async () => {
    const posted: unknown[] = [];
    const b = book({ transport: { post: async body => { posted.push(body); }, fetch: async () => ({ results: [], opens: new Map() }) } });
    await b.calibrate(provider.pub, 'cid', 2);
    expect(posted).toHaveLength(0);
    expect(b.sharedOf(provider.pub).distinctProbers).toBe(0);
  });

  it(`a knee at the prober's own ceiling (${PROBER_CEILING} by default) is signed as a lower bound`, async () => {
    const meKey = generateKeyPair();
    const me: ProberIdentity = { pub: meKey.pub, open: openOf(meKey), sign: p => sign(p, meKey.priv) };
    const posted: Array<SignedProbeResult> = [];
    const b = book({ me, transport: { post: async body => { posted.push(body as SignedProbeResult); }, fetch: async () => ({ results: [], opens: new Map() }) } });
    await b.calibrate(provider.pub, 'cid', 4);
    expect(posted[0]!.result).toMatchObject({ knee: 4, ceiling: 4 });   // served every rung we tried
  });
});

describe('CalibrationBook — the throughput leg (D11 large-file half): one of OUR OWN blocks at the holder', () => {
  const MiB = 1024 * 1024;
  const meKey = generateKeyPair();
  const me: ProberIdentity = { pub: meKey.pub, open: openOf(meKey), sign: p => sign(p, meKey.priv) };
  const posting = (posted: SignedProbeResult[]): CalibrationTransport =>
    ({ post: async body => { posted.push(body as SignedProbeResult); }, fetch: async () => ({ results: [], opens: new Map() }) });
  /** 10 MiB/s, denominated independently: 10 × 1,048,576 B per 1,000 ms. */
  const TEN_MIBS = 10 * MiB / 1000;
  const disk = (blocks: Record<string, number>, over: Partial<Disk> = {}): Disk =>
    ({ blocks: new Map(Object.entries(blocks)), bytesPerMs: TEN_MIBS, ranged: [], ...over });
  /** One own file: its manifest root and a content block, confirmed at the provider. */
  const tracked = (files: Record<string, string[]>) => new Map(Object.entries(files).map(([root, extra]) =>
    [root, { ownerPub: me.pub, confirmedProviders: new Set([provider.pub]), additionalCids: extra }]));

  it('times a range of an own block the holder was confirmed for and signs the rate on the same result', async () => {
    const posted: SignedProbeResult[] = [];
    const d = disk({ rootA: 900, bigA: 8 * MiB, stranger: 8 * MiB });
    const b = book({ me, transport: posting(posted), disk: d });
    await b.runDue(tracked({ rootA: ['bigA'] }) as never);
    expect(d.ranged.map(r => r.cid)).toEqual(['bigA', 'bigA', 'bigA']);
    expect(d.ranged.every(r => r.bytes === THROUGHPUT_SAMPLE_BYTES)).toBe(true);
    expect(posted[0]!.result.throughput).toEqual({ bytesPerSec: 10 * MiB, bytes: THROUGHPUT_SAMPLE_BYTES, samples: MIN_SAMPLES_PER_LEVEL });
  });

  it("never fetches a block that is not ours — a stranger's content at the same holder is not a candidate", async () => {
    const d = disk({ rootA: 900, small: 1000, stranger: 8 * MiB });
    const posted: SignedProbeResult[] = [];
    const b = book({ me, transport: posting(posted), disk: d });
    await b.runDue(tracked({ rootA: ['small'] }) as never);
    expect(d.ranged.map(r => r.cid)).not.toContain('stranger');
    expect(posted[0]!.result.throughput).toBeUndefined();   // no own block big enough: no rate, never a stranger's
  });

  it('a block found too small is remembered, not fetched again on the next walk', async () => {
    const d = disk({ rootA: 900, small: 1000 });
    const b = book({ me, disk: d });
    await b.calibrate(provider.pub, 'rootA', 2, ['small', 'rootA']);
    const first = d.ranged.length;
    expect(first).toBe(2);   // each tried once, each too small
    await b.calibrate(provider.pub, 'rootA', 2, ['small', 'rootA']);
    expect(d.ranged.length).toBe(first);
  });

  it(`takes at most ${THROUGHPUT_LEGS_PER_WINDOW} legs a window, whatever it owns`, async () => {
    const d = disk({ big: 8 * MiB });
    const b = book({ disk: d });
    for (let i = 0; i < THROUGHPUT_LEGS_PER_WINDOW + 3; i++) await b.calibrate(provider.pub, 'big', 1, ['big']);
    expect(d.ranged.length).toBe(THROUGHPUT_LEGS_PER_WINDOW * MIN_SAMPLES_PER_LEVEL);
  });

  it(`skips the leg once ${MAX_PROBERS_PER_PROVIDER} probers already carry a rate — what a provider answers is bounded`, async () => {
    const d = disk({ big: 8 * MiB });
    const b = book({ disk: d });
    const others = Array.from({ length: MAX_PROBERS_PER_PROVIDER }, () => generateKeyPair());
    b.ingest({ results: others.map(p => result(p, { throughput: { bytesPerSec: 5e6, bytes: MiB, samples: 3 } })), opens: opensOf(...others) }, only);
    await b.calibrate(provider.pub, 'big', 1, ['big']);
    expect(d.ranged).toHaveLength(0);
  });

  it('a failing sample signs no rate (a partial leg is not a measurement)', async () => {
    const posted: SignedProbeResult[] = [];
    const b = book({ me, transport: posting(posted), disk: disk({ big: 8 * MiB }, { fail: true }) });
    await b.calibrate(provider.pub, 'big', 2, ['big']);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.result.throughput).toBeUndefined();
  });

  it('spot-check samples neither take a throughput leg nor make a walk due', async () => {
    const d = disk({ rootA: 900, bigA: 8 * MiB });
    const b = book({ disk: d });
    await b.runDue(tracked({ rootA: ['bigA'] }) as never);
    const after = d.ranged.length;
    for (let i = 0; i < 50; i++) b.recordProbe(provider.pub, 1, true, 40);   // the spot-check path
    await b.runDue(tracked({ rootA: ['bigA'] }) as never);
    expect(d.ranged.length).toBe(after);
  });

  it('its own rate alone credits nothing: one account is not three', async () => {
    const b = book({ me, disk: disk({ big: 8 * MiB }) });
    await b.calibrate(provider.pub, 'big', 2, ['big']);
    expect(b.sharedOf(provider.pub)).toMatchObject({ throughputProbers: 1, throughputBytesPerSec: undefined });
    const read = { serviceMs: 8_000, bytesPerRead: 8_000_000 };
    expect(b.capacityFor(provider.pub, read)).toBe(b.capacity(provider.pub));
  });

  it('three attested rates lower the capacity for a large file to what the bandwidth sustains — never raise it', () => {
    const b = book();
    const ps = Array.from({ length: 3 }, () => generateKeyPair());
    // Knee 8 from all three; rates 4, 2 and 1 MB/s — the 3rd-highest, 1 MB/s, is credited.
    const rates = [4e6, 2e6, 1e6];
    b.ingest({ results: ps.map((p, i) => result(p, { throughput: { bytesPerSec: rates[i]!, bytes: MiB, samples: 3 } })), opens: opensOf(...ps) }, only);
    expect(b.capacity(provider.pub)).toBe(8);
    // An 8 MB read taking 8 s: 1 MB/s sustains one such read at a time.
    expect(b.capacityFor(provider.pub, { serviceMs: 8_000, bytesPerRead: 8_000_000 })).toBe(1);
    // A small read: the knee binds, the rate cannot lift it.
    expect(b.capacityFor(provider.pub, { serviceMs: 100, bytesPerRead: 1_000 })).toBe(8);
  });
});

describe('CalibrationBook — no throughput leg against a provider that did not serve the ladder', () => {
  it('a walk degraded at the first rung takes no leg (it would only wait out timeouts)', async () => {
    const d: Disk = { blocks: new Map([['big', 8 * 1024 * 1024]]), bytesPerMs: 10_000, ranged: [] };
    const b = book({ disk: d, fetchMs: () => { throw new Error('unreachable'); } });
    await b.calibrate(provider.pub, 'big', 2, ['big']);
    expect(d.ranged).toHaveLength(0);
  });
});
