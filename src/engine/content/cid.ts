import { hashHex, type Hex } from '../core/hash.js';

/** A CID is the SHA-256 of the bytes: dedup-able and self-verifying. */
export type Cid = Hex;

export function cidOf(bytes: Uint8Array): Cid {
  return hashHex(bytes);
}

export function verifyCid(cid: Cid, bytes: Uint8Array): boolean {
  return cidOf(bytes) === cid;
}
