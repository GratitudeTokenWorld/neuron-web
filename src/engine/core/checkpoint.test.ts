import { describe, it, expect } from 'vitest';
import {
  cosign, decodeCheckpoint, encodeCheckpoint, encodeStatement, cosignaturesError, checkpointPolicyFrom,
  periodOf, checkpointFromHex, decodeStatement, MAX_COSIGS, MAX_PENDING_LISTED, MAX_POOLED, type Checkpoint, type CheckpointStatement,
  NO_STORAGE,
} from './checkpoint.js';
import { generateKeyPair } from './keys.js';
import { bytesToHex } from './hash.js';
import { TEST_ATTESTERS, testIdentityPolicy } from './test-identity.js';
import { MAX_ATTESTATION_TTL_MS } from './attestation.js';

const T = 1_766_000_000_000;
const stmt = (over: Partial<CheckpointStatement> = {}): CheckpointStatement => ({
  network: 'testnet', accountId: '02' + 'ab'.repeat(32), seq: 1, prev: 'cd'.repeat(32),
  genesis: '9a'.repeat(32),
  throughIndex: 7, throughHash: 'ef'.repeat(32), throughRoot: '12'.repeat(32),
  balance: 1_000_000_000n, pending: 5_000n, pendingReceives: [3], tokens: 0, keptSeq: 0, keptPrev: '34'.repeat(32), ubiThrough: 0, ubi: 0n, ...NO_STORAGE, pooled: [], pooledAmounts: [], stateHash: '78'.repeat(32), ...over,
});
const signed = (s = stmt(), at = T): Checkpoint => ({ statement: s, cosigs: TEST_ATTESTERS.map(a => cosign(s, a, at)) });
const policy = checkpointPolicyFrom(testIdentityPolicy('testnet'));

describe('checkpoint record — one binary encoding per statement', () => {
  it('round-trips exactly, cosignatures sorted by signer whatever order they were given', () => {
    const c = signed();
    const bytes = encodeCheckpoint(c);
    const back = decodeCheckpoint(bytes);
    expect(back.statement).toEqual(c.statement);
    expect(encodeCheckpoint({ ...c, cosigs: [...c.cosigs].reverse() })).toEqual(bytes);
    expect(encodeCheckpoint(back)).toEqual(bytes);
  });

  it('refuses every second encoding of a valid record', () => {
    const c = signed();
    const bytes = encodeCheckpoint(c);
    const stmtLen = encodeStatement(c.statement).length;
    // Trailing byte.
    expect(() => decodeCheckpoint(Uint8Array.of(...bytes, 0))).toThrow(/trailing/);
    // Truncated.
    expect(() => decodeCheckpoint(bytes.slice(0, -1))).toThrow(/truncated/);
    // Unknown version — v3 (no genesis: a head could not be tied to its open) included: dropped outright.
    for (const v of [1, 2, 3, 4, 6]) expect(() => decodeCheckpoint(Uint8Array.of(v, ...bytes.slice(1)))).toThrow(/version/);
    // Pooled hashes out of order, or past the cap.
    const two = { ...c.statement, pooled: ['11'.repeat(32), '22'.repeat(32)], pooledAmounts: [5n, 6n] };
    expect(() => encodeStatement({ ...two, pooledAmounts: [5n] })).toThrow(/one amount per pooled/);
    expect(() => encodeStatement({ ...two, pooled: [...two.pooled].reverse() })).toThrow(/ascending/);
    const sb = encodeStatement(two);
    const flipped = Uint8Array.of(...sb.slice(0, -98), ...sb.slice(-65, -32), ...sb.slice(-98, -65), ...sb.slice(-32));   // 33 B each (hash, 1-byte amount); the state hash comes last
    expect(() => decodeStatement(flipped)).toThrow(/ascending/);
    expect(() => encodeStatement({ ...c.statement, pooled: Array.from({ length: MAX_POOLED + 1 }, (_, i) => i.toString(16).padStart(64, '0')), pooledAmounts: Array.from({ length: MAX_POOLED + 1 }, () => 1n) })).toThrow(/at most/);
    expect(decodeStatement(sb)).toEqual(two);
    // The storage fields: each its own, in one encoding.
    const lock = { ...c.statement, reserved: 5e9, left: 7n, locked: 900_000n, paidThrough: 690, paid: 12n };
    expect(decodeStatement(encodeStatement(lock))).toEqual(lock);
    expect(() => encodeStatement({ ...lock, locked: -1n })).toThrow();
    // D27's list: strictly ascending, capped, minimal; a token root exactly when tokens are held.
    const three = { ...c.statement, pendingReceives: [1, 3, 5], tokens: 2, tokensRoot: '56'.repeat(32) };
    const tb = encodeStatement(three);
    expect(decodeStatement(tb)).toEqual(three);
    for (const pendingReceives of [[3, 1], [3, 3], [-1], [1.5]]) expect(() => encodeStatement({ ...three, pendingReceives })).toThrow();
    const at = tb.findIndex((_, i) => tb[i] === 3 && tb[i + 1] === 1 && tb[i + 2] === 3 && tb[i + 3] === 5);
    expect(at).toBeGreaterThan(0);
    for (const bad of [[3, 3, 1, 5], [3, 1, 1, 5]]) expect(() => decodeStatement(Uint8Array.of(...tb.slice(0, at), ...bad, ...tb.slice(at + 4)))).toThrow(/ascending/);
    expect(() => decodeStatement(Uint8Array.of(...tb.slice(0, at), 3, 0x81, 0x00, 3, 5, ...tb.slice(at + 4)))).toThrow(/non-minimal/);
    expect(() => encodeStatement({ ...three, pendingReceives: Array.from({ length: MAX_PENDING_LISTED + 1 }, (_, i) => i) })).toThrow(/at most/);
    expect(() => encodeStatement({ ...three, tokens: 0 })).toThrow(/tokensRoot/);
    expect(() => encodeStatement({ ...three, tokensRoot: undefined })).toThrow(/tokensRoot/);
    // Non-minimal varint for the cosig count: 0x82 0x00 means 2, padded.
    const padded = Uint8Array.of(...bytes.slice(0, stmtLen), 0x82, 0x00, ...bytes.slice(stmtLen + 1));
    expect(() => decodeCheckpoint(padded)).toThrow(/non-minimal/);
    // Cosignatures out of order (swap the two 33+…-byte entries).
    const entries = bytes.slice(stmtLen + 1);
    const half = entries.length / 2;
    const swapped = Uint8Array.of(...bytes.slice(0, stmtLen + 1), ...entries.slice(half), ...entries.slice(0, half));
    expect(() => decodeCheckpoint(swapped)).toThrow(/ascending/);
    // The same signer twice.
    const dup = Uint8Array.of(...bytes.slice(0, stmtLen + 1), ...entries.slice(0, half), ...entries.slice(0, half));
    expect(() => decodeCheckpoint(dup)).toThrow(/ascending/);
    // Zero cosignatures, or more than the cap.
    expect(() => decodeCheckpoint(Uint8Array.of(...bytes.slice(0, stmtLen), 0))).toThrow(/1\.\.8/);
    expect(() => encodeCheckpoint({ ...c, cosigs: Array.from({ length: MAX_COSIGS + 1 }, () => cosign(c.statement, generateKeyPair(), T)) })).toThrow();
    // Uppercase hex on the block side.
    expect(() => checkpointFromHex(bytesToHex(bytes).toUpperCase())).toThrow(/lowercase/);
  });
});

describe('D21 fields — MEASURED bytes a checkpoint carries for the UBI pot and pooling', () => {
  it('+3 B with nothing claimed or pooled; +2..3 B more for a share; +33..40 B per pooled send', () => {
    const base = encodeStatement(stmt()).length;
    // ubiThrough (period ~56 → 1 B LEB128) + ubi 0 (1 B) + pooled count (1 B).
    expect(encodeStatement(stmt({ ubiThrough: 56 })).length - base).toBe(0);   // 0 and 56 both 1 B
    const v1Equivalent = base - 3;
    expect(encodeStatement(stmt({ ubiThrough: 56, ubi: 1_000n })).length - v1Equivalent).toBe(4);          // 1 UNIT share
    expect(encodeStatement(stmt({ ubiThrough: 56, ubi: 1_000_000n })).length - v1Equivalent).toBe(5);      // 1,000 UNIT share
    expect(encodeStatement(stmt({ pooled: ['11'.repeat(32), '22'.repeat(32)], pooledAmounts: [5n, 1_000_000n] })).length - base).toBe(68);   // 2 × 32, 1 B and 3 B of amount
  });
});

describe('cosignatures — k designated keys, over this statement, in window', () => {
  it('two designated cosigners in window pass', () => {
    expect(cosignaturesError(signed(), T + 1000, policy)).toBeUndefined();
  });

  it('fewer than k, or a non-designated key, do not count', () => {
    const s = stmt();
    const one: Checkpoint = { statement: s, cosigs: [cosign(s, TEST_ATTESTERS[0]!, T)] };
    expect(cosignaturesError(one, T, policy)).toMatch(/1\/2/);
    const stranger: Checkpoint = { statement: s, cosigs: [cosign(s, TEST_ATTESTERS[0]!, T), cosign(s, generateKeyPair(), T)] };
    expect(cosignaturesError(stranger, T, policy)).toMatch(/1\/2/);
  });

  it('a cosignature over another statement (richer pending-free copy, other network, other account) does not count', () => {
    const honest = signed(stmt({ pending: 5_000n }));
    const lie: Checkpoint = { statement: stmt({ pending: 0n }), cosigs: honest.cosigs };
    expect(cosignaturesError(lie, T, policy)).toMatch(/0\/2/);
    const mainnet = checkpointPolicyFrom(testIdentityPolicy('mainnet'));
    expect(cosignaturesError(honest, T, mainnet)).toBeUndefined();   // the policy's network is checked by the block rule
    const other: Checkpoint = { statement: stmt({ accountId: '03' + 'ab'.repeat(32) }), cosigs: honest.cosigs };
    expect(cosignaturesError(other, T, policy)).toMatch(/0\/2/);
  });

  it('T6: the block must be dated inside every counted window, and a window is ≤ 15 min', () => {
    const c = signed();
    expect(cosignaturesError(c, T - 1, policy)).toMatch(/0\/2/);                       // back-dated
    expect(cosignaturesError(c, T + MAX_ATTESTATION_TTL_MS + 1, policy)).toMatch(/0\/2/);
    const s = stmt();
    const wide: Checkpoint = { statement: s, cosigs: TEST_ATTESTERS.map(a => cosign(s, a, T, T + MAX_ATTESTATION_TTL_MS + 1)) };
    expect(cosignaturesError(wide, T + 1, policy)).toMatch(/0\/2/);
  });
});

describe('the retention clock', () => {
  it('periods count from the account\'s own open, parameterised', () => {
    expect(periodOf(T, T, 1000)).toBe(0);
    expect(periodOf(T + 999, T, 1000)).toBe(0);
    expect(periodOf(T + 1000, T, 1000)).toBe(1);
    expect(periodOf(T - 5, T, 1000)).toBe(0);
  });
});
