import {
  PERSONHOOD_JUDGED, PERSONHOOD_JUDGED_VERSION, PERSONHOOD_SPOTCHECK, PERSONHOOD_SPOTCHECK_VERSION,
  type QuorumPolicy,
} from './attestation.js';
import type { Hex } from './hash.js';

/**
 * Who may vouch for a human at consensus (D0, DECISIONS 2026-12-19): a BAKED,
 * flat set per network and a quorum that is a network constant. Never
 * operator-listed and never read at runtime — nodes with different sets or k
 * disagree on which opens exist, which is a fork (d0-d14 §4.3, §4.4).
 * Changing the set means a new build and, in dev mode, a wipe — only ADDING a key
 * needs none: opens signed under the smaller set stay valid. There are no
 * validity windows (a retired key would stay a mint key inside one, §8 #11).
 *
 * The keys are the three cloudify relays' engine attester keys
 * (`.relay-data/.relay-attester-key.json`, which survives wipes; CLOUD.md →
 * *Baked attester keys*). One key per relay signs for both networks; the
 * network is inside the signature. All three boxes are one failure domain, so
 * 2-of-3 here is 1-of-1 against a custodian adversary (ARCHITECTURE §10.5).
 */

/** k: distinct trusted attesters an open needs. Never below 2 in a build (vite.config.ts → requiredAttesters). */
export const IDENTITY_QUORUM = 2;

const RELAY_1 = '0310958e4029847c97e4f7f3397bf5d6bd68718fd6438e195987773639d2914334'; // 185.104.183.48
const RELAY_2 = '03bbf58ad0c12697ab6608db0c380e6f4b2be7d5bfcdd592b2179a8dbca94483c5'; // 185.104.181.133
const RELAY_3 = '02c952bf04d7f23e3add7afccdda2fe7db4a0944a6468922a399a1185b5dd16851'; // 185.104.181.67

export const BAKED_ATTESTERS: Readonly<Record<string, readonly Hex[]>> = {
  testnet: [RELAY_1, RELAY_2, RELAY_3],
  mainnet: [RELAY_1, RELAY_2, RELAY_3],
};

/**
 * A personhood policy over an explicit set. An unknown network trusts nobody.
 * D14: of the k distinct attesters, exactly the shape the relays produce —
 * one JUDGED the whole session, k − 1 SPOT-CHECKED it — each type with its
 * own minimum, so two judgements, or a judgement plus anything else, never
 * stand in for the independent check (d0-d14 §6, §8 #10). k = 1 (a lone dev
 * relay) needs the judgement only.
 */
export function identityPolicy(network: string, attesters: readonly Hex[], quorum: number): QuorumPolicy {
  return {
    network,
    trustedAttesters: new Set(attesters),
    require: {
      [PERSONHOOD_JUDGED]: { version: PERSONHOOD_JUDGED_VERSION, min: 1 },
      ...(quorum >= 2 ? { [PERSONHOOD_SPOTCHECK]: { version: PERSONHOOD_SPOTCHECK_VERSION, min: quorum - 1 } } : {}),
    },
  };
}

/** The consensus policy every node of `network` applies. */
export function identityPolicyFor(network: string): QuorumPolicy {
  return identityPolicy(network, Object.hasOwn(BAKED_ATTESTERS, network) ? BAKED_ATTESTERS[network]! : [], IDENTITY_QUORUM);
}
