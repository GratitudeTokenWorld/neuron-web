/** Content addressing and byte helpers for the smoke store — pure, Node-testable. */

import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import * as raw from 'multiformats/codecs/raw';

/** CIDv1 (raw codec, sha2-256) of the stored bytes. */
export async function computeCID(data: Uint8Array): Promise<string> {
  const hash = await sha256.digest(data);
  return CID.createV1(raw.code, hash).toString();
}

/** Do these bytes hash to `cidStr`? False on any error, never a throw. */
export async function verifyCID(cidStr: string, data: Uint8Array): Promise<boolean> {
  try {
    const expected = await computeCID(data);
    return expected === cidStr;
  } catch { return false; }
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.byteLength; }
  return out;
}

/** Did a write fail because the browser, or the disk, has no more room for us? */
export const isDiskFull = (err: unknown): boolean => /quota|no space|ENOSPC/i.test(`${(err as { name?: unknown } | null)?.name} ${smokeErrStr(err)}`);

/** A readable reason from whatever smoke's transport threw (it throws AggregateErrors and plain objects). */
export function smokeErrStr(err: unknown): string {
  if (err instanceof AggregateError) {
    const reasons = (err.errors as unknown[]).map(e => e instanceof Error ? e.message : String(e));
    return `[${reasons.join('; ')}]`;
  }
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try { const s = JSON.stringify(err); return s === '{}' ? String(err) : s; } catch { return String(err); }
}
