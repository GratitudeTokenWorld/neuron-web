import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { generateKeyPair, sign, type KeyPair } from '../src/engine/core/keys.js';
import {
  MAX_PROBERS_PER_PROVIDER, PROBE_RESULT_MAX_SKEW_MS, probeResultPayload, type ProbeResult,
} from '../src/engine/content/probe-result.js';
import {
  acceptProbeResult, clearProbeResults, heldProberOpens, lookupProbeResults, probeResultStore, sweepProbeResults,
  MAX_CALIBRATION_QUERY, MAX_RESULTS_PER_PROBER, PROBE_RESULT_TTL_MS,
} from './calibration.js';
import { attestedOpenFor, setOpenAdmissionPolicy } from './engine-blocks.js';
import { identityPolicyFor } from '../src/engine/core/trusted-attesters.js';
import { AccountAccumulator } from '../src/engine/core/accumulator.js';
import { createOpenBlock } from '../src/engine/core/block.js';
import { blockToBase64 } from '../src/engine/core/block-codec.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { attestAt, testIdentityPolicy } from '../src/engine/core/test-identity.js';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

const NOW = 1_800_000_000_000;
const provider = generateKeyPair();
const OPEN = (kp: KeyPair) => `open-of-${kp.pub}`;
/** Attested = posted its own (stand-in) open. The real check is pinned below. */
const attested = (open: unknown, prober: string) => open === `open-of-${prober}`;

function post(prober: KeyPair, over: Partial<ProbeResult> = {}, opts: { open?: unknown; signer?: KeyPair } = {}) {
  const result: ProbeResult = {
    network: 'testnet', prober: prober.pub, provider: provider.pub, size: 'small',
    knee: 8, ceiling: 16, judged: 4, samples: 30, ts: NOW, ...over,
  };
  return { result, signature: sign(probeResultPayload(result), (opts.signer ?? prober).priv), open: 'open' in opts ? opts.open : OPEN(prober) };
}
const accept = (body: unknown, now = NOW) => acceptProbeResult(body, 'testnet', now, attested);

/** The relay's slot salt in these tests, and the rank recomputed here independently of probe-result.ts. */
const SALT = new Uint8Array(32).fill(7);
const rankOf = (prober: string) => bytesToHex(sha256(new Uint8Array([...SALT, ...utf8ToBytes(`${provider.pub}\n${prober}`)])));
const byRank = (kps: KeyPair[]) => [...kps].sort((a, b) => (rankOf(a.pub) < rankOf(b.pub) ? -1 : 1));
const heldProbers = () => new Set(lookupProbeResults('testnet', [provider.pub], NOW).results.map(r => r.result.prober));

beforeEach(() => { clearProbeResults(SALT); });

describe('relay calibration results — held as their prober signed them (D11)', () => {
  it('stores an attested prober\'s signed result and serves it, with the prober\'s open, per network', () => {
    const alice = generateKeyPair();
    expect(accept(post(alice))).toBe('stored');
    const { results, opens } = lookupProbeResults('testnet', [provider.pub], NOW);
    expect(results).toEqual([{ result: post(alice).result, signature: expect.any(String) }]);
    expect(opens).toEqual({ [alice.pub]: OPEN(alice) });
    expect(lookupProbeResults('mainnet', [provider.pub], NOW).results).toEqual([]);
  });

  it('refuses a forged or tampered result, an unattested key, a self-probe and another network', () => {
    const alice = generateKeyPair();
    const mallory = generateKeyPair();
    expect(accept(post(alice, {}, { signer: mallory }))).toBe('bad-signature');
    const env = post(alice);
    expect(accept({ ...env, result: { ...env.result, knee: 128, ceiling: 128 } })).toBe('bad-signature');
    expect(accept(post(mallory, {}, { open: undefined }))).toBe('unattested');
    expect(accept(post(mallory, {}, { open: OPEN(alice) }))).toBe('unattested');   // someone else's open
    expect(accept(post(provider))).toBe('self-probe');
    expect(accept(post(alice, { network: 'mainnet' }))).toBe('wrong-network');
    expect(probeResultStore.size).toBe(0);
    expect(heldProberOpens()).toBe(0);
  });

  it('never stores or serves a field the signature does not cover', () => {
    const env = post(generateKeyPair());
    accept({ ...env, result: { ...env.result, note: 'x'.repeat(1000) }, more: 1 });
    expect(JSON.stringify(lookupProbeResults('testnet', [provider.pub], NOW))).not.toMatch(/note|more/);
  });

  it('one prober holds ONE result per provider: its newest; an older or equal replay is stale', () => {
    const alice = generateKeyPair();
    expect(accept(post(alice, { ts: NOW - 10 }))).toBe('stored');
    expect(accept(post(alice, { ts: NOW, knee: 4 }))).toBe('stored');
    expect(accept(post(alice, { ts: NOW - 5, knee: 128, ceiling: 128 }))).toBe('stale');
    expect(accept(post(alice, { ts: NOW, knee: 4 }))).toBe('stale');
    const { results } = lookupProbeResults('testnet', [provider.pub], NOW);
    expect(results.map(r => r.result.knee)).toEqual([4]);
    expect(heldProberOpens()).toBe(1);
  });

  it('a prober whose open is held may post again without it', () => {
    const alice = generateKeyPair();
    expect(accept(post(alice, { ts: NOW - 1 }))).toBe('stored');
    expect(accept(post(alice, {}, { open: undefined }))).toBe('stored');
    expect(lookupProbeResults('testnet', [provider.pub], NOW).opens[alice.pub]).toBe(OPEN(alice));
  });

  it('bounds time: future past the skew and older than the window are refused; the sweep drops expired results and their opens', () => {
    const alice = generateKeyPair();
    expect(accept(post(alice, { ts: NOW + PROBE_RESULT_MAX_SKEW_MS + 1 }))).toBe('future');
    expect(accept(post(alice, { ts: NOW - PROBE_RESULT_TTL_MS - 1 }))).toBe('expired');
    expect(accept(post(alice))).toBe('stored');
    // Not served past the window even before the sweep runs.
    expect(lookupProbeResults('testnet', [provider.pub], NOW + PROBE_RESULT_TTL_MS + 1).results).toEqual([]);
    expect(sweepProbeResults(NOW + PROBE_RESULT_TTL_MS + 1)).toBe(1);
    expect(probeResultStore.size).toBe(0);
    expect(heldProberOpens()).toBe(0);
  });

  it(`holds at most ${MAX_PROBERS_PER_PROVIDER} probers per provider, the lowest-ranked; a higher-ranked newcomer is crowded out`, () => {
    const ranked = byRank(Array.from({ length: MAX_PROBERS_PER_PROVIDER + 2 }, () => generateKeyPair()));
    const kept = ranked.slice(0, MAX_PROBERS_PER_PROVIDER);
    // Post the two worst-ranked first, so the store is full of the rest only after they are in.
    for (const p of [...ranked].reverse()) expect(['stored', 'crowded']).toContain(accept(post(p)));
    expect(heldProbers()).toEqual(new Set(kept.map(k => k.pub)));
    const held = lookupProbeResults('testnet', [provider.pub], NOW);
    expect(Object.keys(held.opens)).toHaveLength(MAX_PROBERS_PER_PROVIDER);
    expect(heldProberOpens()).toBe(MAX_PROBERS_PER_PROVIDER);
    // A full provider refuses a worse-ranked prober however fresh its result.
    expect(accept(post(ranked.at(-1)!, { ts: NOW + 1000 }), NOW + 1000)).toBe('crowded');
  });

  it('S39 (b): attested accounts posting FRESHER results cannot push the honest probers out', () => {
    // 16 attested accounts: the 8 that rank lowest under this relay's salt are
    // honest and posted first, an hour old; the other 8 post fresh ones after.
    // Under freshness eviction the newcomers took every slot.
    const ranked = byRank(Array.from({ length: 2 * MAX_PROBERS_PER_PROVIDER }, () => generateKeyPair()));
    const honest = ranked.slice(0, MAX_PROBERS_PER_PROVIDER);
    const attackers = ranked.slice(MAX_PROBERS_PER_PROVIDER);
    for (const h of honest) expect(accept(post(h, { ts: NOW - 3_600_000 }))).toBe('stored');
    for (const a of attackers) expect(accept(post(a, { ts: NOW }))).toBe('crowded');
    expect(heldProbers()).toEqual(new Set(honest.map(h => h.pub)));
  });

  it('S39 (b): which probers are held does not depend on posting order or freshness', () => {
    const ranked = byRank(Array.from({ length: 2 * MAX_PROBERS_PER_PROVIDER }, () => generateKeyPair()));
    const want = new Set(ranked.slice(0, MAX_PROBERS_PER_PROVIDER).map(k => k.pub));
    // Worst-ranked first and freshest, best-ranked last and oldest.
    ranked.slice().reverse().forEach((p, i) => accept(post(p, { ts: NOW - i * 1000 })));
    expect(heldProbers()).toEqual(want);
    clearProbeResults(SALT);
    // Shuffled.
    const shuffled = ranked.slice().sort(() => Math.random() - 0.5);
    shuffled.forEach((p, i) => accept(post(p, { ts: NOW - (shuffled.length - i) * 1000 })));
    expect(heldProbers()).toEqual(want);
  });

  it('S39 (b): a held prober\'s newer result replaces its own, and an expired one frees its slot for the next-ranked', () => {
    const ranked = byRank(Array.from({ length: MAX_PROBERS_PER_PROVIDER + 1 }, () => generateKeyPair()));
    ranked.slice(0, MAX_PROBERS_PER_PROVIDER).forEach((p, i) =>
      expect(accept(post(p, { ts: i === 0 ? NOW - PROBE_RESULT_TTL_MS + 10 : NOW }))).toBe('stored'));
    expect(accept(post(ranked[1]!, { ts: NOW + 1, knee: 4 }), NOW + 1)).toBe('stored');
    expect(probeResultStore.size).toBe(MAX_PROBERS_PER_PROVIDER);
    const later = NOW + 20;
    expect(sweepProbeResults(later)).toBe(1);   // ranked[0] aged out
    expect(accept(post(ranked.at(-1)!, { ts: later }), later)).toBe('stored');
    expect(heldProbers().has(ranked.at(-1)!.pub)).toBe(true);
  });

  it(`a GET names at most ${MAX_CALIBRATION_QUERY} providers`, () => {
    const alice = generateKeyPair();
    const providers = Array.from({ length: MAX_CALIBRATION_QUERY + 1 }, () => generateKeyPair());
    for (const p of providers) {
      const result: ProbeResult = { network: 'testnet', prober: alice.pub, provider: p.pub, size: 'small', knee: 8, ceiling: 16, judged: 4, samples: 30, ts: NOW };
      expect(accept({ result, signature: sign(probeResultPayload(result), alice.priv), open: OPEN(alice) })).toBe('stored');
    }
    expect(lookupProbeResults('testnet', providers.map(p => p.pub), NOW).results).toHaveLength(MAX_CALIBRATION_QUERY);
    expect(heldProberOpens()).toBe(1);   // one open for all of one prober's results
  });

  it(`one attested prober holds at most ${MAX_RESULTS_PER_PROBER} results: it cannot fill the store with made-up providers`, () => {
    const alice = generateKeyPair();
    const at = (i: number) => {
      const result: ProbeResult = { network: 'testnet', prober: alice.pub, provider: '02' + i.toString(16).padStart(64, '0'), size: 'small', knee: 8, ceiling: 16, judged: 4, samples: 30, ts: NOW };
      return { result, signature: sign(probeResultPayload(result), alice.priv), open: OPEN(alice) };
    };
    for (let i = 0; i < MAX_RESULTS_PER_PROBER; i++) expect(accept(at(i))).toBe('stored');
    expect(accept(at(MAX_RESULTS_PER_PROBER))).toBe('prober-full');
    // A newer result about a provider it already holds still replaces its own.
    const again = at(0);
    const r = { ...again.result, ts: NOW + 1 };
    expect(accept({ result: r, signature: sign(probeResultPayload(r), alice.priv) })).toBe('stored');
    expect(probeResultStore.size).toBe(MAX_RESULTS_PER_PROBER);
    // And the sweep frees its slots.
    expect(sweepProbeResults(NOW + PROBE_RESULT_TTL_MS + 2)).toBe(MAX_RESULTS_PER_PROBER);
    expect(heldProberOpens()).toBe(0);
    expect(accept(at(MAX_RESULTS_PER_PROBER))).toBe('stored');
  });
});

describe('relay calibration — the open is checked under the admission rule (D0)', () => {
  it('a real attested open passes; another key\'s, or one by untrusted attesters, does not', () => {
    const policy = testIdentityPolicy();
    setOpenAdmissionPolicy(() => policy);
    try {
      const alice = generateKeyPair();
      const commitment = deriveCommitment(alice.pub.slice(0, 16), alice.pub);
      const t = Date.now();
      const open = blockToBase64(createOpenBlock(
        { accountId: alice.pub, identityCommitment: commitment, attestations: attestAt(alice.pub, commitment, t), timestamp: t },
        alice.priv, new AccountAccumulator()));
      expect(attestedOpenFor(open, alice.pub, 'testnet')).toBe(true);
      expect(attestedOpenFor(open, generateKeyPair().pub, 'testnet')).toBe(false);
      const sybil = generateKeyPair();
      const forged = blockToBase64(createOpenBlock(
        { accountId: sybil.pub, identityCommitment: commitment, attestations: attestAt(sybil.pub, commitment, t, { attesters: [generateKeyPair(), generateKeyPair()] }), timestamp: t },
        sybil.priv, new AccountAccumulator()));
      expect(attestedOpenFor(forged, sybil.pub, 'testnet')).toBe(false);
      // End to end through the store with the real check.
      const result: ProbeResult = { network: 'testnet', prober: alice.pub, provider: provider.pub, size: 'small', knee: 8, ceiling: 16, judged: 4, samples: 30, ts: t };
      expect(acceptProbeResult({ result, signature: sign(probeResultPayload(result), alice.priv), open }, 'testnet', t)).toBe('stored');
      const r2 = { ...result, prober: sybil.pub };
      expect(acceptProbeResult({ result: r2, signature: sign(probeResultPayload(r2), sybil.priv), open: forged }, 'testnet', t)).toBe('unattested');
    } finally {
      setOpenAdmissionPolicy(identityPolicyFor);
    }
  });
});

describe('relay calibration results — the throughput half rides on the same result (D11 large-file half)', () => {
  it('stores and serves a result with its rate intact, so the client verifies the v2 signature', () => {
    const alice = generateKeyPair();
    const body = post(alice, { throughput: { bytesPerSec: 3_000_000, bytes: 1024 * 1024, samples: 3 } });
    expect(accept(body)).toBe('stored');
    const served = lookupProbeResults('testnet', [provider.pub], NOW).results[0]!;
    expect(served.result.throughput).toEqual({ bytesPerSec: 3_000_000, bytes: 1024 * 1024, samples: 3 });
    expect(served.signature).toBe(body.signature);
  });

  it('refuses a rate raised after signing, and one timed on too few bytes', () => {
    const alice = generateKeyPair();
    const env = post(alice, { throughput: { bytesPerSec: 3_000_000, bytes: 1024 * 1024, samples: 3 } });
    expect(accept({ ...env, result: { ...env.result, throughput: { ...env.result.throughput!, bytesPerSec: 3e9 } } })).toBe('bad-signature');
    expect(accept(post(generateKeyPair(), { throughput: { bytesPerSec: 3_000_000, bytes: 4096, samples: 3 } }))).toBe('malformed');
  });
});
