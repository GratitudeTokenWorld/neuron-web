/**
 * Deploy probes only: a real, relay-attested identity for a throwaway account.
 * Since D0 an archive admits an open only with k = 2 attestations from the
 * baked attesters, bound to the account key and network, so a probe can no
 * longer publish a self-made open. It asks each relay to attest a random
 * synthetic descriptor, exactly as the TEST_FACE dev path does.
 *
 * Cost per run, per relay: one face-DB entry (no remover — dev data, gone only
 * with the relay's data dir) and one of the per-IP daily attestations (24 on testnet).
 */
import { generateKeyPair, type KeyPair } from '../src/engine/core/keys.js';
import type { TypedAttestation } from '../src/engine/core/attestation.js';
import { computeFaceMapHash } from '../relay/face.js';

export async function liveIdentity(httpBases: readonly string[]): Promise<{
  keys: KeyPair; nullifier: string; attestations: TypedAttestation[]; timestamp: number;
}> {
  const keys = generateKeyPair();
  const descriptor = Array.from({ length: 128 }, () => Math.random() - 0.5);
  const faceMapHash = await computeFaceMapHash(descriptor);
  const headers = { 'Content-Type': 'application/json', 'x-network': 'testnet' };
  let nullifier: string | undefined;
  const attestations: TypedAttestation[] = [];
  for (const base of httpBases) {
    const ch = await fetch(`${base}/face-verify/challenge`, { method: 'POST', headers, body: '{}' });
    if (!ch.ok) throw new Error(`${base} challenge: ${ch.status} ${await ch.text()}`);
    const { challengeId } = await ch.json() as { challengeId: string };
    // The first relay's nullifier is the anchor the others countersign (one commitment).
    const res = await fetch(`${base}/face-verify/verify`, {
      method: 'POST', headers,
      body: JSON.stringify({ descriptor, faceMapHash, accountId: keys.pub, username: '', challengeId, nullifier }),
    });
    if (!res.ok) throw new Error(`${base} verify: ${res.status} ${await res.text()}`);
    const data = await res.json() as { nullifier: string; attestation: TypedAttestation };
    nullifier ??= data.nullifier;
    attestations.push(data.attestation);
  }
  const timestamp = Math.max(...attestations.map(a => a.issuedAt));
  return { keys, nullifier: nullifier!, attestations, timestamp };
}
