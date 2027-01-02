/**
 * Issuing a personhood attestation once THIS relay has a descriptor it trusts
 * — one it computed from frames (judge, spot-check) or, on a LOCAL_ONLY +
 * TEST_FACE dev relay only, a synthetic one. One function, so every path runs
 * the same gates in the same order: the per-IP cap, the 1:N "same human?" gate
 * (findMatchingFace, RAW descriptors at MATCH_THRESHOLD), FACE_MAX, the F1
 * slot binding (a slot belongs to the first account key attested for it), and
 * the username-per-human rule. Nothing is committed until all have passed, and
 * nothing is signed until what was committed is on disk.
 */
import { randomUUID } from 'crypto';
import { createAttestation, MAX_ATTESTATION_TTL_MS, PERSONHOOD_SPOTCHECK, type TypedAttestation } from '../src/engine/core/attestation.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { FACE_MAX } from './config.js';
import { FACE_MODEL } from '../src/core/face/sface.js';
import { bindSlot, dropBinding, faceDB, findMatchingFace, freeSlotIndex, markFacesDirty, nearestDistance, restoreSlotMeta, saveFaceDB, slotMeta, validateDescriptor, type FaceEntry } from './face.js';
import { pendingFaceUses } from './face-slots.js';
import { nameKey, usernameRegistry, markUsernamesDirty, saveUsernames } from './usernames.js';
import { isValidRootName } from '../src/engine/core/sub-accounts.js';
import { getGeneration, recordOperator, wipeUnfinished } from './generation.js';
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
  | { ok: false; status: number; error: string; refusal: 'rate' | 'face-limit' | 'username' | 'descriptor' | 'storage' };

/** Faces whose last attestation is still on its way to the disk: a second one meanwhile could not be undone beside it. */
const writing = new Set<FaceEntry>();

export async function attestFace(req: AttestRequest, attester: AttesterKey): Promise<AttestOutcome> {
  const { descriptor, accountId, network } = req;
  if (!validateDescriptor(descriptor)) return { ok: false, status: 400, error: 'descriptor malformed', refusal: 'descriptor' };
  if (!checkIpLimit(req.ip, network)) {
    return { ok: false, status: 429, error: `Rate limit: max ${IP_MAX_PER_DAY[network]} verifications per IP per 24h`, refusal: 'rate' };
  }
  const wiping = () => network === 'testnet' && wipeUnfinished(), generation = getGeneration();
  const reset: AttestOutcome = { ok: false, status: 503, error: 'The check could not be completed - try again later', refusal: 'storage' };
  if (wiping()) return reset;
  const faceMax = FACE_MAX[network];
  // Distance match, never hash (bins flip between sessions).
  const matchedFace = findMatchingFace(descriptor, network);
  if (matchedFace && writing.has(matchedFace)) return reset;
  const nearest = nearestDistance(descriptor, network);   // before this face is stored
  const faceCount = matchedFace ? Object.keys(matchedFace.bound ?? {}).length : 0;
  // F1 (D0): the same key retrying reuses its slot; a new key needs a free one. A slot is
  // free only once no key holds it — a provisional one is given back only when its pair
  // provably never completed (face-slots.ts → releaseUnopenedSlots), never on a clock alone.
  const boundSlot = matchedFace?.bound && Object.hasOwn(matchedFace.bound, accountId) ? matchedFace.bound[accountId] : undefined;
  const slot = boundSlot ?? (matchedFace ? freeSlotIndex(matchedFace) : 0);
  if (boundSlot === undefined && faceCount >= faceMax) {
    const pending = matchedFace ? pendingNote(matchedFace) : '';
    return { ok: false, status: 429, error: `Face limit reached (${faceCount}/${faceMax} on ${network})${pending}`, refusal: 'face-limit' };
  }
  const nid = matchedFace ? (matchedFace.nid ??= randomUUID()) : randomUUID();
  const username = req.username.trim().toLowerCase(), name = nameKey(network, username);
  const existing = username ? usernameRegistry.get(name) : undefined;
  if (username) {
    // A dot marks a person's device (ARCHITECTURE §10.7).
    if (!isValidRootName(username)) return { ok: false, status: 400, error: 'a username is a–z, 0–9 and hyphens', refusal: 'username' };
    if (existing && existing.nid && existing.nid !== nid) return { ok: false, status: 409, error: 'username taken', refusal: 'username' };
  }

  // Every gate passed — commit.
  recordIpVerification(req.ip);
  const issuedAt = Date.now();
  // The checker signs the SECOND half of a pair (it holds the judge's signed receipt): held for good.
  const role = req.type === PERSONHOOD_SPOTCHECK ? 'checker' : 'judge';
  let face: FaceEntry;
  if (matchedFace) {
    // The stored face stays as it was enrolled: moved towards each match, a look-alike would pull it to themselves (S55).
    face = matchedFace;
  } else {
    face = { descriptor: Array.from(descriptor), model: FACE_MODEL, count: 0, network, nid };
    faceDB().push(face);
  }
  // Dated by the attestation it records: the release waits out THIS window (a retry re-dates it).
  const before = face.meta?.[accountId];
  bindSlot(face, accountId, slot, role, issuedAt);
  writing.add(face);
  markFacesDirty();
  // The name is taken here, before the wait: two people asking for it at once must not both get it.
  const claim = { accountId, nid };
  if (username) { usernameRegistry.set(name, claim); markUsernamesDirty(); }
  // Persisted before the attestation leaves: a crash after it must not forget the binding.
  try { await Promise.all([saveFaceDB(), saveUsernames()]); } catch (e) {
    console.error(`[Attester] NOT attested, the face or the name could not be written: ${(e as Error).message}`);
    // Nothing left this relay, and a slot kept for it would be held against this person for good.
    if (boundSlot === undefined) dropBinding(face, accountId, !matchedFace);
    else restoreSlotMeta(face, accountId, before);   // 'checker' is held for good, and nothing was signed as one
    markFacesDirty();
    if (username && usernameRegistry.get(name) === claim) { if (existing) usernameRegistry.set(name, existing); else usernameRegistry.delete(name); markUsernamesDirty(); }
    return reset;
  } finally { writing.delete(face); }
  // A reset came during the wait: this face is gone again, and an attestation for it would be a free one.
  if (wiping() || (network === 'testnet' && getGeneration() !== generation)) return reset;

  const nullifier = req.anchor ?? `${nid}#${slot}`;
  const attestation = createAttestation({ network, accountId }, {
    type: req.type, typeVersion: req.typeVersion, claimHash: deriveCommitment(nullifier, accountId),
    issuedAt, expiresAt: issuedAt + MAX_ATTESTATION_TTL_MS,
  }, { pub: attester.pub, priv: attester.priv });
  pendingFaceUses.set(`${network}:${accountId}`, { nid, username, at: Date.now(), network });   // released if no open block follows
  recordOperator(network, accountId);
  const matched = matchedFace ? (boundSlot === undefined ? 'matched' : 'retry') : 'new';
  console.log(`[Attester] ${req.type} acct=${accountId.slice(0, 12)}… face=${slot + 1}/${faceMax} (${matched}) nearest=${nearest === Infinity ? 'none' : nearest.toFixed(3)}`);
  return { ok: true, nullifier, attestation, slot, faceMax, matched };
}

/** Why a full face may free up: its provisional (judge-only) slots, if any. */
function pendingNote(face: FaceEntry): string {
  const provisional = Object.keys(face.bound ?? {}).filter(a => slotMeta(face, a).role === 'judge' || slotMeta(face, a).role === undefined);
  return provisional.length
    ? ` — ${provisional.length} from an attempt that has not become an account; a slot whose second relay never checked it is freed about ${Math.round(MAX_ATTESTATION_TTL_MS / 60_000) + 1} min after it was judged`
    : '';
}
