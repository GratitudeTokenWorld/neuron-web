import { describe, it, expect } from 'vitest';
import {
  admitClaim, withdrawClaim, withList, parseClaimSet, claimOf, heldForSomeone, coveredBy, attestedClaimant,
  MAX_CLAIMANTS_PER_CID, MAX_OWNER_OPEN_CHARS, type ClaimSet,
} from './claims';
import { generateKeyPair } from '../../engine/core/keys';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { createOpenBlock } from '../../engine/core/block';
import { blockToBase64, base64ToBytes, bytesToBase64 } from '../../engine/core/block-codec';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt, testIdentityPolicy, TEST_ATTESTERS } from '../../engine/core/test-identity';

/** An account's open block as a request carries it (binary, base64). */
function openTextFor(account: { pub: string; priv: string }, attesters = TEST_ATTESTERS): string {
  const commitment = deriveCommitment(account.pub.slice(0, 16), account.pub);
  const now = Date.now();
  const open = createOpenBlock(
    { accountId: account.pub, identityCommitment: commitment, attestations: attestAt(account.pub, commitment, now, { attesters }), timestamp: now },
    account.priv, new AccountAccumulator(),
  );
  return blockToBase64(open);
}

const fill = (n: number, attested = false, prefix = 'k'): ClaimSet => {
  let set: ClaimSet | null = null;
  for (let i = 0; i < n; i++) set = admitClaim(set, { uploaderPub: `${prefix}${i}`, publishedAt: i, attested }).set;
  return set!;
};

describe('the claimant set per held CID (D18)', () => {
  it('a second owner of identical bytes gets its own claim — the first claim no longer wins alone', () => {
    const a = admitClaim(null, { uploaderPub: 'mallory', publishedAt: 1 });
    const b = admitClaim(a.set, { uploaderPub: 'alice', publishedAt: 2 });
    expect(b.outcome).toBe('added');
    expect(b.set.claims.map(c => c.uploaderPub)).toEqual(['mallory', 'alice']);
  });

  it('the cap holds against fresh keys: the 17th unattested claimant is refused', () => {
    const full = fill(MAX_CLAIMANTS_PER_CID);
    const r = admitClaim(full, { uploaderPub: 'one-more', publishedAt: 99 });
    expect(r.outcome).toBe('full');
    expect(r.set.claims).toHaveLength(MAX_CLAIMANTS_PER_CID);
    expect(claimOf(r.set, 'one-more')).toBeUndefined();
  });

  it('a squatter\'s set of fresh keys does not lock out an attested owner: it displaces the oldest unattested claim and pins the set', () => {
    const full = fill(MAX_CLAIMANTS_PER_CID, false, 'sq');
    const r = admitClaim(full, { uploaderPub: 'alice', publishedAt: 50, attested: true });
    expect(r.outcome).toBe('displaced');
    expect(r.displaced).toBe('sq0');
    expect(claimOf(r.set, 'alice')?.attested).toBe(true);
    expect(r.set.claims).toHaveLength(MAX_CLAIMANTS_PER_CID);
    expect(r.set.pinned).toBe(true);
  });

  it('attested claims are never displaced: locking out an attested owner takes MAX_CLAIMANTS_PER_CID attested accounts', () => {
    const full = fill(MAX_CLAIMANTS_PER_CID, true, 'human');
    expect(admitClaim(full, { uploaderPub: 'alice', publishedAt: 50, attested: true }).outcome).toBe('full');
    const mixed = admitClaim(fill(MAX_CLAIMANTS_PER_CID - 1, true, 'human'), { uploaderPub: 'key', publishedAt: 1 }).set;
    const r = admitClaim(mixed, { uploaderPub: 'alice', publishedAt: 50, attested: true });
    expect(r.displaced).toBe('key');
    expect(admitClaim(r.set, { uploaderPub: 'bob', publishedAt: 60, attested: true }).outcome).toBe('full');
  });

  it('a claimant\'s withdrawal removes only its own claim; the bytes go when the set empties', () => {
    const set = admitClaim(admitClaim(null, { uploaderPub: 'mallory', publishedAt: 1 }).set, { uploaderPub: 'alice', publishedAt: 2 }).set;
    const m = withdrawClaim(set, 'mallory');
    expect(m).toMatchObject({ removed: true, bytesGo: false });
    expect(m.set.claims.map(c => c.uploaderPub)).toEqual(['alice']);
    expect(withdrawClaim(m.set, 'stranger')).toMatchObject({ removed: false, bytesGo: false });
    expect(withdrawClaim(m.set, 'alice')).toMatchObject({ removed: true, bytesGo: true });
  });

  it('displace-then-withdraw cannot destroy the displaced claimant\'s copy: a pinned set never lets the bytes go', () => {
    const honest = admitClaim(null, { uploaderPub: 'bob', publishedAt: 1 }).set;    // unattested, honest
    let set = honest;
    for (let i = 1; i < MAX_CLAIMANTS_PER_CID; i++) set = admitClaim(set, { uploaderPub: `sq${i}`, publishedAt: i }).set;
    const r = admitClaim(set, { uploaderPub: 'attested-mallory', publishedAt: 99, attested: true });
    expect(r.displaced).toBe('bob');
    set = r.set;
    for (const c of [...set.claims]) {
      const w = withdrawClaim(set, c.uploaderPub);
      expect(w.bytesGo).toBe(false);
      set = w.set;
    }
    expect(set.claims).toEqual([]);
    expect(heldForSomeone(set)).toBe(true);           // never adopted as an unclaimed push and expired
  });

  it('the same claimant raises its publish time and never lowers it; an attested request marks it attested', () => {
    let set = admitClaim(null, { uploaderPub: 'alice', publishedAt: 3_000 }).set;
    expect(admitClaim(set, { uploaderPub: 'alice', publishedAt: 2_000 }).outcome).toBe('kept');
    set = admitClaim(set, { uploaderPub: 'alice', publishedAt: 2_000, attested: true }).set;
    expect(set.claims).toEqual([{ uploaderPub: 'alice', publishedAt: 3_000, attested: true }]);
  });

  it('reads the single-owner record of a copy held before D18 as a one-claim set', () => {
    expect(parseClaimSet({ uploaderPub: 'alice', publishedAt: 7 })).toBeNull();
    expect(parseClaimSet({ claims: [{ uploaderPub: 'a', publishedAt: 1 }, { nope: 1 }], pinned: true }))
      .toEqual({ claims: [{ uploaderPub: 'a', publishedAt: 1 }], pinned: true });
    expect(parseClaimSet(null)).toBeNull();
    expect(parseClaimSet({ claims: Array.from({ length: 40 }, (_, i) => ({ uploaderPub: `k${i}`, publishedAt: i })) })!.claims)
      .toHaveLength(MAX_CLAIMANTS_PER_CID);
  });

  it('a root\'s local cascade covers a member only when every claimant of it claims the root, at no later publish', () => {
    const root = fill(2);                                   // k0@0, k1@1
    expect(coveredBy({ claims: [{ uploaderPub: 'k1', publishedAt: 1 }] }, root)).toBe(true);
    expect(coveredBy({ claims: [{ uploaderPub: 'k1', publishedAt: 5 }] }, root)).toBe(false);   // published again after
    expect(coveredBy({ claims: [{ uploaderPub: 'other', publishedAt: 0 }] }, root)).toBe(false);
    expect(coveredBy({ claims: [], pinned: true }, root)).toBe(false);
  });
});

describe('the owner\'s list of the file, kept with its claim', () => {
  const A = '02' + 'a'.repeat(64), B = '02' + 'b'.repeat(64);
  const list = (owner: string, timestamp: number) =>
    ({ cid: 'root', owner, timestamp, holders: ['02' + '1'.repeat(64)], standIns: [], parts: '0'.repeat(64), signature: 'f'.repeat(128) });
  const two = () => admitClaim(admitClaim(null, { uploaderPub: A, publishedAt: 1 }).set, { uploaderPub: B, publishedAt: 1 }).set;

  it('only the owner\'s own claim takes it, only the newest, and it outlives a newer publish and a restart', () => {
    let set = withList(two(), list(A, 5))!;
    expect(set.claims.map(c => c.list?.timestamp)).toEqual([5, undefined]);
    expect(withList(set, list(A, 5))).toBeUndefined();
    expect(withList(set, list(A, 4))).toBeUndefined();
    expect(withList(set, list('02' + 'c'.repeat(64), 9))).toBeUndefined();
    set = admitClaim(set, { uploaderPub: A, publishedAt: 9 }).set;
    expect(claimOf(parseClaimSet(JSON.parse(JSON.stringify(set))), A)).toEqual({ uploaderPub: A, publishedAt: 9, list: list(A, 5) });
  });

  it('goes with the claim, and a damaged one leaves the claim', () => {
    const set = withList(two(), list(A, 5))!;
    expect(admitClaim(withdrawClaim(set, A).set, { uploaderPub: A, publishedAt: 10 }).set.claims.some(c => c.list)).toBe(false);
    const bad = { claims: [{ uploaderPub: A, publishedAt: 1, list: { ...list(A, 5), holders: 'x' } }] };
    expect(parseClaimSet(bad)!.claims).toEqual([{ uploaderPub: A, publishedAt: 1 }]);
  });
});

describe('attestedClaimant — one human, one account, checked locally (D0 rule, baked keys)', () => {
  const policy = testIdentityPolicy();

  it('a valid open block of the claimant\'s own key attests it', () => {
    const alice = generateKeyPair();
    const text = openTextFor(alice);
    // An honest 2-attestation open is well inside the bound (8 attestations measured at 1,956).
    expect(text.length).toBeLessThan(MAX_OWNER_OPEN_CHARS / 4);
    expect(attestedClaimant(text, alice.pub, policy)).toBe(true);
  });

  it('another account\'s open, an untrusted attester\'s, a tampered or oversized one, or none attests nothing', () => {
    const alice = generateKeyPair();
    const mallory = generateKeyPair();
    expect(attestedClaimant(openTextFor(alice), mallory.pub, policy)).toBe(false);
    expect(attestedClaimant(openTextFor(mallory, [generateKeyPair(), generateKeyPair()]), mallory.pub, policy)).toBe(false);
    const text = openTextFor(alice);
    const bytes = base64ToBytes(text);
    bytes[45]! ^= 1;                                   // a bit inside the header: still decodes, no longer verifies
    expect(attestedClaimant(bytesToBase64(bytes), alice.pub, policy)).toBe(false);
    expect(attestedClaimant(text + 'A'.repeat(MAX_OWNER_OPEN_CHARS), alice.pub, policy)).toBe(false);
    expect(attestedClaimant(undefined, alice.pub, policy)).toBe(false);
    expect(attestedClaimant('not base64', alice.pub, policy)).toBe(false);
    expect(attestedClaimant(text, alice.pub, undefined)).toBe(false);
  });
});
