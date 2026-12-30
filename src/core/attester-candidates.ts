/**
 * Which relays may receive a raw face descriptor or a recovery share.
 *
 * Only the relays BAKED into this build, plus the same-origin relay (the origin
 * that served this code, already trusted with everything). A gossip-learned
 * relay is a self-announced ADDRESS: accepting it as an attester would hand an
 * attacker the biometric, and announcing two would hand them a Shamir 2-of-n
 * quorum of recovery shares (SCREENING.md §15, S13). Discovered relays stay
 * usable for archive queries, whose answers are verified; attestation is not.
 *
 * Baked records are rebuilt from the baked address, never taken from the known
 * table: a gossiped record can carry a baked peerId on an attacker's address,
 * and the HTTP base is derived from the address.
 */

export interface RelayLike {
  addr: string;
  peerId: string;
  lastSeen: number;
  failCount: number;
  announcerPub: string;
  signingPub?: string;
  faceVerifyUrl?: string;
}

export interface CandidateDeps {
  peerIdOf(addr: string): string;
  /** '' means the relay is served from this page's origin. */
  httpBaseOf(addr: string): string;
}

export function selectAttesterCandidates(
  known: readonly RelayLike[],
  bakedAddrs: readonly string[],
  deps: CandidateDeps,
): RelayLike[] {
  const out: RelayLike[] = [];
  const seen = new Set<string>();
  for (const r of known) {
    if (!r.addr || deps.httpBaseOf(r.addr) !== '') continue;
    // Reached by relative path. A stored faceVerifyUrl is dropped: records
    // persisted before SCREENING.md §15 may hold a gossiped one.
    out.push({ ...r, faceVerifyUrl: undefined });
    if (r.peerId) seen.add(r.peerId);
  }
  for (const addr of bakedAddrs) {
    const peerId = deps.peerIdOf(addr);
    if (!peerId || seen.has(peerId)) continue;
    seen.add(peerId);
    out.push({ addr, peerId, lastSeen: 0, failCount: 0, announcerPub: '' });
  }
  return out;
}

/** HTTP bases for share storage/release: this page's own relay first (`own`, empty where no relay serves the page), then each candidate once. */
export function attesterBases(candidates: readonly RelayLike[], baseOf: (r: RelayLike) => string, own: readonly string[] = ['']): string[] {
  return [...new Set([...own, ...candidates.map(baseOf)])];
}
