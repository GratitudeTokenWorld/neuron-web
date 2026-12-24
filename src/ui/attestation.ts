/**
 * Which relays a face flow talks to: the attester candidates and their HTTP
 * bases. The judged session itself is network/judge-client.ts (D14).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { attesterBases, selectAttesterCandidates } from '../core/attester-candidates';
import { relayHttpBase } from '../network/account-resolver';
import { bakedBootstrapAddrs, peerIdFromMultiaddr } from '../network/libp2p-network';
import type { KnownRelayRecord } from '../network/p2p/known-relays';
import { node } from './state';

// relayHttpBase lives in network/account-resolver.ts (shared with node.resolveAccount).

/**
 * HTTP base for a relay: its `faceVerifyUrl`, else derived from its multiaddr,
 * so a SECOND relay is reachable cross-origin. '' ⇒ relative (origin relay).
 */
function relayFaceVerifyBase(relay: KnownRelayRecord): string {
  if (relay.faceVerifyUrl) return relay.faceVerifyUrl;
  return relayHttpBase(relay.addr);
}

/**
 * Candidate attesters: the BAKED relays plus the same-origin one — never a
 * gossip-learned relay, which is a self-announced address (core/attester-candidates.ts).
 */
export function attesterCandidates(): KnownRelayRecord[] {
  return selectAttesterCandidates(node.getKnownRelays(), bakedBootstrapAddrs(), {
    peerIdOf: peerIdFromMultiaddr, httpBaseOf: relayHttpBase,
  });
}

/** Bases a judged session, a recovery share or a release proof may go to: the attester set only. */
export function attesterHttpBases(): string[] {
  return attesterBases(attesterCandidates(), relayFaceVerifyBase);
}
