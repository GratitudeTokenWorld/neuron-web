/**
 * Deploy probes only — RUN ON A RELAY BOX, never locally: one personhood
 * attestation for a throwaway probe account, signed with this box's own
 * attester key. Since D14 a relay attests only a camera session it judged
 * (relay/judge/), so a probe cannot ask for one over HTTP; the operator, who
 * holds the key anyway, signs it here instead. Prints ONE line — the
 * attestation JSON — and never the key.
 *
 *   npx tsx scripts/probe-attest.mts <network> <accountId> <claimHash> <type>
 *
 * Called over ssh by scripts/probe-identity.mts. No face-DB entry, no IP cap:
 * the probe consumes nothing a person needs.
 */
import { loadOrCreateAttesterKey } from '../relay/identity-keys.js';
import { ATTESTER_KEY_FILE } from '../relay/config.js';
import { existsSync } from 'node:fs';
import { createAttestation, MAX_ATTESTATION_TTL_MS, PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK } from '../src/engine/core/attestation.js';

const [network, accountId, claimHash, type] = process.argv.slice(2);
if (!network || !/^0[23][0-9a-f]{64}$/.test(accountId ?? '') || !/^[0-9a-f]{64}$/.test(claimHash ?? '')
  || (type !== PERSONHOOD_JUDGED && type !== PERSONHOOD_SPOTCHECK)) {
  console.error('usage: probe-attest.mts <network> <accountId> <claimHash> <personhood-judged|personhood-spotcheck>');
  process.exit(2);
}
// Never mint a fresh key here: a probe signed by an unknown key proves nothing.
if (!existsSync(ATTESTER_KEY_FILE)) { console.error('no attester key on this box'); process.exit(1); }
const key = await loadOrCreateAttesterKey();
const issuedAt = Date.now();
const att = createAttestation({ network, accountId: accountId! }, {
  type, typeVersion: 1, claimHash: claimHash!, issuedAt, expiresAt: issuedAt + MAX_ATTESTATION_TTL_MS,
}, key);
console.log(JSON.stringify(att));
