/**
 * Is there room for new files? Asked by the storer's own app before anything is stored or signed (Lucian, 2026-12-30). What stops new files is the fill
 * of the person in the MIDDLE of those this device knows, not the sum of the offers, which one liar in twenty can hide, nor each device's own limit:
 * then lost copies fill the old devices, new files all the room that newcomers bring, and the network ends full all the same (DERIVED,
 * engine/sim/upload-refusal.ts). Lost copies are made again always: this is asked for new files alone. Not a protection against a changed app
 * (ARCHITECTURE.md §13 S86).
 */
import { REDUNDANCY_TARGET } from '../../engine/content/custody';
import { SLICES_AIM } from '../../engine/content/slices';
import { FREE_TIER_BYTES, GB_BYTES } from '../../engine/content/storage-price';
import { keptBytes, shareBytes } from './kept';

/** From here on only who gives space may store more. DERIVED in sim/upload-refusal.ts: a tenth of all devices may then leave at once and every file is whole again. */
export const SHORT_AT = 0.8;
/** From here on nobody may; the rest is for lost copies. */
export const FULL_AT = 0.9;

/** What a device says of itself; `person`: whose it is, as shown. */
export interface Offer { person: string; capacityBytes: number; usedBytes: number }
export interface SpaceNow {
  /** `open`: anybody may store. `short`: what is free, or as much as you keep for others. `full`: no new files. `unknown`: no device is known. */
  state: 'open' | 'short' | 'full' | 'unknown';
  /** How full the person in the middle is, 0 to 1. */
  middle?: number;
  people: number;
}

interface Person { fill: number; roomiest: number }
function peopleOf(offers: readonly Offer[]): Person[] {
  const of = new Map<string, { capacity: number; used: number; roomiest: number }>();
  for (const { person, capacityBytes: capacity, usedBytes } of offers) {
    if (!(Number.isFinite(capacity) && capacity > 0)) continue;   // a stranger's number is whatever it wrote
    const used = Number.isFinite(usedBytes) ? Math.min(capacity, Math.max(0, usedBytes)) : 0, p = of.get(person) ?? { capacity: 0, used: 0, roomiest: 0 };
    of.set(person, { capacity: p.capacity + capacity, used: p.used + used, roomiest: Math.max(p.roomiest, capacity - used) });
  }
  return [...of.values()].map(p => ({ fill: p.used / p.capacity, roomiest: p.roomiest }));
}

export function spaceNow(offers: readonly Offer[]): SpaceNow {
  const fills = peopleOf(offers).map(p => p.fill).sort((a, b) => a - b), people = fills.length;
  if (people === 0) return { state: 'unknown', people };
  const middle = fills[Math.ceil(people / 2) - 1]!;
  return { state: middle >= FULL_AT ? 'full' : middle >= SHORT_AT ? 'short' : 'open', middle, people };
}

const gb = (bytes: number): number => +(bytes / GB_BYTES).toFixed(2);
const FULL = 'The network has no room for new files right now. Nothing was stored. Offering space helps; please try again later.';

/**
 * Why a file of `size` bytes may not be stored now, or undefined. `slices`: it would be kept in slices. All else in bytes others keep (kept.ts). `grows`: how much more they then keep for the owner, of
 * `stores` today; one that takes the place of a file as large always may. `keeps`: what the owner's person keeps for others. `may`: what the relays list for it at most while
 * they take no more (relay/day-pay.ts): past that a file would be an unpaid spare. `free`: what is free for it (content/gives.ts).
 */
export function whyNoRoom(offers: readonly Offer[], size: number,
  { slices = false, grows = keptBytes(size, slices), stores, keeps, may, free = FREE_TIER_BYTES }: { slices?: boolean; grows?: number; stores: number; keeps: number; may?: number; free?: number }): string | undefined {
  const { state, people } = spaceNow(offers);
  if (grows <= 0) return undefined;
  if (may !== undefined && stores + grows > may) return FULL;
  if (state === 'unknown') return undefined;   // nobody known yet: it waits on this device, as ever
  if (state === 'full') return FULL;
  if (state === 'short' && stores + grows > Math.max(free, keeps)) {
    return `Storage space is short right now, so nothing was stored. Others can keep ${gb(free)} GB for you (about ${gb(free / REDUNDANCY_TARGET)} GB of files), or as much as you keep for them: offer space to store more.`;
  }
  // Where fewer than twenty people offer space, ten with room cannot be asked for.
  const each = shareBytes(size, slices), fits = peopleOf(offers).filter(p => p.roomiest >= each).length;
  return fits >= Math.min(slices ? SLICES_AIM : REDUNDANCY_TARGET, Math.ceil(people / 2)) ? undefined : 'Too few devices have room for a file of this size right now. Nothing was stored.';
}
