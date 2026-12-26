/**
 * Addresses a file's owner-signed holder lists led to (DECISIONS.md D32 (a)), for
 * reads of THAT file only: they never enter the general peer fallbacks, or one
 * hostile list would steer every other read of this device.
 *
 * Bounded: MAX_LISTED_ROOTS files (least recently used goes), MAX_LISTED_HOLDERS
 * addresses each. Removers: one lease of age — the beacons behind the addresses
 * are no older — a failed or trickling request, and the testnet reset.
 *
 * It also remembers who served the file's last block, listed or not: the next
 * block goes there, so hostile listed holders delay a file once, not once a chunk.
 */

import { MAX_LISTED_HOLDERS, type HolderList } from '../../engine/content/holder-list';
import { MAX_OFFLINE_MS } from '../../engine/content/provider-ledger';

export const MAX_LISTED_ROOTS = 256;

/**
 * Up to MAX_LISTED_HOLDERS keys, one from each list in turn, each list shuffled:
 * a hostile uploader's list cannot take all the places, and readers spread over
 * the holders.
 */
export function pickAcrossLists(
  lists: readonly Pick<HolderList, 'holders'>[], skip: (pub: string) => boolean, random: () => number = Math.random,
): string[] {
  const shuffled = lists.map(({ holders }) => {
    const a = [...holders];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [a[i], a[j]] = [a[j]!, a[i]!];
    }
    return a;
  });
  const out = new Set<string>();
  for (let i = 0; i < MAX_LISTED_HOLDERS; i++) {
    for (const a of shuffled) {
      const pub = a[i];
      if (pub !== undefined && !skip(pub) && out.size < MAX_LISTED_HOLDERS) out.add(pub);
    }
  }
  return [...out];
}

export class ListedHolders {
  private readonly byRoot = new Map<string, { addrs: string[]; served?: string; at: number }>();

  /** Replace what is known for a file; no address forgets it. */
  set(root: string, addrs: Iterable<string>, now = Date.now()): void {
    const served = this.byRoot.get(root)?.served;
    this.byRoot.delete(root);
    const kept = [...new Set(addrs)].slice(0, MAX_LISTED_HOLDERS);
    if (kept.length === 0) return;
    this.byRoot.set(root, { addrs: kept, served, at: now });
    while (this.byRoot.size > MAX_LISTED_ROOTS) this.byRoot.delete(this.byRoot.keys().next().value as string);
  }

  sourcesFor(root: string, now = Date.now()): { addrs: string[]; served?: string } {
    const held = this.byRoot.get(root);
    if (!held) return { addrs: [] };
    this.byRoot.delete(root);
    if (now - held.at > MAX_OFFLINE_MS) return { addrs: [] };
    this.byRoot.set(root, held);                 // most recently used last
    return { addrs: [...held.addrs], served: held.served };
  }

  addrsFor(root: string, now = Date.now()): string[] { return this.sourcesFor(root, now).addrs; }

  /** It could not serve a block of this file, or only at a trickle: not asked for this file's other blocks. */
  failed(root: string, addr: string): void {
    const held = this.byRoot.get(root);
    if (!held) return;
    held.addrs = held.addrs.filter(a => a !== addr);
    if (held.served === addr) held.served = undefined;
    if (held.addrs.length === 0 && !held.served) this.byRoot.delete(root);
  }

  /** It served a block of this file. Nothing is kept for a file no list led to. */
  served(root: string, addr: string): void {
    const held = this.byRoot.get(root);
    if (held) held.served = addr;
  }

  clear(): void { this.byRoot.clear(); }
  get size(): number { return this.byRoot.size; }
}
