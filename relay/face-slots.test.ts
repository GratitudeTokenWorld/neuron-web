import './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { MAX_ATTESTATION_TTL_MS, PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK } from '../src/engine/core/attestation.js';
import { faceDB, setFaceDB, faceForAccount } from './face.js';
import {
  FACE_RELEASE_SPACING_MS, RELEASE_SKEW_MS, heldAnswer, noteOpenArchived, pendingFaceUses, releaseUnopenedSlots,
  releasesSuspended, resetReleaseSuspension, type HeldAnswer, type ReleaseDeps,
} from './face-slots.js';
import { ipVerifyLog } from './rate-limit.js';
import { heldPayload } from './face-slots.js';
import { sign } from '../src/engine/core/keys.js';
import { usernameRegistry } from './usernames.js';
import { attestFace } from './attest.js';
import { syntheticDescriptor } from '../src/core/test-face.js';
import { FACE_MODEL } from '../src/core/face/sface.js';

/**
 * A judged pass that never becomes an account must not use up a face slot —
 * and a face must still never hold more than FACE_MAX keys that can open
 * (ARCHITECTURE.md §10.2 → Face slots). This relay is `self`; `peer` is the
 * other baked attester, whose signed `/judge/held` answers are simulated.
 */

const self = generateKeyPair();
const peer = generateKeyPair();
const face = syntheticDescriptor('owner');
const AFTER = MAX_ATTESTATION_TTL_MS + RELEASE_SKEW_MS + 1_000;
let ipN = 0;

const key = () => generateKeyPair().pub;
function attest(accountId: string, type = PERSONHOOD_JUDGED, network: 'testnet' | 'mainnet' = 'mainnet', username = '') {
  return attestFace({
    descriptor: face, accountId, username, network, ip: `198.51.100.${++ipN % 250}`, type, typeVersion: 1,
    anchor: type === PERSONHOOD_SPOTCHECK ? 'judge-nid#0' : undefined,
  }, self);
}

/** The peer's answer, signed by `signer` — what its `/judge/held` returns. */
function peerSays(o: Partial<Omit<HeldAnswer, 'sig'>> & { accountId: string; at: number }, signer = peer): unknown {
  const body = {
    attesterPub: signer.pub, network: 'mainnet', spotcheck: false, any: false, inflight: false, ...o,
  };
  return { ...body, sig: sign(heldPayload(body), signer.priv) };
}

function deps(over: Partial<ReleaseDeps> & { answers?: (acct: string, network: string) => unknown[] } = {}): ReleaseDeps & { asked: string[] } {
  const asked: string[] = [];
  const t0 = Date.now();
  return {
    asked,
    others: () => [peer.pub],
    ask: async (network, acct) => { asked.push(acct); return over.answers ? over.answers(acct, network) : [peerSays({ accountId: acct, at: t0 + AFTER, spotcheck: false, any: false, network: network as 'mainnet' })]; },
    hasOpen: () => false,
    now: () => t0 + AFTER,
    log: () => {},
    ...over,
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  setFaceDB([]);
  pendingFaceUses.clear();
  usernameRegistry.clear();
  ipVerifyLog.clear();
  resetReleaseSuspension();
});

describe('a judged pass that never became an account gives its slot back (mainnet, FACE_MAX 1)', () => {
  it('judged here, never spot-checked by the peer: after the window the face can open with a new key', async () => {
    const k1 = key();
    expect((await attest(k1, PERSONHOOD_JUDGED, 'mainnet', 'alice')).ok).toBe(true);
    // Before: the face is full — the human is locked out.
    const blocked = await attest(key());
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toMatch(/not become an account/);

    expect(await releaseUnopenedSlots(deps())).toBe(1);
    expect(faceDB()[0]!.count).toBe(0);
    expect(faceForAccount('mainnet', k1)).toBeUndefined();
    expect(usernameRegistry.has('testnet:alice')).toBe(false);
    const k2 = key();
    const again = await attest(k2);
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.slot).toBe(0);        // the freed index (and nullifier nid#0) is reused
  });

  it('is not asked before the window (plus skew) has closed — a checker may still sign on the receipt', async () => {
    await attest(key());
    const d = deps({ now: () => Date.now() + MAX_ATTESTATION_TTL_MS });
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect(d.asked).toHaveLength(0);
  });
});

describe('the cap holds: a key that can still open keeps its slot', () => {
  it('the peer signs that it holds the spotcheck → held for good, and never asked again', async () => {
    const k1 = key();
    await attest(k1);
    const d = deps({ answers: (acct) => [peerSays({ accountId: acct, at: Date.now() + AFTER, spotcheck: true, any: true })] });
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect((await attest(key())).ok).toBe(false);
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect(d.asked).toEqual([k1]);
  });

  it('this relay signed the spotcheck (the second half): never given back, never asked', async () => {
    await attest(key(), PERSONHOOD_SPOTCHECK);
    const d = deps();
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect(d.asked).toHaveLength(0);
    expect(faceDB()[0]!.count).toBe(1);
  });

  it('the open is archived here → held for good', async () => {
    const k1 = key();
    await attest(k1);
    const d = deps({ hasOpen: (_n, a) => a === k1 });
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect(d.asked).toHaveLength(0);
  });

  it('fails closed: peer unreachable, a forged or other-key signature, a stale answer, another account, a session in flight', async () => {
    const k1 = key();
    const out = await attest(k1);
    if (!out.ok) throw new Error(out.error);
    const t = Date.now() + AFTER;
    const stranger = generateKeyPair();
    const cases: unknown[][] = [
      [],                                                                        // unreachable
      [{ ...(peerSays({ accountId: k1, at: t, spotcheck: false, any: false }) as object), sig: '00'.repeat(64) }],
      [peerSays({ accountId: k1, at: t, spotcheck: false, any: false }, stranger)],      // not the baked peer
      [peerSays({ accountId: k1, at: out.attestation.issuedAt + MAX_ATTESTATION_TTL_MS, spotcheck: false, any: false })], // said before the window closed
      [peerSays({ accountId: key(), at: t, spotcheck: false, any: false })],     // a replayed answer about another key
      [peerSays({ accountId: k1, at: t, spotcheck: false, any: false, network: 'testnet' })],
      [peerSays({ accountId: k1, at: t, inflight: true, spotcheck: false, any: false })],  // its spot session has not ended
    ];
    for (const answers of cases) {
      expect(await releaseUnopenedSlots(deps({ answers: () => answers }))).toBe(0);
      expect(faceDB()[0]!.count).toBe(1);
    }
  });

  it('every other attester must answer: one of two peers silent keeps the slot', async () => {
    await attest(key());
    const third = generateKeyPair();
    expect(await releaseUnopenedSlots(deps({ others: () => [peer.pub, third.pub] }))).toBe(0);
  });

  it('a retry by the same key during the question re-dates the binding: not given back on the old window', async () => {
    const k1 = key();
    await attest(k1);
    const d = deps({
      answers: (acct) => { void attest(k1); return [peerSays({ accountId: acct, at: Date.now() + AFTER, spotcheck: false, any: false })]; },
    });
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect(faceForAccount('mainnet', k1)).toBeDefined();
  });

  it('at most one slot back per face per day (the ceiling if a peer lies)', async () => {
    // testnet: room for three keys
    const [a, b] = [key(), key()];
    await attest(a, PERSONHOOD_JUDGED, 'testnet');
    await attest(b, PERSONHOOD_JUDGED, 'testnet');
    const d = deps();
    expect(await releaseUnopenedSlots(d)).toBe(1);
    expect(await releaseUnopenedSlots(d)).toBe(0);
    const later = deps({ now: () => Date.now() + AFTER + FACE_RELEASE_SPACING_MS });
    expect(await releaseUnopenedSlots(later)).toBe(1);
  });

  it('an attacker cannot hold slots provisional to dodge the count: provisional slots count', async () => {
    await attest(key());
    for (let i = 0; i < 3; i++) expect((await attest(key())).ok).toBe(false);
  });

  it('two sessions in flight for one face (two keys) on mainnet: exactly one is attested', async () => {
    const outs = await Promise.all([attest(key()), attest(key())]);
    expect(outs.filter(o => o.ok)).toHaveLength(1);
    expect(faceDB()[0]!.count).toBe(1);
  });
});

describe('a peer that lies is caught', () => {
  it('an open for a key whose slot was given back re-takes it and suspends every further release', async () => {
    const k1 = key();
    await attest(k1);
    expect(await releaseUnopenedSlots(deps())).toBe(1);
    const k2 = key();
    expect((await attest(k2)).ok).toBe(true);
    noteOpenArchived('mainnet', k1);                // the pair existed after all
    expect(releasesSuspended()).not.toBeNull();
    expect(faceForAccount('mainnet', k1)).toBeDefined();
    expect(faceDB()[0]!.count).toBe(2);             // what exists — above FACE_MAX, and logged
    expect(await releaseUnopenedSlots(deps({ now: () => Date.now() + AFTER + 2 * FACE_RELEASE_SPACING_MS }))).toBe(0);
  });
});

describe('a binding from before this change (no role, no date) — Lucian\'s 18:43 slot', () => {
  const legacyKey = '02148d2cdc0d' + 'a'.repeat(54);
  beforeEach(() => {
    setFaceDB([{ model: FACE_MODEL, descriptor: [...face], count: 1, network: 'testnet', nid: 'n1', bound: { [legacyKey]: 0 } }]);
  });

  it('dated at load; given back once the peer signs it holds nothing at all for the key', async () => {
    expect(await releaseUnopenedSlots(deps({ now: () => Date.now() + MAX_ATTESTATION_TTL_MS }))).toBe(0);
    expect(await releaseUnopenedSlots(deps({ answers: (a) => [peerSays({ accountId: a, at: Date.now() + AFTER, network: 'testnet', spotcheck: false, any: false })] }))).toBe(1);
    expect(faceDB()[0]).toMatchObject({ count: 0, bound: {} });
  });

  it('kept when the peer holds any binding for it (this relay may have been the checker)', async () => {
    const d = deps({ answers: (a) => [peerSays({ accountId: a, at: Date.now() + AFTER, network: 'testnet', spotcheck: false, any: true })] });
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect(faceDB()[0]!.count).toBe(1);
  });

  it('as an answer to a peer, an unknown role counts as holding the spotcheck', () => {
    const a = heldAnswer('testnet', legacyKey, false, self);
    expect(a).toMatchObject({ spotcheck: true, any: true, inflight: false });
  });
});

describe('heldAnswer — what this relay tells a peer', () => {
  it('judge-only: no spotcheck; checker: spotcheck; unknown key: nothing — signed by this relay', async () => {
    const [j, c] = [key(), key()];
    await attest(j, PERSONHOOD_JUDGED, 'testnet');
    await attest(c, PERSONHOOD_SPOTCHECK, 'testnet');
    expect(heldAnswer('testnet', j, false, self)).toMatchObject({ spotcheck: false, any: true, attesterPub: self.pub });
    expect(heldAnswer('testnet', c, false, self)).toMatchObject({ spotcheck: true, any: true });
    expect(heldAnswer('testnet', key(), true, self)).toMatchObject({ spotcheck: false, any: false, inflight: true });
    expect(heldAnswer('mainnet', j, false, self)).toMatchObject({ any: false });   // per network
  });
});

describe('three signatures needed: one judge, two checkers (S58)', () => {
  const [c1, c2, c3] = [generateKeyPair(), generateKeyPair(), generateKeyPair()], three = { quorum: () => 3, others: () => [c1.pub, c2.pub, c3.pub] };
  const say = (held: Record<string, 'judge' | 'checker' | undefined>) => (acct: string) => [c1, c2, c3].map(c => {
    const role = held[c.pub];
    return peerSays({ accountId: acct, at: Date.now() + AFTER, spotcheck: role === 'checker', any: !!role }, c);
  });

  it('an attempt that stopped after two signatures gives the slot back at the judge and at the checker', async () => {
    await attest(key());
    expect(await releaseUnopenedSlots(deps({ ...three, answers: say({ [c1.pub]: 'checker' }) }))).toBe(1);
    expect((await attest(key(), PERSONHOOD_SPOTCHECK)).ok).toBe(true);         // the freed slot, now as a checker's
    expect((await attest(key())).ok).toBe(false);
    const day = Date.now() + AFTER + FACE_RELEASE_SPACING_MS + 1_000;
    const at = (answers: unknown[]) => answers.map(a => peerSays({ ...(a as HeldAnswer), at: day }, [c1, c2, c3].find(c => c.pub === (a as HeldAnswer).attesterPub)));
    expect(await releaseUnopenedSlots(deps({ ...three, now: () => day, answers: a => at(say({ [c1.pub]: 'judge' })(a)) }))).toBe(1);
    expect((await attest(key())).ok).toBe(true);
  });

  it('a whole set is held for good at each of its three, whatever its judge says afterwards', async () => {
    const judged = key();
    await attest(judged);
    const d = deps({ ...three, answers: say({ [c1.pub]: 'checker', [c3.pub]: 'checker' }) });
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect(await releaseUnopenedSlots(d)).toBe(0);
    expect(d.asked).toEqual([judged]);                                          // asked once, then known
    setFaceDB([]);
    await attest(key(), PERSONHOOD_SPOTCHECK);
    expect(await releaseUnopenedSlots(deps({ ...three, answers: say({ [c2.pub]: 'checker' }) }))).toBe(0);   // c1 judged it and denies
    expect((await attest(key())).ok).toBe(false);
  });

  it('one of the others silent, or still at work, keeps a checker\'s slot too', async () => {
    await attest(key(), PERSONHOOD_SPOTCHECK);
    for (const answers of [(a: string) => say({})(a).slice(1), (a: string) => [...say({})(a).slice(1), peerSays({ accountId: a, at: Date.now() + AFTER, inflight: true }, c1)]]) {
      expect(await releaseUnopenedSlots(deps({ ...three, answers }))).toBe(0);
    }
    expect((await attest(key())).ok).toBe(false);
  });
});
