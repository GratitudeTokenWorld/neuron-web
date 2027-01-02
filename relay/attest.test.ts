import './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { verifyAttestation, MAX_ATTESTATION_TTL_MS, PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK } from '../src/engine/core/attestation.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { faceDB, setFaceDB } from './face.js';
import { pendingFaceUses, releaseStaleFaceUses, FACE_USE_TTL_MS } from './face-slots.js';
import { ipVerifyLog, IP_MAX_PER_DAY } from './rate-limit.js';
import { usernameRegistry } from './usernames.js';
import { attestFace } from './attest.js';
import { syntheticDescriptor } from '../src/core/test-face.js';

/**
 * attestFace: the gates every personhood attestation passes, whichever path
 * produced the descriptor (judge, spot-check, dev synthetic) — attestation v2
 * (D0) and the F1 slot binding (a face slot belongs to the first account key).
 */

const attester = { ...generateKeyPair() };
const face = syntheticDescriptor('owner');
let ipN = 0;

function attest(network: 'testnet' | 'mainnet', accountId: string, opts: { descriptor?: number[]; anchor?: string; username?: string; ip?: string; type?: string } = {}) {
  return attestFace({
    descriptor: opts.descriptor ?? face, accountId, username: opts.username ?? '', network,
    ip: opts.ip ?? `198.51.100.${++ipN % 250}`, type: opts.type ?? PERSONHOOD_JUDGED, typeVersion: 1, anchor: opts.anchor,
  }, attester);
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  setFaceDB([]);
  pendingFaceUses.clear();
  usernameRegistry.clear();
  ipVerifyLog.clear();
});

describe('attestation v2 at issue', () => {
  it('binds the account key and the network, for one TTL on the relay clock', async () => {
    const k = generateKeyPair();
    const before = Date.now();
    const out = await attest('testnet', k.pub);
    if (!out.ok) throw new Error(out.error);
    const claim = deriveCommitment(out.nullifier, k.pub);
    expect(out.attestation.type).toBe(PERSONHOOD_JUDGED);
    expect(verifyAttestation(out.attestation, { network: 'testnet', accountId: k.pub }, claim)).toBe(true);
    expect(verifyAttestation(out.attestation, { network: 'mainnet', accountId: k.pub }, claim)).toBe(false);
    expect(verifyAttestation(out.attestation, { network: 'testnet', accountId: generateKeyPair().pub }, claim)).toBe(false);
    expect(out.attestation.issuedAt).toBeGreaterThanOrEqual(before);
    expect(out.attestation.expiresAt - out.attestation.issuedAt).toBe(MAX_ATTESTATION_TTL_MS);
  });

  it('a match never moves the stored face, or a look-alike would pull it to themselves (S55)', async () => {
    await attest('testnet', generateKeyPair().pub);
    const near = face.map((v, i) => (i === 0 ? v + 0.05 : v));
    expect((await attest('testnet', generateKeyPair().pub, { descriptor: near }))).toMatchObject({ ok: true, matched: 'matched' });
    expect(faceDB().map(f => f.descriptor)).toEqual([face]);
  });

  it('refuses a malformed descriptor before any state changes', async () => {
    const out = await attest('testnet', generateKeyPair().pub, { descriptor: [1, 2, 3] });
    expect(out.ok).toBe(false);
    expect(faceDB()).toHaveLength(0);
  });

  it('a spot-check commits to the judge-signed anchor, not its own nid', async () => {
    const k = generateKeyPair();
    const out = await attest('testnet', k.pub, { anchor: 'judge-nid#0', type: PERSONHOOD_SPOTCHECK });
    if (!out.ok) throw new Error(out.error);
    expect(out.nullifier).toBe('judge-nid#0');
    expect(verifyAttestation(out.attestation, { network: 'testnet', accountId: k.pub }, deriveCommitment('judge-nid#0', k.pub))).toBe(true);
  });
});

describe('F1: a face slot is bound to the first account key (D0)', () => {
  it('after the provisional TTL, the same face cannot be attested for a second key (mainnet, FACE_MAX 1)', async () => {
    expect((await attest('mainnet', generateKeyPair().pub)).ok).toBe(true);
    releaseStaleFaceUses(Date.now() + FACE_USE_TTL_MS + 60_000);   // the open never landed
    const second = await attest('mainnet', generateKeyPair().pub);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.refusal).toBe('face-limit');
  });

  it('the same key retrying reuses its slot and its nullifier', async () => {
    const k1 = generateKeyPair();
    const first = await attest('mainnet', k1.pub);
    releaseStaleFaceUses(Date.now() + FACE_USE_TTL_MS + 60_000);
    const retry = await attest('mainnet', k1.pub);
    expect(retry.ok && first.ok && retry.nullifier === first.nullifier).toBe(true);
    expect(faceDB()[0]!.count).toBe(1);
  });

  it('testnet: retries are free, distinct keys spend slots up to FACE_MAX', async () => {
    const [a, b, c, d] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
    for (const k of [a, a, b, a, c]) expect((await attest('testnet', k.pub)).ok).toBe(true);
    expect(faceDB()[0]!.count).toBe(3);
    expect((await attest('testnet', d.pub)).ok).toBe(false);
  });
});

describe('the other gates', () => {
  it('a name with a dot is nobody\'s username: it is what a person\'s device is called', async () => {
    for (const username of ['home.maria', '.maria', 'mar ia', 'MARIA.', 'mária']) {
      const out = await attest('testnet', generateKeyPair().pub, { username });
      expect(out.ok ? 'ok' : out.refusal).toBe('username');
    }
    expect(usernameRegistry.size).toBe(0);
  });

  it('a name taken on one network is free on the other', async () => {
    const other = face.map((x, i) => (i % 2 ? x : -x));
    expect((await attest('testnet', generateKeyPair().pub, { username: 'alice' })).ok).toBe(true);
    expect((await attest('mainnet', generateKeyPair().pub, { username: 'alice', descriptor: other })).ok).toBe(true);
    expect([...usernameRegistry.keys()]).toEqual(['testnet:alice', 'mainnet:alice']);
  });

  it('a username belongs to the first human; another face is refused it', async () => {
    expect((await attest('testnet', generateKeyPair().pub, { username: 'alice' })).ok).toBe(true);
    const other = syntheticDescriptor('other');
    const out = await attest('testnet', generateKeyPair().pub, { username: 'alice', descriptor: other });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.refusal).toBe('username');
  });

  it('the per-IP daily cap is checked before the face DB is touched', async () => {
    const ip = '203.0.113.77';
    for (let i = 0; i < IP_MAX_PER_DAY.testnet; i++) {
      const d = syntheticDescriptor(`face ${i}`);
      expect((await attest('testnet', generateKeyPair().pub, { ip, descriptor: d })).ok).toBe(true);
    }
    const n = faceDB().length;
    const over = await attest('testnet', generateKeyPair().pub, { ip, descriptor: syntheticDescriptor('one more') });
    expect(over.ok).toBe(false);
    expect(faceDB().length).toBe(n);
  });
});

describe('a sign-up retry reuses its key (src/app/signup-attempt.ts): the key never multiplies a face', () => {
  it('a full face retrying its bound key, any number of times, still holds the same slots', async () => {
    const [a, b, c, d] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
    for (const k of [a, b, c]) expect((await attest('testnet', k.pub)).ok).toBe(true);
    const nids = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const r = await attest('testnet', b.pub);
      expect(r.ok).toBe(true);
      if (r.ok) { nids.add(r.nullifier); expect(r.matched).toBe('retry'); }
    }
    expect(nids.size).toBe(1);                     // one key, one nullifier: at most one open
    expect(faceDB()[0]!.count).toBe(3);
    expect((await attest('testnet', d.pub)).ok).toBe(false);
  });

  it('a key bound to one face carries no slot to another: the second face spends its own', async () => {
    const k = generateKeyPair();
    const other = syntheticDescriptor('other');
    expect((await attest('mainnet', k.pub)).ok).toBe(true);
    const viaOther = await attest('mainnet', k.pub, { descriptor: other });
    expect(viaOther.ok).toBe(true);
    if (viaOther.ok) expect(viaOther.matched).toBe('new');
    expect(faceDB().map(f => f.count)).toEqual([1, 1]);
    // The second face is now full (mainnet FACE_MAX 1): the shared key bought it nothing.
    const second = await attest('mainnet', generateKeyPair().pub, { descriptor: other });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.refusal).toBe('face-limit');
  });
});
