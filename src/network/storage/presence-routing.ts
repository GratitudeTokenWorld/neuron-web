/**
 * Where providers can be reached: signed OFF-CHAIN presence beacons
 * (`content/presence.ts`). Routing only — a beacon never touches custody or
 * payment, since a provider holding nothing would say the same.
 *
 * Ask, don't broadcast (DECISIONS.md D8): a holder POSTs its beacon to the
 * relays, and a node asks them for the beacons of the accounts it needs
 * (relay/presence.ts). Every answer is re-verified here.
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import type { SmokeStore } from '../smoke-store';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';
import { PresenceStore, presencePayload, PRESENCE_MAX_SKEW_MS, type SignedPresence } from '../../engine/content/presence';
import { checkMePayload, dayOf } from '../../engine/content/checker-draw';
import { deviceKind } from '../node/device-kind';
import { backingsPayload, MAX_BACKINGS, type Backing } from '../../engine/content/holder-proof';
import { pauseEntry, pausedSinceOf, pauseStanding, type PauseStanding } from '../../engine/content/presence-pause';

export class ProviderPresence {
  /** Where providers say they can be reached. */
  private readonly presence = new PresenceStore();
  /** Providers whose newest beacon says they are paused (D33.3): its time and theirs, both on their clock. Swept with it. */
  private readonly pauses = new Map<string, { ts: number; since: number }>();
  /** The time of this node's last beacon. */
  private lastSent = 0;
  /** Own account → its newest offer to check others. */
  private readonly offered = new Map<string, { payload: string; sig: string }>();

  constructor(private readonly deps: {
    ledger: Pick<EngineLedger, 'storageProviders' | 'providerLedger' | 'network'>;
    net: Pick<Libp2pNetwork, 'running'>;
    store: Pick<SmokeStore, 'isStarted' | 'storageUsedBytes' | 'getSmokeHostname'>;
    regionHint: () => string | undefined;
    /** A known provider's address changed — it is reachable again. */
    onReachable: () => void;
    /**
     * The provider's newest self-receipt whose address was applied (its own
     * clock — T3). A beacon routes only if signed after it: a replayed older
     * genuine beacon must not move routing back to the address it carried.
     */
    selfAddrOf: (pub: string) => { ts: number; addr: string } | undefined;
    /** Hand a signed beacon to the relays (POST /presence); unset in tests. */
    post?: (envelope: SignedPresence) => Promise<unknown>;
    /** What is held that counts (room.ts); unset: all of it. */
    usedBytes?: () => Promise<number>;
    /** The backing keys' signatures over this local provider — none when it serves elsewhere. */
    backingsOf?: (pub: string) => Backing[];
    /** A verified beacon's envelope, whose backings may prove a group (holder-proofs.ts). */
    onBackings?: (envelope: SignedPresence) => void;
    /** Since when this node has been paused, on its own clock, or 'full' (D33.3); unset in the browser, which never is. */
    paused?: () => number | 'full' | undefined;
    /** Can all it holds be read now? Then it is checked and paid, though it takes in nothing new. Unset: unless paused since a time. */
    servesAll?: () => boolean;
  }) {}

  /**
   * Announce where this account can be reached — a signed presence beacon,
   * off-chain because an address is ephemeral, posted to the relays where
   * askers find it (no topic carries it).
   */
  async broadcast(pub: string, keys: KeyPair): Promise<void> {
    // Two in one millisecond (a pause and its end) would leave the first standing: a relay keeps what it has.
    const now = Date.now();
    const ts = this.lastSent >= now && this.lastSent - now < 1_000 ? this.lastSent + 1 : now;
    this.lastSent = ts;
    const { store, net, ledger } = this.deps;
    if (!store.isStarted() || !net.running) return;
    const actualBytes = await (this.deps.usedBytes?.() ?? store.storageUsedBytes());
    const provider = ledger.storageProviders.get(pub);
    if (provider) provider.lastActualStoredBytes = actualBytes;
    const beacon = {
      pub,
      smokeAddr: await store.getSmokeHostname(),
      countryCode: this.deps.regionHint(),
      capacityGB: provider?.capacityGB,
      storedBytes: actualBytes,
      ts,
    };
    const paused = this.deps.paused?.();
    // 'full' says "since this very beacon", so the pause never grows as long as a lease.
    const pause = paused === undefined ? [] : [pauseEntry(paused === 'full' ? ts : Math.min(paused, ts))];
    const backings = [...(this.deps.backingsOf?.(pub) ?? []).slice(0, MAX_BACKINGS - pause.length), ...pause];
    const envelope: SignedPresence = {
      beacon, signature: signStorageMsg(presencePayload(beacon), keys),
      ...(backings.length > 0
        ? { backings, backingsSignature: signStorageMsg(backingsPayload(ledger.network, beacon, backings), keys) } : {}),
    };
    // A device that stores for others, and can serve all of it, offers to check others tomorrow. One that is only full does (S88).
    if ((provider?.capacityGB ?? 0) > 0 && (this.deps.servesAll?.() ?? typeof paused !== 'number')) { envelope.checkMe = this.checkMe(pub, keys, ts); envelope.kind = deviceKind(); }
    this.accept(envelope);                      // our own routing, without a round trip
    await this.deps.post?.(envelope);
  }

  /** One signature an account and day. */
  private checkMe(pub: string, keys: KeyPair, ts: number): string {
    const payload = checkMePayload(this.deps.ledger.network, dayOf(ts) + 1, pub);
    if (this.offered.get(pub)?.payload !== payload) this.offered.set(pub, { payload, sig: signStorageMsg(payload, keys) });
    return this.offered.get(pub)!.sig;
  }

  /**
   * A provider announced itself: verify, store, apply routing details.
   * Returns true when the message was a beacon (even a refused one).
   */
  accept(raw: unknown): boolean {
    const env = raw as SignedPresence | undefined;
    if (!env?.beacon?.pub || typeof env.signature !== 'string') return false;
    // Before the newest-beacon test: an older relay serves the same beacon without
    // its backings. Not past a lease, which no honest relay serves: a replayed
    // old envelope would join two providers that shared a device long ago.
    const age = Date.now() - env.beacon.ts;
    if (env.backings !== undefined && age <= MAX_OFFLINE_MS && age >= -PRESENCE_MAX_SKEW_MS) this.deps.onBackings?.(env);
    const err = this.presence.record(
      env,
      (payload, sig, pub) => verifyStorageMsg(sig, payload, pub),
      Date.now(),
      PRESENCE_MAX_SKEW_MS,
    );
    if (err) {
      // Every relay serves the same beacon, so the second copy of it is the norm.
      const held = this.presence.get(env.beacon.pub, Date.now(), Infinity);
      if (held?.ts !== env.beacon.ts) console.warn(`[StorageManager] ${err}`);
      // The same beacon, first seen from someone who left the provider's signed list out: only its pause is new.
      else if (!this.pauses.has(env.beacon.pub) && presencePayload(held) === presencePayload(env.beacon)) this.notePause(env);
      return true;   // handled, just refused
    }
    this.pauses.delete(env.beacon.pub);
    this.notePause(env);
    // Any provider we know of, including DISCOVERED ones (other shards — almost
    // all of them), or cross-shard holders never get an address.
    const p = this.deps.ledger.providerLedger.get(env.beacon.pub);
    if (p) {
      // A changed address means the provider is reachable again — retry what
      // was stuck now rather than after the backoff. Stored above even when
      // too old to route by: the store keeps only the provider's newest.
      if (env.beacon.smokeAddr && env.beacon.smokeAddr !== p.smokeAddr
        && this.routes(env.beacon.pub, env.beacon.ts, Date.now())) {
        p.smokeAddr = env.beacon.smokeAddr;
        this.deps.onReachable();
      }
      if (env.beacon.countryCode) p.countryCode = env.beacon.countryCode;
      // Self-reported, kept for display only — it meters nothing.
      if (typeof env.beacon.storedBytes === 'number') p.lastActualStoredBytes = env.beacon.storedBytes;
    }
    return true;
  }

  /**
   * Re-apply the freshest beacon to every known provider — each discovery refresh
   * replaces records wholesale, without addresses. Routing only.
   */
  applyKnown(now: number = Date.now()): void {
    for (const p of this.deps.ledger.providerLedger.allProviders()) {
      const b = this.presence.get(p.pub, now, MAX_OFFLINE_MS);
      // The newer of the beacon and the applied self-receipt (StorageManager.freshestAddrOf).
      const self = this.deps.selfAddrOf(p.pub);
      if (b?.smokeAddr && this.routes(p.pub, b.ts, now)) p.smokeAddr = b.smokeAddr;
      else if (self) p.smokeAddr = self.addr;
      if (!b) continue;
      if (b.countryCode) p.countryCode = b.countryCode;
      if (typeof b.storedBytes === 'number') p.lastActualStoredBytes = b.storedBytes;
    }
  }

  private notePause(env: SignedPresence): void {
    const since = pausedSinceOf(env, this.deps.ledger.network);
    if (since !== undefined) this.pauses.set(env.beacon.pub, { ts: env.beacon.ts, since });
  }

  /**
   * What the provider's newest beacon still held says of its pause (presence-pause.ts). Its age is the reader's to
   * judge (one lease, as for routing); the length of the pause is the provider's, between two times it signed.
   */
  pauseStandingOf(pub: string, now: number = Date.now()): PauseStanding {
    const b = this.presence.get(pub, now, MAX_OFFLINE_MS);
    const p = this.pauses.get(pub);
    return b && p ? pauseStanding(p.ts, p.since, MAX_OFFLINE_MS) : 'serving';
  }

  /** May a beacon signed at `ts` set this provider's address: within one lease, and newer than its applied self-receipt? */
  private routes(pub: string, ts: number, now: number): boolean {
    return now - ts <= MAX_OFFLINE_MS && ts > (this.deps.selfAddrOf(pub)?.ts ?? -Infinity);
  }

  /** The provider's freshest beacon still held — `ts` on its own clock — if any. */
  freshestBeacon(pub: string, now: number = Date.now()): { ts: number; smokeAddr?: string } | undefined {
    return this.presence.get(pub, now, MAX_OFFLINE_MS);
  }

  /** A beacon older than one lease cannot be dialled with any confidence. */
  sweep(now: number): void {
    this.presence.sweep(now, MAX_OFFLINE_MS);
    for (const [pub, p] of [...this.pauses]) if (this.presence.get(pub, now, MAX_OFFLINE_MS)?.ts !== p.ts) this.pauses.delete(pub);
  }
}
