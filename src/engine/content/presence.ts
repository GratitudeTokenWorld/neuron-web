/**
 * Where a provider can be reached: a signed OFF-chain beacon. An address is
 * ephemeral, so putting it on the chain was clock-driven growth to distribute
 * a string that changes.
 *
 * - **Not evidence of custody** — a provider holding nothing says "reachable"
 *   too. Custody is observed service (`custody-sampling.ts`); nothing here may
 *   feed it.
 * - `capacityGB` / `storedBytes` are self-reported hints and must never meter
 *   a payout (SCREENING.md §11).
 * - The verifier rebuilds the signed bytes from the fields (SCREENING.md §3).
 */

import { STORAGE_EPOCH_MS } from './provider-ledger.js';
import type { Backing } from './holder-proof.js';

/**
 * How often a holder re-posts its beacon (StorageManager's stats timer): 30 min
 * at production timing. A relay lists a provider for discovery only while it
 * has heard one within a few of these (relay/presence.ts), so they share it.
 */
export const presenceRepostMs = () => Math.max(5_000, STORAGE_EPOCH_MS / 48);

/** How a provider says where it is. */
export interface PresenceBeacon {
  /** The provider's account id; also the signer. */
  pub: string;
  /** Smoke/WebRTC address peers dial to fetch blocks. */
  smokeAddr?: string;
  /**
   * Self-reported region hint — the device's IANA time zone (older clients sent
   * ISO 3166-1 alpha-2). Feeds geographic diversity in selection only.
   */
  countryCode?: string;
  /** Declared capacity — display and placement hints only. */
  capacityGB?: number;
  /** Self-reported bytes held — display only, never a payout input. */
  storedBytes?: number;
  ts: number;
}

/**
 * The exact bytes a provider signs, rebuilt by the verifier from the fields it
 * will read — never taken from the message (SCREENING.md §3).
 */
export function presencePayload(b: PresenceBeacon): string {
  return [
    'presence-v1',
    b.pub,
    b.smokeAddr ?? '',
    b.countryCode ?? '',
    String(b.capacityGB ?? 0),
    String(b.storedBytes ?? 0),
    String(b.ts),
  ].join('|');
}

export interface SignedPresence {
  beacon: PresenceBeacon;
  signature: string;
  /**
   * The backing keys that signed this provider, and the provider's signature
   * over beacon and backings together (holder-proof.ts). Outside `beacon`, so
   * `signature` stays the v1 one: a relay or client that knows only v1 drops
   * these two and still routes by the rest.
   */
  backings?: Backing[];
  backingsSignature?: string;
  /** The device's signature to check others on the storage day after this one (checker-draw.ts); for the relays only. */
  checkMe?: string;
  /** What the device says it is; for the relays only, which count how long each kind is on (relay/presence-history.ts). Unsigned: nothing rests on it. */
  kind?: DeviceKind;
}
const KINDS = ['phone', 'computer', 'server'] as const;
export type DeviceKind = typeof KINDS[number];
export const isDeviceKind = (x: unknown): x is DeviceKind => KINDS.includes(x as DeviceKind);

/**
 * How far ahead of the receiver's clock a beacon may be dated — one bound for
 * the client (presence-routing.ts) and the relays that hold beacons
 * (relay/presence.ts). A future-dated beacon would win every comparison.
 */
export const PRESENCE_MAX_SKEW_MS = 60_000;

/** Longest IANA zone name is ~30 characters; anything longer is not a hint. */
export const MAX_REGION_HINT_LENGTH = 64;

/** The freshest beacon per provider — replaced, never appended. */
export class PresenceStore {
  private readonly latest = new Map<string, PresenceBeacon>();

  /**
   * Accept a beacon if it verifies and is newer than what we hold. Returns why
   * not, or null (SCREENING.md §2).
   */
  record(
    env: SignedPresence,
    verify: (payload: string, signature: string, pub: string) => boolean,
    now: number,
    maxSkewMs: number,
  ): string | null {
    const b = env.beacon;
    if (!b?.pub) return 'presence: missing pub';
    if (!Number.isFinite(b.ts)) return 'presence: missing timestamp';
    // A future-dated beacon would win every comparison, pinning a stale address.
    if (b.ts > now + maxSkewMs) return `presence: timestamp ${b.ts} is too far ahead`;
    if (b.storedBytes !== undefined && !(typeof b.storedBytes === 'number' && Number.isFinite(b.storedBytes) && b.storedBytes >= 0)) {
      return 'presence: storedBytes is not a non-negative number';
    }
    if (b.countryCode !== undefined && (typeof b.countryCode !== 'string' || b.countryCode.length > MAX_REGION_HINT_LENGTH)) {
      return 'presence: region hint is not a short string';
    }
    if (!verify(presencePayload(b), env.signature, b.pub)) return 'presence: signature does not verify';

    const prev = this.latest.get(b.pub);
    if (prev && prev.ts >= b.ts) return `presence: stale (${b.ts} <= ${prev.ts})`;
    this.latest.set(b.pub, b);
    return null;
  }

  /** The freshest beacon for a provider, if it is still fresh enough to dial. */
  get(pub: string, now: number, maxAgeMs: number): PresenceBeacon | undefined {
    const b = this.latest.get(pub);
    if (!b) return undefined;
    return now - b.ts <= maxAgeMs ? b : undefined;
  }

  /** Drop beacons too old to dial — outsider-chosen keys need a remover (SCREENING.md §1). */
  sweep(now: number, maxAgeMs: number): number {
    let removed = 0;
    for (const [pub, b] of [...this.latest]) {
      if (now - b.ts > maxAgeMs) { this.latest.delete(pub); removed++; }
    }
    return removed;
  }

  size(): number { return this.latest.size; }
}
