/**
 * Publish handoff, owner side: pushing small blocks to chosen holders, and
 * proving they can serve before the publisher's own copy is released.
 */

import type { StorageProviderState as StorageProvider } from '../../engine/content/provider-ledger';
import type { SmokeStore } from '../smoke-store';
import { MAX_PUSH_BYTES } from '../smoke/block-server';

/**
 * Which live holders can actually SERVE this cid right now — the owner's own
 * observation (D7), so each fetch is hash-checked: a holder returning junk is
 * not one. One short parallel fetch each; a slow holder is not counted — this
 * gates deleting data, so the safe failure is to count fewer. Returns the
 * holders proven, for the caller to count by failure domain (D6).
 */
export async function proveCustody(
  cid: string,
  confirmed: ReadonlySet<string>,
  deps: {
    isLive: (pub: string) => boolean;
    addrOf: (pub: string) => string | undefined;
    fetch: (addr: string, cid: string) => Promise<Uint8Array>;
    verify: (cid: string, bytes: Uint8Array) => Promise<boolean>;
    /** Has it also what the root lists? Asked of who served that. */
    also?: (addr: string) => Promise<boolean>;
  },
): Promise<string[]> {
  const live = [...confirmed].filter(pub => deps.isLive(pub));
  const asked = live
    .map(pub => ({ pub, addr: deps.addrOf(pub) }))
    .filter((h): h is { pub: string; addr: string } => !!h.addr);
  const results = await Promise.all(asked.map(h => deps.fetch(h.addr, cid)
    .then(async bytes => bytes.length > 0 && await deps.verify(cid, bytes) && (!deps.also || await deps.also(h.addr)))
    .catch(() => false)));
  const proven = asked.filter((_, i) => results[i]).map(h => h.pub);
  // Distinguish "no address" from "asked and got nothing".
  if (proven.length < live.length) {
    console.log(`[StorageManager] proveCustody ${cid.slice(0, 16)}…: ${live.length} live, `
      + `${live.length - asked.length} with no address, ${asked.length - proven.length} fetch(es) failed or wrong, ${proven.length} proven`);
  }
  return proven;
}

/**
 * Push small blocks to providers over outbound WebRTC — from behind strict
 * NAT (a phone) outbound works where the provider's inbound pull fails.
 */
export async function pushBlocksToProviders(
  store: Pick<SmokeStore, 'getBlock' | 'pushBlock'>,
  cid: string,
  additionalCids: string[],
  providers: StorageProvider[],
  perBlockTimeoutMs = 20_000,
): Promise<void> {
  // Only small blocks are pushed (and accepted: block-server.ts →
  // MAX_PUSH_BYTES); 8 MB chunks are pulled.
  const allCids = [cid, ...additionalCids];
  await Promise.allSettled(providers.map(async provider => {
    if (!provider.smokeAddr) return;
    for (const c of allCids) {
      const data = await store.getBlock(c).catch(() => null);
      if (!data) { console.warn(`[StorageManager] Push: block ${c.slice(0, 16)}… not found locally`); continue; }
      if (data.byteLength > MAX_PUSH_BYTES) {
        console.log(`[StorageManager] Push: skipping ${c.slice(0, 16)}… (${(data.byteLength / 1_048_576).toFixed(1)} MB — provider will pull)`);
        continue;
      }
      try {
        await store.pushBlock(provider.smokeAddr, c, data, perBlockTimeoutMs);
        console.log(`[StorageManager] Pushed ${c.slice(0, 16)}… to ${provider.pub.slice(0, 12)}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[StorageManager] Push to ${provider.pub.slice(0, 12)} failed: ${msg}`);
      }
    }
  }));
}
