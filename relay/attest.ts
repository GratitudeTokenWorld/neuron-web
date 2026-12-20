/**
 * Issuing a personhood attestation once THIS relay has a descriptor it trusts
 * — one it computed from frames (judge, spot-check) or, on a LOCAL_ONLY +
 * TEST_FACE dev relay only, a synthetic one. One function, so every path runs
 * the same gates in the same order: the per-IP cap, the 1:N "same human?" gate
 * (findMatchingFace, RAW descriptors at MATCH_THRESHOLD), FACE_MAX, the F1
 * slot binding (a slot belongs to the first account key attested for it), and
 * the username-per-human rule. Nothing is committed until all have passed.
 */
import { randomUUID } from 'crypto';
import { createAttestation, MAX_ATTESTATION_TTL_MS, type TypedAttestation } from '../src/engine/core/attestation.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { FACE_MAX } from './config.js';
import { faceDB, findMatchingFace, saveFaceDB, validateDescriptor } from './face.js';
import { pendingFaceUses } from './face-slots.js';
import { usernameRegistry, markUsernamesDirty } from './usernames.js';
import { recordOperator } from './generation.js';
import { checkIpLimit, recordIpVerification, IP_MAX_PER_DAY } from './rate-limit.js';
import type { AttesterKey } from './identity-keys.js';

export interface AttestRequest {
  descriptor: number[];
  accountId: string;
  username: string;
  network: 'testnet' | 'mainnet';
  ip: string;
  type: string;
  typeVersion: number;
  /**
   * The judge's nullifier, from its SIGNED receipt (spot-check). Absent: this
   * relay mints `<nid>#<slot>` (judge). Never taken from the client since D14.
   */
  anchor?: string;
}

export type AttestOutcome =
  | { ok: true; nullifier: string; attestation: TypedAttestation; slot: number; faceMax: number; matched: 'new' | 'matched' | 'retry' }
  | { ok: false; status: number; error: string; refusal: 'rate' | 'face-limit' | 'username' | 'descriptor' };

export async function attestFace(req: AttestRequest, attester: AttesterKey): Promise<AttestOutcome> {
  const { descriptor, accountId, network } = req;
  if (!validateDescriptor(descriptor)) return { ok: false, status: 400, error: 'descriptor malformed', refusal: 'descriptor' };
  if (!checkIpLimit(req.ip, network)) {
    return { ok: false, status: 429, error: `Rate limit: max ${IP_MAX_PER_DAY[network]} verifications per IP per 24h`, refusal: 'rate' };
  }
  const faceMax = FACE_MAX[network];
  // Distance match, never hash (bins flip between sessions).
  const matchedFace = findMatchingFace(descriptor, network);
  const faceCount = matchedFace ? matchedFace.count : 0;
  // F1 (D0): the same key retrying reuses its slot; a new key needs a free one.
  const boundSlot = matchedFace?.bound && Object.hasOwn(matchedFace.bound, accountId) ? matchedFace.bound[accountId] : undefined;
  const slot = boundSlot ?? faceCount;
  if (boundSlot === undefined && faceCount >= faceMax) {
    return { ok: false, status: 429, error: `Face limit reached (${faceCount}/${faceMax} on ${network})`, refusal: 'face-limit' };
  }
  const nid = matchedFace ? (matchedFace.nid ??= randomUUID()) : randomUUID();
  const username = req.username.trim().toLowerCase();
  if (username) {
    const existing = usernameRegistry.get(username);
    if (existing && existing.nid && existing.nid !== nid) return { ok: false, status: 409, error: 'username taken', refusal: 'username' };
  }

  // Every gate passed — commit.
  recordIpVerification(req.ip);
  if (matchedFace) {
    if (boundSlot === undefined) {
      matchedFace.count++;
      matchedFace.bound = { ...matchedFace.bound, [accountId]: slot };
    }
    for (let i = 0; i < 128; i++) matchedFace.descriptor[i] = (matchedFace.descriptor[i]! + descriptor[i]!) / 2;
  } else {
    faceDB().push({ descriptor: Array.from(descriptor), count: 1, network, nid, bound: { [accountId]: 0 } });
  }
  await saveFaceDB();

  const nullifier = req.anchor ?? `${nid}#${slot}`;
  const issuedAt = Date.now();
  const attestation = createAttestation({ network, accountId }, {
    type: req.type, typeVersion: req.typeVersion, claimHash: deriveCommitment(nullifier, accountId),
    issuedAt, expiresAt: issuedAt + MAX_ATTESTATION_TTL_MS,
  }, { pub: attester.pub, priv: attester.priv });
  pendingFaceUses.set(accountId, { nid, username, at: Date.now(), network });   // released if no open block follows
  if (username) { usernameRegistry.set(username, { accountId, nid }); markUsernamesDirty(); }
  recordOperator(accountId);
  const matched = matchedFace ? (boundSlot === undefined ? 'matched' : 'retry') : 'new';
  console.log(`[Attester] ${req.type} acct=${accountId.slice(0, 12)}… face=${slot + 1}/${faceMax} (${matched})`);
  return { ok: true, nullifier, attestation, slot, faceMax, matched };
}
