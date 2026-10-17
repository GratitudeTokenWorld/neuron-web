/**
 * Publish handoff, owner side: pushing small blocks to chosen holders, and
 * proving they can serve before the publisher's own copy is released.
 */

import type { StorageProviderState as StorageProvider } from '../../engine/content/provider-ledger';
import type { SmokeStore } from '../smoke-store';

/**
 * How many live holders can actually SERVE this cid right now? One short
 * parallel fetch each; a slow holder is not counted — this gates deleting
 * data, so the safe failure is to count fewer.
 */
export async function proveCustody(
  cid: string,
  confirmed: ReadonlySet<string>,
  deps: {
    isLive: (pub: string) => boolean;
    addrOf: (pub: string) => string | undefined;
    fetch: (addr: string, cid: string) => Promise<Uint8Array>;
  },
): Promise<number> {
  const live = [...confirmed].filter(pub => deps.isLive(pub));
  const addrs = live
    .map(pub => deps.addrOf(pub))
    .filter((addr): addr is string => !!addr);
  const results = await Promise.all(addrs.map(addr => deps.fetch(addr, cid)
    .then(bytes => bytes.length > 0)
    .catch(() => false)));
  const proven = results.filter(Boolean).length;
  // Distinguish "no address" from "asked and got nothing".
  if (proven < live.length) {
    console.log(`[StorageManager] proveCustody ${cid.slice(0, 16)}…: ${live.length} live, `
      + `${live.length - addrs.length} with no address, ${addrs.length - proven} fetch(es) failed, ${proven} proven`);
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
  ownerPub?: string,
  perBlockTimeoutMs = 20_000,
): Promise<void> {
  // Smoke HTTP POST times out on large payloads (~4 s internal limit), so
  // only small blocks are pushed; 8 MB chunks are pulled.
  const MAX_PUSH_BYTES = 1 * 1024 * 1024; // 1 MB
  const allCids = [cid, ...additionalCids];
  await Promise.allSettled(providers.map(async provider => {
    if (!provider.smokeAddr) return;
    for (const c of allCids) {
      const data = await store.getBlock(c);
      if (!data) { console.warn(`[StorageManager] Push: block ${c.slice(0, 16)}… not found locally`); continue; }
      if (data.byteLength > MAX_PUSH_BYTES) {
        console.log(`[StorageManager] Push: skipping ${c.slice(0, 16)}… (${(data.byteLength / 1_048_576).toFixed(1)} MB — provider will pull)`);
        continue;
      }
      try {
        await store.pushBlock(provider.smokeAddr, c, data, ownerPub, perBlockTimeoutMs);
        console.log(`[StorageManager] Pushed ${c.slice(0, 16)}… to ${provider.pub.slice(0, 12)}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[StorageManager] Push to ${provider.pub.slice(0, 12)} failed: ${msg}`);
      }
    }
  }));
}
