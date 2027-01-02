/**
 * The persistent face DB and the relay's "same human?" gate (findMatchingFace,
 * on RAW descriptors — ARCHITECTURE.md §10.6). Owns `faceDescriptorDB`.
 */

import { promises as fs } from 'fs';
import { FACE_DB_FILE } from './config.js';
import { durableSaver, readStoredList } from './persist.js';
import { MATCH_THRESHOLD } from '../src/core/face/matching.js';
import { DESCRIPTOR_LENGTH, FACE_MODEL } from '../src/core/face/sface.js';

/**
 * "Same face" on RAW descriptors. IS the client's MATCH_THRESHOLD (one owner,
 * src/core/face/matching.ts — pure), so the two gates cannot drift (ARCHITECTURE.md §10.6).
 */
export const FACE_MATCH_THRESHOLD = MATCH_THRESHOLD;

/**
 * Persistent face DB: { descriptor: number[], model, count, network, nid, bound }, matched
 * by distance (findMatchingFace). Never by hash: descriptors shift between
 * sessions, so the same face hashes differently.
 */
export interface FaceEntry {
  descriptor: number[];
  /** The model that made this entry's faces (FACE_MODEL): two models' numbers have no distance. */
  model: string;
  /** Slots held = the keys of `bound` (kept equal by bindSlot/unbindSlot; a wipe zeroes both). */
  count: number;
  network: string;
  nid?: string;
  /** accountId → slot: the key each slot was first attested for (≤ FACE_MAX entries). */
  bound?: Record<string, number>;
  /**
   * accountId → how its binding was earned (face-slots.ts → releaseUnopenedSlots). Absent on a
   * binding written before 2026-12-20: treated as unknown role, dated at load.
   */
  meta?: Record<string, SlotMeta>;
  /** When this face last gave a slot back — at most one per FACE_RELEASE_SPACING_MS. */
  releasedAt?: number;
  /** The last few keys whose slot was given back: an open for one later is a peer's lie (face-slots.ts). */
  released?: string[];
  /**
   * The latest face this relay judged live for this human (face-rebind.ts), beside `descriptor`, never instead of
   * it. `prev`: the latest one before it, kept so a redo is measured against it.
   */
  recent?: { descriptor: number[]; at: number; prev?: number[] };
}

/**
 * `judge`: this relay issued only the judged half — provisional until the checker says it never
 * completed the pair. `checker`: this relay signed a spotcheck, which with two signatures needed completes the pair; with
 * more it is provisional too. `complete`: a usable set exists (the peers say so, or the open is archived) — held for good: T5 bounds the window, not when
 * an open is published (ARCHITECTURE.md §10.2).
 */
export interface SlotMeta { at: number; role: 'judge' | 'checker' | 'complete' }

let faceDescriptorDB: FaceEntry[] = [];
const saver = durableSaver(FACE_DB_FILE, () => JSON.stringify(faceDescriptorDB));
/** When the DB was loaded: the conservative date of a binding with no `meta` (all were issued before). */
let loadedAt = Date.now();

/** `${network}:${accountId}` → its face: every binding, and the bindings that may still be given back. */
const boundIndex = new Map<string, FaceEntry>();
const provisionalIndex = new Map<string, FaceEntry>();
const releasedIndex = new Map<string, FaceEntry>();
const ikey = (network: string, accountId: string) => `${network}:${accountId}`;

/** The live DB. Mutating an entry in place is how slots are spent and released. */
export function faceDB(): FaceEntry[] { return faceDescriptorDB; }

/** Replace the DB wholesale (tests; loadFaceDB). */
export function setFaceDB(entries: FaceEntry[], now = Date.now()) { faceDescriptorDB = entries; loadedAt = now; reindexFaceDB(); }

/** Rebuild the account indexes — after the DB is replaced or a wipe rewrote its bindings. */
export function reindexFaceDB() {
  boundIndex.clear(); provisionalIndex.clear(); releasedIndex.clear();
  for (const e of faceDescriptorDB) {
    for (const acct of Object.keys(e.bound ?? {})) {
      boundIndex.set(ikey(e.network, acct), e);
      if (isProvisional(slotMeta(e, acct))) provisionalIndex.set(ikey(e.network, acct), e);
    }
    for (const acct of e.released ?? []) releasedIndex.set(ikey(e.network, acct), e);
  }
}

/** A binding's meta; one written before meta existed is unknown-role, dated at load. */
export function slotMeta(e: FaceEntry, accountId: string): { at: number; role?: SlotMeta['role'] } {
  return e.meta?.[accountId] ?? { at: loadedAt };
}
const isProvisional = (m: { role?: SlotMeta['role'] }) => m.role !== 'complete';

export function faceForAccount(network: string, accountId: string): FaceEntry | undefined { return boundIndex.get(ikey(network, accountId)); }
export function releasedFaceForAccount(network: string, accountId: string): FaceEntry | undefined { return releasedIndex.get(ikey(network, accountId)); }
/** The bindings that may still be given back: `[accountId, face]`. A checker's only where an open needs more than two signatures (`quorum`). */
export function provisionalBindings(quorum = (_network: string) => 2): [string, FaceEntry][] {
  return [...provisionalIndex].map(([k, e]): [string, FaceEntry] => [k.slice(e.network.length + 1), e])
    .filter(([acct, e]) => slotMeta(e, acct).role !== 'checker' || quorum(e.network) > 2);
}

/** The lowest slot index no key holds: a released slot's index (and nullifier `nid#i`) is reused. */
export function freeSlotIndex(e: FaceEntry): number {
  const used = new Set(Object.values(e.bound ?? {}));
  let i = 0;
  while (used.has(i)) i++;
  return i;
}

/**
 * Bind (or re-date) `accountId` on `e`. A role only moves towards held-for-good:
 * a judge re-attest never demotes a checker or complete binding.
 */
export function bindSlot(e: FaceEntry, accountId: string, slot: number, role: 'judge' | 'checker' | 'complete', at: number, keepReleased = false) {
  e.bound = { ...e.bound, [accountId]: slot };
  const prev = e.meta?.[accountId];
  const kept = prev && prev.role !== 'judge' ? prev.role : role;
  e.meta = { ...e.meta, [accountId]: { at: Math.max(at, prev?.at ?? 0), role: kept } };
  e.count = Object.keys(e.bound).length;
  boundIndex.set(ikey(e.network, accountId), e);
  if (isProvisional(e.meta[accountId]!)) provisionalIndex.set(ikey(e.network, accountId), e);
  else provisionalIndex.delete(ikey(e.network, accountId));
  if (keepReleased) return;
  if (e.released?.includes(accountId)) e.released = e.released.filter(a => a !== accountId);
  releasedIndex.delete(ikey(e.network, accountId));
}

/** Held for good from now on (a usable pair exists, or the open is archived). */
export function markSlotComplete(e: FaceEntry, accountId: string) {
  if (!e.bound || !Object.hasOwn(e.bound, accountId)) return;
  e.meta = { ...e.meta, [accountId]: { at: slotMeta(e, accountId).at, role: 'complete' } };
  provisionalIndex.delete(ikey(e.network, accountId));
}

/** Keys remembered per face after their slot was given back. */
export const RELEASED_KEPT = 8;

/** Undo a binding nothing was signed for; `created`: its face was stored for it, and goes with it unless another key holds it by now. */
/** Undo of a bindSlot on a slot this key already held (attest.ts, a write that failed). */
export function restoreSlotMeta(e: FaceEntry, accountId: string, before: SlotMeta | undefined) {
  if (!e.bound || !Object.hasOwn(e.bound, accountId)) return;   // given back or wiped meanwhile
  const { [accountId]: _now, ...rest } = e.meta ?? {};
  e.meta = before ? { ...rest, [accountId]: before } : rest;
  if (isProvisional(slotMeta(e, accountId))) provisionalIndex.set(ikey(e.network, accountId), e);
}
export function dropBinding(e: FaceEntry, accountId: string, created: boolean) {
  takeBinding(e, accountId);
  const i = created && e.count === 0 ? faceDescriptorDB.indexOf(e) : -1;
  if (i >= 0) faceDescriptorDB.splice(i, 1);
}

function takeBinding(e: FaceEntry, accountId: string) {
  const { [accountId]: _slot, ...rest } = e.bound ?? {};
  e.bound = rest;
  if (e.meta) { const { [accountId]: _m, ...m } = e.meta; e.meta = m; }
  e.count = Object.keys(rest).length;
  boundIndex.delete(ikey(e.network, accountId));
  provisionalIndex.delete(ikey(e.network, accountId));
}

/** Give `accountId`'s slot back (face-slots.ts decides when). */
export function unbindSlot(e: FaceEntry, accountId: string, now: number) {
  if (!e.bound || !Object.hasOwn(e.bound, accountId)) return;
  takeBinding(e, accountId);
  e.releasedAt = now;
  const kept = [...(e.released ?? []), accountId];
  for (const old of kept.splice(0, Math.max(0, kept.length - RELEASED_KEPT))) releasedIndex.delete(ikey(e.network, old));
  e.released = kept;
  releasedIndex.set(ikey(e.network, accountId), e);
}

export async function loadFaceDB() {
  const entries = await readStoredList<FaceEntry>(FACE_DB_FILE);
  // Refused, never skipped: an entry this relay cannot compare is a person who could enrol again (and, dropped, a face
  // erased by an update — DECISIONS 2026-12-24). A model change must run both models: ARCHITECTURE.md §10.6.
  const other = entries.find(e => e.model !== FACE_MODEL);
  if (other) throw new Error(`${FACE_DB_FILE} holds faces of model ${other.model ?? 'unknown'}; this relay runs only ${FACE_MODEL}. Nothing was changed. Run a version that has both, or reset the test network`);
  setFaceDB(entries);
  console.log(`[FaceVerify] Loaded face DB: ${faceDescriptorDB.length} enrolled face(s)`);
}

/**
 * Forget every face of the test network — a network reset only (generation.ts), never an update
 * (DECISIONS 2026-12-24). The `.bak` goes too: it still holds them.
 */
export async function eraseFaces(network: string) {
  setFaceDB(faceDescriptorDB.filter(e => e.network !== network));
  saver.mark();
  await saver.save();
  await fs.rm(`${FACE_DB_FILE}.bak`, { force: true });
}

/** After every change of an entry. */
export function markFacesDirty(): void { saver.mark(); }
/** On disk when it resolves; rejects when it is not, and then nothing that rests on it may be signed. */
export const saveFaceDB = (): Promise<void> => saver.save();

export function euclideanDistance(a: number[], b: number[]) {
  let sum = 0;
  for (let i = 0; i < DESCRIPTOR_LENGTH; i++) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt(sum);
}

/**
 * The closest stored human within FACE_MATCH_THRESHOLD (raw descriptors), or null for a new one. A rebound human is
 * matched on either face, so a rebind can only widen who is recognised, never free a second slot.
 */
/** Distance to a human's nearest stored face: the original, or the latest (face-rebind.ts). */
const entryDistance = (descriptor: number[], entry: FaceEntry) =>
  Math.min(euclideanDistance(descriptor, entry.descriptor), entry.recent ? euclideanDistance(descriptor, entry.recent.descriptor) : Infinity);

/**
 * 1:1 — is this the human `nid`? For a claim to be ONE known person (recovery).
 * Never answer that with findMatchingFace: a look-alike stored nearer refuses the owner (S56).
 */
export function matchesHuman(descriptor: number[], nid: string, network: string): boolean {
  return humanDistance(descriptor, nid, network) < FACE_MATCH_THRESHOLD;
}

/** The number matchesHuman decides on (Infinity: no such human). Logged, never sent to a client: the gate is set from it. */
export function humanDistance(descriptor: number[], nid: string, network: string): number {
  return Math.min(Infinity, ...faceDescriptorDB.filter(e => e.nid === nid && e.network === network).map(e => entryDistance(descriptor, e)));
}

/** Distance to the nearest stored face of anyone (Infinity: none stored). For the log only; no name goes with it. */
export function nearestDistance(descriptor: number[], network: string): number {
  let best = Infinity;
  for (const e of faceDescriptorDB) if (e.network === network) best = Math.min(best, entryDistance(descriptor, e));
  return best;
}

export function findMatchingFace(descriptor: number[], network: string) {
  let best: FaceEntry | null = null;
  let bestDist = Infinity;
  for (const entry of faceDescriptorDB) {
    if (entry.network !== network) continue;
    const d = entryDistance(descriptor, entry);
    if (d < FACE_MATCH_THRESHOLD && d < bestDist) {
      bestDist = d;
      best = entry;
    }
  }
  return best;
}

export function validateDescriptor(descriptor: unknown): descriptor is number[] {
  return Array.isArray(descriptor) &&
    descriptor.length === DESCRIPTOR_LENGTH &&
    descriptor.every(v => typeof v === 'number' && Number.isFinite(v) && v > -2.0 && v < 2.0);
}

export async function computeFaceMapHash(descriptor: number[]) {
  // Must match the client's hashDescriptor(quantizeDescriptor()), QUANT_BIN 0.1
  // (src/core/face/face-crypto.ts, src/core/face/matching.ts).
  const quantized = descriptor.map(v => Math.round(v / 0.1) * 0.1);
  const str = quantized.map(v => v.toFixed(4)).join(',');
  const encoded = new TextEncoder().encode(str);
  const buf = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
