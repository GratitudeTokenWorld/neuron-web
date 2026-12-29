/**
 * Provider selection, pure: which providers may be offered a CID and how they
 * are spread over the world and over failure domains. The caller supplies the clock,
 * the lease test and this device's id, so this runs without a browser.
 */

import { kmApart } from '../../engine/content/places';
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

/** Devices drawn for each copy, of which the farthest gets it. MEASURED in sim/placement.ts: 1 is free space alone, all is distance alone. */
const DRAWN = 16;
/** Of those drawn: how far one must be, against the farthest, to be in line, and how many are. More in line, or finer steps, and who hides what it got gains more. MEASURED there. */
const FAR_ENOUGH = 0.5, IN_LINE = 4;
/** What it got lately over its free space counts in steps of this; within a step the farthest gets the copy. */
const LOAD_STEP = 0.05;
/** Free space counted for one person at most, all their devices together. ASSUMED: it is only stated, and claiming more captures copies. */
const MAX_FREE_GB = 1_000;

/** What it says is still free, in GB; never nothing, for a full device can make room by dropping spares. */
function freeGB(p: StorageProvider): number {
  return Math.max(0.01, Math.min(MAX_FREE_GB, p.capacityGB - p.lastActualStoredBytes / 1024 ** 3));
}

/**
 * Up to `count` candidates, far apart first and then by free space (Lucian, 2026-12-27/28): for each copy a few devices
 * are drawn by free space × score, and of the few farthest from the copies there are (`near` included) the one is taken
 * whose person got least lately for the space they have free (`gotOf`): first in, first out. At most one per failure
 * domain (`domainOf`: one person's devices are one) and per declared device, `used` ones included.
 */
export function pickSpread(
  candidates: readonly StorageProvider[],
  count: number,
  random: () => number = Math.random,
  { domainOf, used = [], near = [], gotOf = () => 0 }: {
    domainOf?: (pub: string) => string | undefined; used?: Iterable<string>; near?: ReadonlyArray<{ countryCode?: string }>;
    /** Bytes its person got to keep lately (intakes.ts). */
    gotOf?: (pub: string) => number;
  } = {},
): StorageProvider[] {
  // Two keys on one device add no redundancy.
  const usedDomains = new Set<string>(used);
  const personOf = (p: StorageProvider) => domainOf?.(p.pub) ?? p.pub, offers = new Map<string, number>(), got = new Map<string, number>();
  for (const p of candidates) {
    offers.set(personOf(p), (offers.get(personOf(p)) ?? 0) + freeGB(p));
    got.set(personOf(p), Math.max(got.get(personOf(p)) ?? 0, gotOf(p.pub)));
  }
  const loadOf = (p: StorageProvider) => Math.floor(got.get(personOf(p))! / 1024 ** 3 / Math.min(MAX_FREE_GB, offers.get(personOf(p))!) / LOAD_STEP);
  const weightOf = (p: StorageProvider) => freeGB(p) * Math.min(1, MAX_FREE_GB / offers.get(personOf(p))!) * Math.max(0.1, p.score);
  const domainsOf = (p: StorageProvider) => [declaredDomain(p), domainOf?.(p.pub) ?? p.pub];
  const placed = near.map(p => p.countryCode), selected: StorageProvider[] = [];
  while (selected.length < count) {
    const pool = candidates.filter(p => !selected.includes(p) && !domainsOf(p).some(d => usedDomains.has(d)));
    if (pool.length === 0) break;
    const weights = pool.map(weightOf);
    const total = weights.reduce((a, b) => a + b, 0);
    const drawn = new Map<StorageProvider, number>();
    for (let n = DRAWN; n > 0; n--) {
      let r = random() * total, i = 0;
      while (i < pool.length - 1 && (r -= weights[i]!) > 0) i++;
      drawn.set(pool[i]!, placed.length === 0 ? 0 : Math.min(...placed.map(z => kmApart(z, pool[i]!.countryCode))));
    }
    const far = [...drawn].sort((a, b) => b[1] - a[1]);
    const best = far.slice(0, IN_LINE).filter(([, km]) => km >= FAR_ENOUGH * far[0]![1]).map(([p]) => p).reduce((a, p) => (loadOf(p) < loadOf(a) ? p : a));
    selected.push(best);
    placed.push(best.countryCode);
    for (const d of domainsOf(best)) usedDomains.add(d);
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
