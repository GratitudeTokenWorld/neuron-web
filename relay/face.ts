/**
 * The persistent face DB and the relay's "same human?" gate (findMatchingFace,
 * on RAW descriptors — ARCHITECTURE.md §10.6). Owns `faceDescriptorDB`.
 */

import { promises as fs } from 'fs';
import { FACE_DB_FILE } from './config.js';
import { atomicWrite } from './persist.js';
import { MATCH_THRESHOLD } from '../src/core/face/matching.js';

/**
 * "Same face" on RAW descriptors. IS the client's MATCH_THRESHOLD (one owner,
 * src/core/face/matching.ts — pure), so the two gates cannot drift (ARCHITECTURE.md §10.6).
 */
export const FACE_MATCH_THRESHOLD = MATCH_THRESHOLD;

/**
 * Persistent face DB: { descriptor: number[128], count, network, nid, bound }, matched
 * by distance (findMatchingFace). Never by hash: descriptors shift between
 * sessions, so the same face hashes differently.
 */
export interface FaceEntry {
  descriptor: number[];
  /** Slots spent. Never released (F1, D0): only a wipe zeroes it. */
  count: number;
  network: string;
  nid?: string;
  /** accountId → slot: the key each slot was first attested for (≤ FACE_MAX entries). */
  bound?: Record<string, number>;
}
let faceDescriptorDB: FaceEntry[] = [];

/** The live DB. Mutating an entry in place is how slots are spent and released. */
export function faceDB(): FaceEntry[] { return faceDescriptorDB; }

/** Replace the DB wholesale (tests; loadFaceDB). */
export function setFaceDB(entries: FaceEntry[]) { faceDescriptorDB = entries; }

export async function loadFaceDB() {
  try {
    faceDescriptorDB = JSON.parse(await fs.readFile(FACE_DB_FILE, 'utf8'));
    console.log(`[FaceVerify] Loaded face DB: ${faceDescriptorDB.length} enrolled face(s)`);
  } catch { faceDescriptorDB = []; }
}

export async function saveFaceDB() {
  await atomicWrite(FACE_DB_FILE, JSON.stringify(faceDescriptorDB));
}

export function euclideanDistance(a: number[], b: number[]) {
  let sum = 0;
  for (let i = 0; i < 128; i++) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt(sum);
}

/** The closest stored face within FACE_MATCH_THRESHOLD (raw descriptors), or null for a new face. */
export function findMatchingFace(descriptor: number[], network: string) {
  let best: FaceEntry | null = null;
  let bestDist = Infinity;
  for (const entry of faceDescriptorDB) {
    if (entry.network !== network) continue;
    const d = euclideanDistance(descriptor, entry.descriptor);
    if (d < FACE_MATCH_THRESHOLD && d < bestDist) {
      bestDist = d;
      best = entry;
    }
  }
  return best;
}

export function validateDescriptor(descriptor: unknown): descriptor is number[] {
  return Array.isArray(descriptor) &&
    descriptor.length === 128 &&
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
