/**
 * Relay face-verification helpers: attester candidates, challenges, attestation.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { attesterBases, selectAttesterCandidates } from '../core/attester-candidates';
import type { TypedAttestation } from '../engine/core/attestation';
import { relayHttpBase } from '../network/account-resolver';
import { devRelayBaseFor } from '../network/dev-relay-proxy';
import { bakedBootstrapAddrs, peerIdFromMultiaddr } from '../network/libp2p-network';
import { addLog } from './log';
import { node } from './state';

interface PendingChallenge {
  challengeId: string;
  type: string;
  signingPub: string;
  /** Base URL for /face-verify/*; empty string = use relative /face-verify (primary relay via Vite proxy) */
  faceVerifyBase: string;
  peerId: string;
}

export function faceVerifyEndpoint(base: string, endpoint: string): string {
  return base ? `${base}/face-verify/${endpoint}` : `/face-verify/${endpoint}`;
}

// relayHttpBase lives in network/account-resolver.ts (shared with node.resolveAccount).

/**
 * Face-verify HTTP base for a relay: its `faceVerifyUrl`, else derived from its
 * multiaddr, so a SECOND relay is reachable cross-origin. '' ⇒ relative (origin relay).
 */
function relayFaceVerifyBase(relay: import('../network/libp2p-network').KnownRelayRecord): string {
  if (relay.faceVerifyUrl) return relay.faceVerifyUrl;
  return relayHttpBase(relay.addr);
}

/**
 * Candidate attesters: the BAKED relays plus the same-origin one — never a
 * gossip-learned relay, which is a self-announced address (core/attester-candidates.ts).
 */
export function attesterCandidates(): import('../network/libp2p-network').KnownRelayRecord[] {
  return withDevRelayBases(selectAttesterCandidates(node.getKnownRelays(), bakedBootstrapAddrs(), {
    peerIdOf: peerIdFromMultiaddr, httpBaseOf: relayHttpBase,
  }));
}

/** Bases a recovery share or release proof may go to: the attester set only. */
export function attesterHttpBases(): string[] {
  return attesterBases(attesterCandidates(), relayFaceVerifyBase);
}

/**
 * ⚠ DEV ONLY, REMOVE BEFORE PRODUCTION (see network/dev-relay-proxy.ts).
 * Point raw-IP attesters at the dev server's same-origin proxy so an HTTPS
 * tunnel is not cut to one attester by mixed content. By peerId; never
 * overrides an announced `faceVerifyUrl`. Inert in a build. ARCHITECTURE.md §10.6.
 */
function withDevRelayBases(
  relays: import('../network/libp2p-network').KnownRelayRecord[],
): import('../network/libp2p-network').KnownRelayRecord[] {
  return relays.map(r => {
    const base = devRelayBaseFor(r.peerId);
    return base && !r.faceVerifyUrl ? { ...r, faceVerifyUrl: base } : r;
  });
}

/**
 * Fill missing `signingPub` by asking each relay's `/relay-info` directly — the
 * ONLY way a signing key is learned: `relays` gossip carries addresses only,
 * since a gossiped key or URL let anyone redirect enrolment (and the raw
 * descriptor) to themselves (SCREENING.md §15).
 */
export async function withAttesterKeys(
  relays: import('../network/libp2p-network').KnownRelayRecord[],
): Promise<import('../network/libp2p-network').KnownRelayRecord[]> {
  return Promise.all(relays.map(async r => {
    if (r.signingPub) return r;
    // The SAME base attestation will use, or a mixed-content block here filters
    // the relay out before it is ever asked.
    const base = relayFaceVerifyBase(r);
    if (!base) return r; // same-origin relay is handled by the /relay-info fallback
    try {
      const res = await fetch(`${base}/relay-info`, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const info = await res.json() as { signingPub?: string };
        if (info.signingPub) return { ...r, signingPub: info.signingPub };
      }
    } catch { /* relay unreachable — leave record as-is */ }
    return r;
  }));
}

/** Up to `n` relays that have a signing key (only those can attest), in random order. */
export function pickRandomRelays(
  relays: import('../network/libp2p-network').KnownRelayRecord[], n: number, random: () => number = Math.random,
) {
  const eligible = relays.filter(r => r.signingPub);
  return eligible.sort(() => random() - 0.5).slice(0, n);
}

/**
 * Which user-facing failure an attester's refusal maps to. A 429 that names the
 * face limit is the per-face account cap; a 409, or any refusal naming a taken
 * username, is the username. Everything else is a generic refusal (undefined).
 */
export function classifyAttesterRejection(
  status: number, error: unknown,
): { faceLimitError?: string; usernameTakenError?: string } {
  const text = String(error);
  const out: { faceLimitError?: string; usernameTakenError?: string } = {};
  if (status === 429 && /face limit/i.test(text)) out.faceLimitError = text;
  if (status === 409 || /username taken/i.test(text)) out.usernameTakenError = text;
  return out;
}

/**
 * Attestation step 1 — get challenge IDs BEFORE face capture; falls back to the
 * same-origin /face-verify when no relay with a signing key is known yet.
 */
export async function getRelayChallenges(
  relays: import('../network/libp2p-network').KnownRelayRecord[],
): Promise<PendingChallenge[]> {
  // If no known relays have a signingPub, fall back to the primary relay via /relay-info
  let targets = [...relays];
  if (targets.length === 0) {
    try {
      const infoRes = await fetch('/relay-info', { signal: AbortSignal.timeout(4000) });
      if (infoRes.ok) {
        const info = await infoRes.json() as { signingPub?: string };
        if (info.signingPub) {
          targets = [{ addr: '', peerId: 'primary', lastSeen: 0, failCount: 0, announcerPub: '', signingPub: info.signingPub, faceVerifyUrl: '' }];
        }
      }
    } catch { /* relay not reachable */ }
  }
  const results: PendingChallenge[] = [];
  for (const relay of targets) {
    const base = relayFaceVerifyBase(relay);
    try {
      const res = await fetch(faceVerifyEndpoint(base, 'challenge'), {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': node.ledger.network }, body: '{}',
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: res.status })) as { error: unknown };
        addLog(`Relay challenge rejected (${res.status}): ${body.error}`, 'error');
        continue;
      }
      const { challengeId, type } = await res.json() as { challengeId: string; type: string };
      results.push({ challengeId, type, signingPub: relay.signingPub!, faceVerifyBase: base, peerId: relay.peerId });
    } catch { /* relay unreachable */ }
  }
  return results;
}

/** Attestation step 2 — after capture, send descriptor + accountId; collect attestations + the nullifier. */
export async function collectAttestation(
  challenges: PendingChallenge[],
  descriptor: number[],
  faceMapHash: string,
  accountId: string,
  username: string,
  onStatus: (msg: string) => void,
): Promise<{ nullifier?: string; attestations: TypedAttestation[]; faceLimitError?: string; usernameTakenError?: string }> {
  const attestations: TypedAttestation[] = [];
  const seen = new Set<string>();
  let nullifier: string | undefined;
  let faceLimitError: string | undefined;
  let usernameTakenError: string | undefined;
  for (const ch of challenges) {
    try {
      const res = await fetch(faceVerifyEndpoint(ch.faceVerifyBase, 'verify'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-network': node.ledger.network },
        // `nullifier`: attester #1's nullifier is the ANCHOR — forward it so later
        // attesters countersign the SAME commitment. Without this each attester signs
        // over its own nid and the engine sees k different commitments ⇒ quorum 1/k.
        body: JSON.stringify({ descriptor, faceMapHash, accountId, username, challengeId: ch.challengeId, nullifier }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.status })) as { error: unknown };
        const why = classifyAttesterRejection(res.status, err.error);
        if (why.faceLimitError) faceLimitError = why.faceLimitError;
        if (why.usernameTakenError) usernameTakenError = why.usernameTakenError;
        // Also to the app log + console: the status line is transient and a
        // rejection reason ("challenge expired", "faceMapHash does not match")
        // is the only thing that explains an otherwise silent HTTP 400.
        addLog(`FaceID: attester ${ch.peerId.slice(0, 8)} rejected (${res.status}): ${err.error}`, 'error');
        console.warn(`[face] attester ${ch.peerId.slice(0, 8)} rejected ${res.status}:`, err.error);
        onStatus(`Attester ${ch.peerId.slice(0, 8)} rejected: ${err.error}`);
        continue;
      }
      const data = await res.json() as { nullifier?: string; attestation?: TypedAttestation };
      if (!data.attestation || seen.has(data.attestation.attesterPub)) continue;
      seen.add(data.attestation.attesterPub);
      nullifier = nullifier ?? data.nullifier;  // first attester's nullifier is the anchor (forwarded to the rest)
      attestations.push(data.attestation);
      onStatus(`Attester ${ch.peerId.slice(0, 8)} attested ✓ (${attestations.length}/${challenges.length})`);
    } catch (e) {
      onStatus(`Attester ${ch.peerId.slice(0, 8)}: ${(e as Error).message}`);
    }
  }
  return { nullifier, attestations, faceLimitError, usernameTakenError };
}
