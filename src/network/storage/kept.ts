/**
 * What others keep for a file of this size, all of them together: what the storage fee counts (engine/content/storage-price.ts). Worked out from the size and the way it is kept alone,
 * so every device of an account finds the same, and no number of its own has to be signed.
 *
 * What the file SHOULD have: ten copies, or fifty slices of each part with their lists. Fewer while they are being made, more for one that is read much; what nobody keeps comes back at the close of the period.
 */
import { REDUNDANCY_TARGET } from '../../engine/content/custody';
import { sliceLength, SLICES_AIM } from '../../engine/content/slices';
import { STREAM_CHUNK_SIZE } from '../smoke/manifest';
import { ENCRYPTION_OVERHEAD } from '../smoke/manifest-codec';
import { sliceListBytes } from '../smoke/slice-list';

export function keptBytes(size: number, slices: boolean): number {
  const bytes = Math.max(0, Math.floor(size));
  return slices ? SLICES_AIM * shareBytes(bytes, true) : REDUNDANCY_TARGET * bytes;
}

/** What one who keeps it has: all of it, or a slice of each part and the lists. */
export function shareBytes(size: number, slices: boolean): number {
  if (!slices) return size;
  const whole = Math.floor(size / STREAM_CHUNK_SIZE), rest = size % STREAM_CHUNK_SIZE;
  const of = (part: number): number => sliceLength(part + ENCRYPTION_OVERHEAD);
  return whole * of(STREAM_CHUNK_SIZE) + (rest > 0 ? of(rest) : 0) + sliceListBytes(whole + (rest > 0 ? 1 : 0));
}
