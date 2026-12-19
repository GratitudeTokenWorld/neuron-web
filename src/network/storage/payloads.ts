/**
 * The strings cache, replace and delete requests are signed over — one builder
 * for signer and verifier (SCREENING.md §3). Signing itself is storage-signing.ts.
 *
 * Every CID a request makes a node take in or destroy is signed: the additional
 * CIDs once rode outside the signature, so a captured request could be made to
 * cache, or delete, anything an attacker listed. CIDs contain no ',' or ':'.
 */

import { STREAM_CHUNK_SIZE } from '../smoke/manifest';

/**
 * Largest file one request may name whole (decided 2026-12-19). The upload path
 * holds the file in one Uint8Array (SmokeStore.storeWithMeta), which browsers
 * cap at a few GiB, so today's real ceiling is lower.
 */
export const MAX_REQUEST_FILE_BYTES = 16 * 1024 ** 3;

/**
 * CIDs one request may name: the file's chunks plus its root (2,049) — decided
 * by Lucian 2026-12-19 (DECISIONS.md).
 * Far under MAX_WITHDRAWAL_RECORDS, and every CID costs the holder a lookup.
 */
export const MAX_REQUEST_CIDS = MAX_REQUEST_FILE_BYTES / STREAM_CHUNK_SIZE + 1;

/** `cids` = [primary, ...additionalCids]. */
export const cachePayload = (cids: readonly string[], uploaderPub: string, timestamp: number): string =>
  `cache:${cids.join(',')}:${uploaderPub}:${timestamp}`;

/** `oldCids` / `newCids` = [primary, ...additional] of each version. */
export const replacePayload = (oldCids: readonly string[], newCids: readonly string[], ownerPub: string, timestamp: number): string =>
  `replace:${oldCids.join(',')}:${newCids.join(',')}:${ownerPub}:${timestamp}`;

export const deletePayload = (cids: readonly string[], ownerPub: string, timestamp: number): string =>
  `delete:${cids.join(',')}:${ownerPub}:${timestamp}`;

/**
 * [primary, ...additional] off the wire, or undefined when malformed or longer
 * than MAX_REQUEST_CIDS — a non-string entry would be coerced into the signed
 * string and then handed to the store as something else.
 */
export function requestCids(primary: unknown, additional: unknown): string[] | undefined {
  if (typeof primary !== 'string' || !primary) return undefined;
  if (additional === undefined || additional === null) return [primary];
  if (!Array.isArray(additional) || additional.length >= MAX_REQUEST_CIDS) return undefined;
  if (!additional.every(c => typeof c === 'string' && c)) return undefined;
  return [primary, ...additional as string[]];
}
