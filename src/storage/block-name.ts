import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';
import { create } from 'multiformats/hashes/digest';

/**
 * The app names a block by its CIDv1 (`bafkrei…`, `network/smoke/cid.ts`), the backends here by the bare SHA-256 in hex.
 * Both hold the same 32 bytes, so nothing is lost either way. Exactly one spelling of each is accepted: a second name
 * for one block would be stored, counted and paid for twice.
 */

const bad = (name: unknown): Error => new Error(`not a block name: ${String(name).slice(0, 80)}`);

/** `bafkrei…` → 64 lower-case hex digits. Throws for any other CID version, codec, hash or spelling. */
export function hexOfBlockName(name: string): string {
  let cid: CID | undefined;
  try { cid = CID.parse(name); } catch { /* refused below */ }
  if (cid?.version !== 1 || cid.code !== raw.code || cid.multihash.code !== sha256.code || cid.multihash.size !== 32) throw bad(name);
  const hex = Array.from(cid.multihash.digest, b => b.toString(16).padStart(2, '0')).join('');
  // Encoded afresh: a parsed CID repeats the text it was given, padding included.
  if (blockNameOfHex(hex) !== name) throw bad(name);
  return hex;
}

/** 64 lower-case hex digits → `bafkrei…`. Throws for anything else. */
export function blockNameOfHex(hex: string): string {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex)) throw new Error(`not a block's hash: ${String(hex).slice(0, 80)}`);
  const digest = Uint8Array.from({ length: 32 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
  return CID.createV1(raw.code, create(sha256.code, digest)).toString();
}
