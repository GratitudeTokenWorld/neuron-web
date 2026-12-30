/** The relays a face check may talk to. The judged session itself is network/judge-client.ts (D14). */
import { attesterBases, selectAttesterCandidates } from '../core/attester-candidates';
import { relayHttpBase } from '../network/account-resolver';
import { builtInRelays, OWN_ORIGIN, peerIdFromMultiaddr } from '../network/p2p/relay-info';
import type { NeuronNode } from '../network/node';
import type { KnownRelayRecord } from '../network/p2p/known-relays';

/**
 * Candidate attesters: the BAKED relays plus the same-origin one — never a
 * gossip-learned relay, which is a self-announced address (core/attester-candidates.ts).
 */
export function attesterCandidates(node: Pick<NeuronNode, 'getKnownRelays'>): KnownRelayRecord[] {
  return selectAttesterCandidates(node.getKnownRelays(), builtInRelays(), { peerIdOf: peerIdFromMultiaddr, httpBaseOf: relayHttpBase });
}

/**
 * Bases a judged session, a recovery share or a release proof may go to: the attester set only. A relay's base is its
 * `faceVerifyUrl`, else derived from its address, so a second relay is reachable cross-origin; '' = the origin's own.
 */
export function attesterHttpBases(node: Pick<NeuronNode, 'getKnownRelays'>): string[] {
  return attesterBases(attesterCandidates(node), r => r.faceVerifyUrl || relayHttpBase(r.addr), OWN_ORIGIN);
}
