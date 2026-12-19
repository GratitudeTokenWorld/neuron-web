import { PERSONHOOD, PERSONHOOD_VERSION, type QuorumPolicy } from './attestation.js';
import type { Hex } from './hash.js';

/**
 * Who may vouch for a human at consensus (D0, DECISIONS 2026-12-19): a BAKED,
 * flat set per network and a quorum that is a network constant. Never
 * operator-listed and never read at runtime — nodes with different sets or k
 * disagree on which opens exist, which is a fork (d0-d14 §4.3, §4.4).
 * Changing the set means a new build and, in dev mode, a wipe; there are no
 * validity windows (a retired key would stay a mint key inside one, §8 #11).
 *
 * The keys are the two cloudify relays' engine attester keys
 * (`.relay-data/.relay-attester-key.json`, which survives wipes; CLOUD.md →
 * *Baked attester keys*). One key per relay signs for both networks; the
 * network is inside the signature. Both boxes are one failure domain, so
 * 2-of-2 here is 1-of-1 against a custodian adversary (ARCHITECTURE §10.5).
 */

/** k: distinct trusted attesters an open needs. Never below 2 in a build (vite.config.ts → requiredAttesters). */
export const IDENTITY_QUORUM = 2;

const RELAY_1 = '02f5f79ebd5ffe49c625f2b2e74afbb0d9c9dc1e26f1da0aa1ed55b801f85b66c2'; // 185.104.183.95
const RELAY_2 = '0387dc38c67530cdce5178a8950421a7477659dc89cbea5dfe7520b6b5cf8b84a2'; // 185.104.183.196

export const BAKED_ATTESTERS: Readonly<Record<string, readonly Hex[]>> = {
  testnet: [RELAY_1, RELAY_2],
  mainnet: [RELAY_1, RELAY_2],
};

/** A personhood policy over an explicit set. An unknown network trusts nobody. */
export function identityPolicy(network: string, attesters: readonly Hex[], quorum: number): QuorumPolicy {
  return {
    network,
    trustedAttesters: new Set(attesters),
    require: { [PERSONHOOD]: { version: PERSONHOOD_VERSION, min: quorum } },
  };
}

/** The consensus policy every node of `network` applies. */
export function identityPolicyFor(network: string): QuorumPolicy {
  return identityPolicy(network, Object.hasOwn(BAKED_ATTESTERS, network) ? BAKED_ATTESTERS[network]! : [], IDENTITY_QUORUM);
}
