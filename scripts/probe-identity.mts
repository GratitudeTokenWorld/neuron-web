/**
 * Deploy probes only: a real, relay-attested identity for a throwaway account.
 * Since D0 an archive admits an open only with k = 2 attestations from the
 * baked attesters, bound to the account key and network; since D14 a relay
 * attests only a camera session it judged itself. So the probe asks each box
 * over ssh to sign with its own attester key (scripts/probe-attest.mts) —
 * relay 1 as judge, the rest as spot-checkers — which only the operator can do.
 *
 * Needs the ops key: PROBE_SSH_KEY (default ~/.ssh/neuron-ops). Costs nothing
 * a person needs: no face-DB entry, no per-IP attestation.
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { generateKeyPair, type KeyPair } from '../src/engine/core/keys.js';
import { PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK, type TypedAttestation } from '../src/engine/core/attestation.js';
import { deriveCommitment } from '../src/engine/core/identity.js';

const SSH_KEY = process.env.PROBE_SSH_KEY || join(homedir(), '.ssh', 'neuron-ops');

/** `boxes`: ssh targets (`ubuntu@<ip>`) of the attester relays, the judge first. */
export async function liveIdentity(boxes: readonly string[], network = 'testnet'): Promise<{
  keys: KeyPair; nullifier: string; attestations: TypedAttestation[]; timestamp: number;
}> {
  const keys = generateKeyPair();
  const nullifier = `probe-${randomBytes(8).toString('hex')}#0`;
  const claim = deriveCommitment(nullifier, keys.pub);
  const attestations = boxes.map((box, i) => {
    const type = i === 0 ? PERSONHOOD_JUDGED : PERSONHOOD_SPOTCHECK;
    const out = execFileSync('ssh', ['-i', SSH_KEY, '-o', 'BatchMode=yes', box,
      `cd ~/neuron-web && . ~/.relay-env && npx tsx scripts/probe-attest.mts ${network} ${keys.pub} ${claim} ${type}`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    const line = out.trim().split('\n').pop() ?? '';
    return JSON.parse(line) as TypedAttestation;
  });
  const timestamp = Math.max(...attestations.map(a => a.issuedAt));
  return { keys, nullifier, attestations, timestamp };
}
