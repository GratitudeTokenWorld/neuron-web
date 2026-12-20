import { describe, it, expect } from 'vitest';
import { generateKeyPair, sign, verify, type KeyPair } from '../core/keys.js';
import {
  aggregateProbeResults, calibrationWindowMs, checkSignedProbeResult, parseSignedProbeResult, probeResultPayload,
  PROBE_RESULT_MAX_SKEW_MS, MAX_PROBERS_PER_PROVIDER, probeSlotFor, probeSlotRank, type ProbeResult, type SignedProbeResult,
} from './probe-result.js';
import { effectiveCapacity, MIN_DISTINCT_PROBERS } from './calibration.js';

const NOW = 1_800_000_000_000;
const WINDOW = calibrationWindowMs();
const provider = generateKeyPair();

function signed(prober: KeyPair, over: Partial<ProbeResult> = {}, signer = prober): SignedProbeResult {
  const result: ProbeResult = {
    network: 'testnet', prober: prober.pub, provider: provider.pub, size: 'small',
    knee: 8, ceiling: 16, judged: 4, samples: 30, ts: NOW, ...over,
  };
  return { result, signature: sign(probeResultPayload(result), signer.priv) };
}

const check = (raw: unknown, now = NOW) =>
  checkSignedProbeResult(raw, { network: 'testnet', now, windowMs: WINDOW, verify });

const agg = (rs: ProbeResult[], attested: (p: string) => boolean = () => true, now = NOW) =>
  aggregateProbeResults(rs, { network: 'testnet', provider: provider.pub, now, windowMs: WINDOW, attested });

/** What selection credits for that aggregate (calibration-book.ts → capacity). */
const credited = (a: ReturnType<typeof agg>, now = NOW) =>
  effectiveCapacity({ measured: a, measuredAt: a.measuredAt, declared: 64, now, ttlMs: WINDOW, requireMeasured: true });

describe('a signed probe result (D11) — the prober signs exactly what a reader uses', () => {
  it('a result signed by its prober checks; the window is six storage ticks', () => {
    const env = signed(generateKeyPair());
    expect(check(env)).toEqual({ ok: env });
    expect(WINDOW).toBe(24 * 60 * 60 * 1000);   // production timing (Node runs it)
  });

  it('a forged signature — another key, or any field changed after signing — is refused', () => {
    const alice = generateKeyPair();
    const mallory = generateKeyPair();
    expect(check(signed(alice, {}, mallory))).toEqual({ refused: 'bad-signature' });
    const env = signed(alice);
    for (const over of [{ knee: 16 }, { ceiling: 32 }, { judged: 5 }, { samples: 31 }, { ts: NOW - 1 }, { provider: mallory.pub }]) {
      expect(check({ ...env, result: { ...env.result, ...over } })).toEqual({ refused: 'bad-signature' });
    }
    // The prober field is the key checked: relabelling it to another account fails too.
    expect(check({ ...env, result: { ...env.result, prober: mallory.pub } })).toEqual({ refused: 'bad-signature' });
  });

  it('refuses malformed input before verifying anything, and carries no unsigned field', () => {
    const env = signed(generateKeyPair());
    const r = env.result;
    for (const bad of [
      null, {}, { result: r }, { result: r, signature: 'zz' }, { result: r, signature: env.signature.toUpperCase() },
      { ...env, result: { ...r, size: 'large' } },                     // the large half is `throughput`, not a size
      { ...env, result: { ...r, knee: 7 } },                           // not a rung
      { ...env, result: { ...r, knee: 32, ceiling: 16 } },             // past its own ceiling
      { ...env, result: { ...r, ceiling: 256 } },                      // past the ladder
      { ...env, result: { ...r, judged: 0 } },
      { ...env, result: { ...r, judged: 9 } },
      { ...env, result: { ...r, samples: 1 } },                        // fewer samples than rungs judged
      { ...env, result: { ...r, ts: 1.5 } },
      { ...env, result: { ...r, prober: 'p'.repeat(66) } },
      { ...env, result: { ...r, network: 'Test Net' } },
    ]) {
      expect(check(bad)).toEqual({ refused: 'malformed' });
    }
    const parsed = parseSignedProbeResult({ ...env, result: { ...r, extra: 'x'.repeat(1000) }, more: 1 });
    expect(JSON.stringify(parsed)).not.toContain('extra');
    expect(JSON.stringify(parsed)).not.toContain('more');
  });

  it('refuses self-probing, another network, a future date past the skew, and a replay older than the window', () => {
    expect(check(signed(provider))).toEqual({ refused: 'self-probe' });
    expect(check(signed(generateKeyPair(), { network: 'mainnet' }))).toEqual({ refused: 'wrong-network' });
    expect(check(signed(generateKeyPair(), { ts: NOW + PROBE_RESULT_MAX_SKEW_MS + 1 }))).toEqual({ refused: 'future' });
    const old = signed(generateKeyPair(), { ts: NOW - WINDOW - 1 });
    expect(check(old)).toEqual({ refused: 'expired' });
    // The same result was fine while it was fresh: the window, not the signature, retires it.
    expect(check(old, NOW - WINDOW)).toEqual({ ok: old });
  });
});

describe('counting results — distinct ATTESTED accounts, once each (D11 option a)', () => {
  const probers = Array.from({ length: 6 }, () => generateKeyPair());
  const r = (p: KeyPair, over: Partial<ProbeResult> = {}) => signed(p, over).result;

  it(`${MIN_DISTINCT_PROBERS} attested probers make a confident capacity; fewer credit the smallest rung`, () => {
    const three = agg([r(probers[0]!, { knee: 4 }), r(probers[1]!, { knee: 8 }), r(probers[2]!, { knee: 16, ceiling: 32 })]);
    expect(three).toMatchObject({ confident: true, distinctProbers: 3, maxConcurrentReads: 4 });
    expect(credited(three)).toEqual({ capacity: 4, source: 'measured' });
    const two = agg([r(probers[0]!), r(probers[1]!)]);
    expect(two).toMatchObject({ confident: false, distinctProbers: 2 });
    expect(credited(two)).toEqual({ capacity: 1, source: 'floor' });
  });

  it('one account posting many results counts once — its newest, by its own clock', () => {
    const spam = Array.from({ length: 50 }, (_, i) => r(probers[0]!, { knee: 64, ceiling: 128, ts: NOW - i }));
    const a = agg([...spam, r(probers[1]!, { knee: 64, ceiling: 128 })]);
    expect(a.distinctProbers).toBe(2);
    expect(credited(a).source).toBe('floor');
    // Its newest result replaces its older ones; they never add up.
    const b = agg([r(probers[0]!, { knee: 2, ts: NOW - 10 }), r(probers[0]!, { knee: 8, ts: NOW }),
      r(probers[1]!, { knee: 8 }), r(probers[2]!, { knee: 8 })]);
    expect(b).toMatchObject({ distinctProbers: 3, maxConcurrentReads: 8 });
  });

  it('an unattested key counts zero, however many there are', () => {
    const attested = new Set([probers[0]!.pub, probers[1]!.pub]);
    const sybils = Array.from({ length: 20 }, () => r(generateKeyPair(), { knee: 128, ceiling: 128 }));
    const a = agg([r(probers[0]!), r(probers[1]!), ...sybils], p => attested.has(p));
    expect(a.distinctProbers).toBe(2);
    expect(credited(a)).toEqual({ capacity: 1, source: 'floor' });
  });

  it('the provider never counts as its own prober', () => {
    const a = agg([r(provider, { knee: 128, ceiling: 128 }), r(probers[0]!), r(probers[1]!)]);
    expect(a.distinctProbers).toBe(2);
    expect(a.confident).toBe(false);
  });

  it('a result older than the window does not count; nor does one dated past the skew', () => {
    const a = agg([r(probers[0]!, { ts: NOW - WINDOW - 1 }), r(probers[1]!), r(probers[2]!),
      r(probers[3]!, { ts: NOW + PROBE_RESULT_MAX_SKEW_MS + 1 })]);
    expect(a.distinctProbers).toBe(2);
    expect(credited(a).source).toBe('floor');
  });

  it('a colluding ring: fewer than 3 attested accounts cannot raise the value above the highest honest measurement', () => {
    const honest = [r(probers[0]!, { knee: 4 }), r(probers[1]!, { knee: 4 }), r(probers[2]!, { knee: 8 })];
    const ringOf2 = [r(probers[3]!, { knee: 128, ceiling: 128 }), r(probers[4]!, { knee: 128, ceiling: 128 })];
    expect(agg([...honest, ...ringOf2]).maxConcurrentReads).toBe(8);
    // Two colluders alone never reach the decided minimum.
    expect(credited(agg(ringOf2)).source).toBe('floor');
  });

  it('THE BOUND: a ring of 3 attested accounts — 3 humans — sets the capacity it likes', () => {
    const ring = [3, 4, 5].map(i => r(probers[i]!, { knee: 128, ceiling: 128 }));
    const honest = [r(probers[0]!, { knee: 4 }), r(probers[1]!, { knee: 4 })];
    const a = agg([...honest, ...ring]);
    expect(a).toMatchObject({ confident: true, maxConcurrentReads: 128, lowerBoundOnly: true });
    // What it buys is planning, not money: capacity shapes the replica target
    // (planBySaturation, capped at MAX_REPLICA_TARGET), never earnings (DECISIONS #33).
    expect(credited(a).capacity).toBe(128);
  });

  it('a knee at the prober\'s own ceiling is a lower bound (proberBound), still a measured one', () => {
    const a = agg([r(probers[0]!, { knee: 16, ceiling: 16 }), r(probers[1]!, { knee: 16, ceiling: 16 }), r(probers[2]!, { knee: 32, ceiling: 64 })]);
    expect(a).toMatchObject({ maxConcurrentReads: 16, proberBound: true, lowerBoundOnly: true, confident: true });
  });

  it('three probers that saw the provider fail at the first rung leave it at the smallest rung', () => {
    const a = agg([0, 1, 2].map(i => r(probers[i]!, { knee: 0, judged: 1 })));
    expect(a).toMatchObject({ distinctProbers: 3, confident: false });
    expect(credited(a)).toEqual({ capacity: 1, source: 'floor' });
  });

  it('withheld results (a relay serving nothing) degrade to the smallest rung, never to the declaration', () => {
    expect(credited(agg([]))).toEqual({ capacity: 1, source: 'floor' });
  });

  it('a result for another provider or network is not this provider\'s', () => {
    const other = generateKeyPair();
    const a = agg([r(probers[0]!, { provider: other.pub }), r(probers[1]!, { network: 'mainnet' }), r(probers[2]!)]);
    expect(a.distinctProbers).toBe(1);
  });
});

describe('probe slots: chosen by a keyed rank, never by freshness (S39 (b))', () => {
  const rank = (p: string) => p;   // identity rank: the names order the probers
  const eight = Array.from({ length: MAX_PROBERS_PER_PROVIDER }, (_, i) => `p${i}`);

  it('takes a prober while there is room, then displaces only the worst-ranked, and only for a better rank', () => {
    expect(probeSlotFor(eight.slice(1), 'p9', rank)).toEqual({ room: true });
    expect(probeSlotFor(eight, 'p0a', rank)).toEqual({ evict: 'p7' });
    expect(probeSlotFor(eight, 'p9', rank)).toBe('crowded');
  });

  it('ranks by the holder\'s salt: same inputs agree, another salt reorders', () => {
    const a = new Uint8Array(32).fill(1);
    const b = new Uint8Array(32).fill(2);
    const pr = generateKeyPair().pub;
    expect(probeSlotRank(a, provider.pub, pr)).toBe(probeSlotRank(a.slice(), provider.pub, pr));
    expect(probeSlotRank(a, provider.pub, pr)).not.toBe(probeSlotRank(b, provider.pub, pr));
    expect(probeSlotRank(a, provider.pub, pr)).not.toBe(probeSlotRank(a, generateKeyPair().pub, pr));
  });
});

describe('the throughput half (D11 large-file half) — on the same signed result, counted by the same rules', () => {
  const MiB = 1024 * 1024;
  const tp = (bytesPerSec: number, bytes = MiB, samples = 3) => ({ throughput: { bytesPerSec, bytes, samples } });

  it('is signed: changing the rate, the bytes or the sample count after signing fails the signature', () => {
    const env = signed(generateKeyPair(), tp(5_000_000));
    expect(check(env)).toEqual({ ok: env });
    for (const t of [{ bytesPerSec: 50_000_000 }, { bytes: 2 * MiB }, { samples: 4 }]) {
      const forged = { ...env, result: { ...env.result, throughput: { ...env.result.throughput!, ...t } } };
      expect(check(forged)).toEqual({ refused: 'bad-signature' });
    }
    // Stripping it is a change too: the v2 signature does not verify as v1.
    const { throughput: _dropped, ...v1 } = env.result;
    expect(check({ ...env, result: v1 })).toEqual({ refused: 'bad-signature' });
    // A result without it still signs exactly the v1 bytes.
    expect(probeResultPayload(signed(generateKeyPair()).result).startsWith('probe-result-v1|')).toBe(true);
  });

  it('refuses a rate timed on fewer bytes than the measured floor, too few samples, or a non-integer rate', () => {
    const r = signed(generateKeyPair()).result;
    for (const t of [
      { bytesPerSec: 1e6, bytes: 64 * 1024, samples: 3 },      // under MIN_THROUGHPUT_BYTES: setup, not bandwidth
      { bytesPerSec: 1e6, bytes: MiB, samples: 2 },
      { bytesPerSec: 1.5, bytes: MiB, samples: 3 },
      { bytesPerSec: 0, bytes: MiB, samples: 3 },
      { bytesPerSec: 1e12, bytes: MiB, samples: 3 },
      { bytesPerSec: 1e6, bytes: 64 * MiB, samples: 3 },       // larger than any block
      'fast',
    ]) {
      const result = { ...r, throughput: t } as unknown as ProbeResult;
      expect(parseSignedProbeResult({ result, signature: sign(probeResultPayload(result), generateKeyPair().priv) })).toBeNull();
    }
  });

  it(`credits the ${MIN_DISTINCT_PROBERS}rd-highest rate among distinct attested probers — unmeasured below that`, () => {
    const [a, b, c, d] = Array.from({ length: 4 }, () => generateKeyPair());
    const two = agg([signed(a!, tp(9e6)).result, signed(b!, tp(7e6)).result, signed(c!).result]);
    expect(two).toMatchObject({ throughputProbers: 2, throughputBytesPerSec: undefined });
    const four = agg([signed(a!, tp(9e6)).result, signed(b!, tp(7e6)).result, signed(c!, tp(3e6)).result, signed(d!, tp(1e6)).result]);
    expect(four).toMatchObject({ throughputProbers: 4, throughputBytesPerSec: 3e6 });
  });

  it('one account posting many rates counts once (its newest), and an unattested one not at all', () => {
    const [a, b, c] = Array.from({ length: 3 }, () => generateKeyPair());
    const sybil = Array.from({ length: 5 }, (_, i) => signed(a!, { ...tp(1e9), ts: NOW - i }).result);
    const one = agg([...sybil, signed(b!, tp(2e6)).result]);
    expect(one).toMatchObject({ throughputProbers: 2, throughputBytesPerSec: undefined });
    const unattested = agg([signed(a!, tp(1e9)).result, signed(b!, tp(1e9)).result, signed(c!, tp(1e9)).result],
      p => p !== c!.pub);
    expect(unattested.throughputBytesPerSec).toBeUndefined();
  });

  it("a prober's newest result without a rate retires its older rate — no stale rate stands in", () => {
    const [a, b, c] = Array.from({ length: 3 }, () => generateKeyPair());
    const rs = [signed(a!, { ...tp(9e6), ts: NOW - 10 }).result, signed(a!, { ts: NOW }).result,
      signed(b!, tp(8e6)).result, signed(c!, tp(7e6)).result];
    expect(agg(rs)).toMatchObject({ throughputProbers: 2, throughputBytesPerSec: undefined });
  });

  it('never changes the knee that is credited', () => {
    const ps = Array.from({ length: 3 }, () => generateKeyPair());
    const without = agg(ps.map(p => signed(p, { knee: 4 }).result));
    const withRate = agg(ps.map(p => signed(p, { knee: 4, ...tp(1e3) }).result));
    expect(credited(withRate)).toEqual(credited(without));
  });
});
