/**
 * Face rebind (D14; DECISIONS 2026-12-20, S41 (e)): as a person ages away from
 * the face an account was opened with, each attester relay adds the face it
 * just judged live, so recovery keeps matching.
 *
 * Runs only on a descriptor THIS relay computed (judge or checker) in a session
 * whose ticket the ACCOUNT key signed for purpose 'rebind'. The new face must
 * already match the bound one, 1:N, at MATCH_THRESHOLD — so a thief holding the
 * key cannot swap in their own.
 *
 * It ADDS, never replaces: moving the only stored face to one extreme of a
 * person's own range would make their everyday face a new human (a Sybil slot).
 * Bounded at two faces per human, the original and the latest.
 */
import { euclideanDistance, faceForAccount, findMatchingFace, markFacesDirty, saveFaceDB, FACE_MATCH_THRESHOLD, type FaceEntry } from './face.js';

/**
 * One rebind per human in this long. Each may move the latest face by up to
 * MATCH_THRESHOLD, so the spacing is what stops a chain of look-alikes walking it
 * to someone else. ASSUMED (ageing is years, not days); no measurement exists.
 */
export const REBIND_SPACING_MS = 180 * 24 * 60 * 60 * 1000;
/** A second attempt this soon re-does the same rebind (the other relay failed), judged against the faces BEFORE it. */
export const REBIND_RETRY_MS = 24 * 60 * 60 * 1000;

export type RebindGate = { ok: true; face: FaceEntry } | { ok: false; status: 404 | 429; error: string; retryAfterS?: number };

/** May `accountId` rebind here now? Asked at ticket, hello and commit, so nobody sits through a hopeless session. */
export function rebindGate(accountId: string, network: string, now = Date.now()): RebindGate {
  const face = faceForAccount(network, accountId);
  if (!face?.nid) return { ok: false, status: 404, error: 'this relay holds no face for this account' };
  const since = face.recent ? now - face.recent.at : Infinity;
  if (since >= REBIND_RETRY_MS && since < REBIND_SPACING_MS) {
    const retryAfterS = Math.ceil((REBIND_SPACING_MS - since) / 1000);
    return { ok: false, status: 429, error: `the face was updated recently - it can be updated again in ${Math.ceil(retryAfterS / 86_400)} day(s)`, retryAfterS };
  }
  return { ok: true, face };
}

export type RebindOutcome = { ok: true } | { ok: false; error: string; refusal: 'gate' | 'face' | 'storage'; retryAfterS?: number };

/** Add `descriptor` — this relay's own, never a client's — as the latest face of `accountId`'s human. */
export async function rebindFace(o: { accountId: string; network: string; descriptor: number[]; role: string }, now = Date.now()): Promise<RebindOutcome> {
  const gate = rebindGate(o.accountId, o.network, now);
  if (!gate.ok) return { ok: false, error: gate.error, refusal: 'gate', retryAfterS: gate.retryAfterS };
  const { face } = gate;
  const redo = face.recent !== undefined && now - face.recent.at < REBIND_RETRY_MS;
  // On a redo the anchor is the face before this rebind, or a day of retries would be a day of steps.
  const before = redo ? face.recent!.prev : face.recent?.descriptor;
  const anchored = [face.descriptor, ...(before ? [before] : [])].some(a => euclideanDistance(a, o.descriptor) < FACE_MATCH_THRESHOLD);
  if (!anchored || findMatchingFace(o.descriptor, o.network) !== face) {
    console.log(`[Rebind] REFUSED by ${o.role} acct=${o.accountId.slice(0, 12)}…: face does not match this account`);
    return { ok: false, error: 'face does not match this account', refusal: 'face' };
  }
  const was = face.recent;
  const added = face.recent = { descriptor: Array.from(o.descriptor), at: redo ? face.recent!.at : now, ...(before ? { prev: before } : {}) };
  // Before the answer leaves: the device re-seals its keys under this face next.
  markFacesDirty();
  try { await saveFaceDB(); } catch (e) {
    console.error(`[Rebind] NOT added, the face could not be written: ${(e as Error).message}`);
    if (face.recent === added) { if (was) face.recent = was; else delete face.recent; markFacesDirty(); }   // or the next try waits out the spacing
    return { ok: false, error: 'The check could not be completed - try again later', refusal: 'storage' };
  }
  console.log(`[Rebind] ${o.role} added the latest face acct=${o.accountId.slice(0, 12)}…${redo ? ' (redo)' : ''}`);
  return { ok: true };
}
