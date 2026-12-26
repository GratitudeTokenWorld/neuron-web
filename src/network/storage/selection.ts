/**
 * Provider selection, pure: which providers may be offered a CID and how they
 * are spread across regions and failure domains. The caller supplies the clock,
 * the lease test and this device's id, so this runs without a browser.
 */

import type { StorageProviderState as StorageProvider } from '../../engine/content/provider-ledger';

/**
 * The device a provider DECLARES: `deviceId` when present, else its key (an
 * absent id must not collapse legacy providers into one slot). Unproven, so it
 * only keeps two of them off one file; it never merges a count (domains.ts).
 */
export function declaredDomain(p: { pub: string; deviceId?: string }): string {
  return p.deviceId ? `dev:${p.deviceId}` : `pub:${p.pub}`;
}

/** Not this device — an absent `deviceId` counts as elsewhere. */
export function isOtherDevice(p: { deviceId?: string }, localDeviceId: string): boolean {
  return !p.deviceId || p.deviceId !== localDeviceId;
}

/**
 * Providers that may be offered custody: not on this device, and holding a
 * live lease — unless `inWarmup`, when nothing has been observed yet and the
 * lease filter would exclude live providers.
 */
export function selectionCandidates(
  providers: readonly StorageProvider[],
  opts: { localDeviceId: string; now: number; inWarmup: boolean; isLive: (pub: string, now: number) => boolean },
): StorageProvider[] {
  return providers.filter(p => {
    if (p.deviceId && p.deviceId === opts.localDeviceId) return false;
    if (!opts.inWarmup && !opts.isLive(p.pub, opts.now)) return false;
    return true;
  });
}

/**
 * Up to `count` candidates, maximising distinct regions: rounds of one
 * weighted-random pick per `countryCode` hint (unknown is one bucket). Weight =
 * min(capacityGB, 100) × max(0.1, score); at most one per failure domain
 * (`domainOf`) and per declared device, `used` ones included.
 */
export function pickAcrossRegions(
  candidates: readonly StorageProvider[],
  count: number,
  random: () => number = Math.random,
  { domainOf, used = [] }: { domainOf?: (pub: string) => string | undefined; used?: Iterable<string> } = {},
): StorageProvider[] {
  if (candidates.length === 0) return [];
  const take = Math.min(count, candidates.length);

  const byCountry = new Map<string, StorageProvider[]>();
  for (const p of candidates) {
    const cc = p.countryCode ?? '__';
    const group = byCountry.get(cc) ?? [];
    group.push(p);
    byCountry.set(cc, group);
  }

  // Skip used pubs AND used machines: two keys on one device add no redundancy.
  const usedPubs = new Set<string>();
  const usedDomains = new Set<string>(used);
  const domainsOf = (p: StorageProvider) => [declaredDomain(p), domainOf?.(p.pub) ?? p.pub];
  const pickWeighted = (group: StorageProvider[]): StorageProvider | undefined => {
    const pool = group.filter(p => !usedPubs.has(p.pub) && !domainsOf(p).some(d => usedDomains.has(d)));
    if (pool.length === 0) return undefined;
    const weights = pool.map(p => Math.max(0.01, Math.min(p.capacityGB, 100) * Math.max(0.1, p.score)));
    const total = weights.reduce((a, b) => a + b, 0);
    let r = random() * total;
    for (let i = 0; i < pool.length; i++) {
      r -= weights[i];
      if (r <= 0) return pool[i];
    }
    return pool[pool.length - 1];
  };

  const selected: StorageProvider[] = [];
  while (selected.length < take) {
    let addedThisRound = 0;
    for (const group of byCountry.values()) {
      if (selected.length >= take) break;
      const picked = pickWeighted(group);
      if (picked) {
        selected.push(picked);
        usedPubs.add(picked.pub);
        for (const d of domainsOf(picked)) usedDomains.add(d);
        addedThisRound++;
      }
    }
    if (addedThisRound === 0) break; // all candidates exhausted
  }
  return selected;
}

/**
 * Fallback sources for a CacheRequest: confirmed holders plus EVERY known
 * provider address (a holder whose receipt never arrived can still serve),
 * minus `excludeAddr` and this device's providers.
 */
export function fallbackAddrs(
  confirmed: Iterable<string> | undefined,
  providers: readonly StorageProvider[],
  localDeviceId: string,
  excludeAddr?: string,
): string[] {
  const known = Array.from(confirmed ?? []);
  const allProviderAddrs = providers
    .filter(p => p.smokeAddr && p.smokeAddr !== excludeAddr && isOtherDevice(p, localDeviceId))
    .map(p => p.smokeAddr!);
  const combined = [...new Set([...known, ...allProviderAddrs])];
  return excludeAddr ? combined.filter(a => a !== excludeAddr) : combined;
}
