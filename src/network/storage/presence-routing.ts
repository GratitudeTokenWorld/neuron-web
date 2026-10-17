/**
 * Where providers can be reached: signed OFF-CHAIN presence beacons
 * (`content/presence.ts`). Routing only — a beacon never touches custody or
 * payment, since a provider holding nothing would say the same.
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import type { SmokeStore } from '../smoke-store';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';
import { PresenceStore, presencePayload, type SignedPresence } from '../../engine/content/presence';

export class ProviderPresence {
  /** Where providers say they can be reached. */
  private readonly presence = new PresenceStore();

  constructor(private readonly deps: {
    ledger: Pick<EngineLedger, 'storageProviders' | 'providerLedger'>;
    net: Pick<Libp2pNetwork, 'running' | 'publishStorageReceipt'>;
    store: Pick<SmokeStore, 'isStarted' | 'storageUsedBytes' | 'getSmokeHostname'>;
    regionHint: () => string | undefined;
    /** A known provider's address changed — it is reachable again. */
    onReachable: () => void;
  }) {}

  /**
   * Announce where this provider can be reached — a signed presence beacon,
   * off-chain because an address is ephemeral. ⚠ Rides the GLOBAL
   * storage/receipts topic (ARCHITECTURE.md §13 S5).
   */
  async broadcast(pub: string, keys: KeyPair): Promise<void> {
    const { store, net, ledger } = this.deps;
    if (!store.isStarted() || !net.running) return;
    const actualBytes = await store.storageUsedBytes();
    const provider = ledger.storageProviders.get(pub);
    if (provider) provider.lastActualStoredBytes = actualBytes;
    const beacon = {
      pub,
      smokeAddr: await store.getSmokeHostname(),
      countryCode: this.deps.regionHint(),
      capacityGB: provider?.capacityGB,
      storedBytes: actualBytes,
      ts: Date.now(),
    };
    const envelope: SignedPresence = { beacon, signature: signStorageMsg(presencePayload(beacon), keys) };
    net.publishStorageReceipt(envelope as unknown as Record<string, unknown>);
  }

  /**
   * A provider announced itself: verify, store, apply routing details.
   * Returns true when the message was a beacon (even a refused one).
   */
  accept(raw: unknown): boolean {
    const env = raw as SignedPresence | undefined;
    if (!env?.beacon?.pub || typeof env.signature !== 'string') return false;
    const err = this.presence.record(
      env,
      (payload, sig, pub) => verifyStorageMsg(sig, payload, pub),
      Date.now(),
      60_000,
    );
    if (err) {
      console.warn(`[StorageManager] ${err}`);
      return true;   // handled, just refused
    }
    // Any provider we know of, including DISCOVERED ones (other shards — almost
    // all of them), or cross-shard holders never get an address.
    const p = this.deps.ledger.providerLedger.get(env.beacon.pub);
    if (p) {
      // A changed address means the provider is reachable again — retry what
      // was stuck now rather than after the backoff.
      if (env.beacon.smokeAddr && env.beacon.smokeAddr !== p.smokeAddr) {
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
      if (!b) continue;
      if (b.smokeAddr) p.smokeAddr = b.smokeAddr;
      if (b.countryCode) p.countryCode = b.countryCode;
      if (typeof b.storedBytes === 'number') p.lastActualStoredBytes = b.storedBytes;
    }
  }

  /** A beacon older than one lease cannot be dialled with any confidence. */
  sweep(now: number): void {
    this.presence.sweep(now, MAX_OFFLINE_MS);
  }
}
