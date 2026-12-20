import { sign, verify } from './keys.js';
import { utf8ToBytes, type Hex } from './hash.js';
import { isBlockTimestamp } from './timestamps.js';

/**
 * Typed attestations, v2 (D0, DECISIONS 2026-12-19). An attester signs that it
 * saw `type` for ONE account key on ONE network, valid from `issuedAt` to
 * `expiresAt` on its own clock. Network and account are signed, never carried:
 * the verifier supplies its own network and the block's accountId, so a copy
 * onto another key or network fails the signature (research 2026-12-19
 * d0-d14 §6). v1 (claim only, copyable) is not accepted anywhere.
 * D14 adds types, not a format: `personhood-judged` (one relay judged the
 * whole camera session) and `personhood-spotcheck` (a second relay re-judged
 * frames it chose from that session). The D0-era `personhood` (a
 * client-supplied descriptor) is retired: no policy accepts it.
 */

export type AttestationType = string;

/** D14: a relay judged the whole streamed session and computed the descriptor itself. */
export const PERSONHOOD_JUDGED = 'personhood-judged';
export const PERSONHOOD_JUDGED_VERSION = 1;
/** D14: a second relay re-judged frames it drew from the judged session, with its own descriptor and 1:N gate. */
export const PERSONHOOD_SPOTCHECK = 'personhood-spotcheck';
export const PERSONHOOD_SPOTCHECK_VERSION = 1;
/** T5: the widest window one attestation may claim — the relay's challenge TTL (ASSUMED, d0-d14 §4.5). */
export const MAX_ATTESTATION_TTL_MS = 15 * 60 * 1000;

export interface TypedAttestation {
  attesterPub: Hex;
  /** e.g. 'personhood-judged'. */
  type: AttestationType;
  typeVersion: number;
  /** e.g. an identity commitment. */
  claimHash: Hex;
  /** Attester's clock, epoch ms. */
  issuedAt: number;
  expiresAt: number;
  sig: Hex;
}

/** Bound by the signature, never carried: the verifier's own network and the block's account. */
export interface AttestationScope {
  network: string;
  accountId: Hex;
}

export type AttestationFields = Pick<TypedAttestation, 'type' | 'typeVersion' | 'claimHash' | 'issuedAt' | 'expiresAt'>;

const DOMAIN = 'neuron-attest-v2';

/** Length-prefixed fields: no field can bleed into the next (v1 was NUL-separated). */
function attestationMessage(scope: AttestationScope, f: AttestationFields, attesterPub: Hex): Uint8Array {
  return lengthPrefixed([DOMAIN, scope.network, f.type, String(f.typeVersion), scope.accountId, f.claimHash,
    String(f.issuedAt), String(f.expiresAt), attesterPub]);
}

/** Each field as a u32 length then its UTF-8 bytes — shared by every signed message of the identity protocol. */
export function lengthPrefixed(fields: readonly string[]): Uint8Array {
  const parts = fields.map(utf8ToBytes);
  const out = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  const view = new DataView(out.buffer);
  let o = 0;
  for (const p of parts) {
    view.setUint32(o, p.length);
    out.set(p, o + 4);
    o += 4 + p.length;
  }
  return out;
}

export function createAttestation(
  scope: AttestationScope,
  fields: AttestationFields,
  attester: { pub: Hex; priv: Hex },
): TypedAttestation {
  return { attesterPub: attester.pub, ...fields, sig: sign(attestationMessage(scope, fields, attester.pub), attester.priv) };
}

/** Every field the right type: a block's JSON is attacker-written. */
function wellFormed(a: unknown): a is TypedAttestation {
  if (!a || typeof a !== 'object') return false;
  const t = a as Record<string, unknown>;
  return typeof t.attesterPub === 'string' && typeof t.type === 'string' && typeof t.claimHash === 'string'
    && typeof t.sig === 'string' && Number.isSafeInteger(t.typeVersion)
    && isBlockTimestamp(t.issuedAt) && isBlockTimestamp(t.expiresAt);
}

/** Signature, shape, and that it attests `claimHash` for `scope`. */
export function verifyAttestation(att: unknown, scope: AttestationScope, claimHash: Hex): boolean {
  if (!wellFormed(att) || att.claimHash !== claimHash) return false;
  return verify(att.sig, attestationMessage(scope, att, att.attesterPub), att.attesterPub);
}

/** T5: a bounded window that holds `at`. */
export function attestationCovers(att: TypedAttestation, at: number): boolean {
  const ttl = att.expiresAt - att.issuedAt;
  return ttl > 0 && ttl <= MAX_ATTESTATION_TTL_MS && att.issuedAt <= at && at <= att.expiresAt;
}

/**
 * Who counts, and how many. Trust is a flat set per network, never "any key"
 * (§13 S8); only the listed (type, version) pairs count, each with its own
 * minimum, so a legacy type can never stand in for a newer one (d0-d14 §8 #10).
 */
export interface QuorumPolicy {
  network: string;
  trustedAttesters: ReadonlySet<Hex>;
  require: Readonly<Record<AttestationType, { version: number; min: number }>>;
}

export interface QuorumSubject {
  accountId: Hex;
  claimHash: Hex;
  /** The open's timestamp: each counted attestation's window must hold it (T5). */
  at: number;
}

export interface QuorumResult {
  ok: boolean;
  validCount: number;
  reason?: string;
}

/** Does `att` count under `policy` for `subject` (distinctness aside)? Without `at`, the window is not checked. */
export function countsUnder(
  att: unknown,
  subject: Omit<QuorumSubject, 'at'> & { at?: number },
  policy: QuorumPolicy,
): att is TypedAttestation {
  if (!wellFormed(att) || !policy.trustedAttesters.has(att.attesterPub)) return false;
  const rule = Object.hasOwn(policy.require, att.type) ? policy.require[att.type] : undefined;
  if (!rule || rule.version !== att.typeVersion) return false;
  if (subject.at !== undefined && !attestationCovers(att, subject.at)) return false;
  return verifyAttestation(att, { network: policy.network, accountId: subject.accountId }, subject.claimHash);
}

/** Quorum for one claim; an attester is counted at most once. */
export function checkQuorum(
  attestations: readonly unknown[],
  subject: QuorumSubject,
  policy: QuorumPolicy,
): QuorumResult {
  const rules = Object.entries(policy.require);
  if (rules.length === 0 || rules.some(([, r]) => !(r.min >= 1))) {
    return { ok: false, validCount: 0, reason: 'policy requires nothing' };
  }
  const seen = new Set<Hex>();
  const perType = new Map<AttestationType, number>();
  for (const att of attestations) {
    if (!countsUnder(att, subject, policy) || seen.has(att.attesterPub)) continue;
    seen.add(att.attesterPub);
    perType.set(att.type, (perType.get(att.type) ?? 0) + 1);
  }
  for (const [type, rule] of rules) {
    const n = perType.get(type) ?? 0;
    if (n < rule.min) {
      return { ok: false, validCount: seen.size, reason: `quorum not met: ${n}/${rule.min} valid ${type} attestations` };
    }
  }
  return { ok: true, validCount: seen.size };
}
