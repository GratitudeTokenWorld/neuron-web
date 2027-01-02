/** Who gives space enough for the free gigabyte (D36.4; docs/research/2027-01-01/space-check.md): the numbers of the rule, read by the relays that count it and by the app. */
import { FREE_TIER_BYTES } from './storage-price.js';

/** What one gives for the free gigabyte, on all devices together (DECISIONS 2027-01-01). */
export const GIVES_GB = 12.5;
/** Of it, what must be shown each day, as files and as filler (filler.ts). ASSUMED: a tenth is left for the files of the day, a tenth for what a check misses. */
export const GIVES_LEAST_GB = 10;
/** Days a new person is not judged; of the last 30 days, how many must be short before it is told; and the days it then has before the surplus goes. */
export const NEW_DAYS = 30, SHORT_DAYS = 20, NOTICE_DAYS = 60;
/** The notice of one who had such a notice before: a week of space shown in every three months would else be enough. ASSUMED. */
export const NOTICE_AGAIN_DAYS = 14;

/**
 * Free for a person who does not give that, in bytes others keep: 100 MB of files in ten copies. The chain frees {@link FREE_TIER_BYTES} for every account and knows nothing of this: the relays list
 * no more, and whoever wants more reserves the rest on top (core/storage-lock.ts `whenFree`).
 */
export const FREE_SMALL_BYTES = FREE_TIER_BYTES / 10;
/** Days after all relays said so before lines over it end, or an app that was closed that day would lose what it is about to pay for. ASSUMED. */
export const SMALL_GRACE_DAYS = 7;
/** So long before less is free, what will be paid for is locked: an app that is not opened for two weeks is in time. ASSUMED. */
export const LOCK_AHEAD_DAYS = 14;

/** However full the network is: empty space is shown too (DECISIONS 2027-01-01, evening). */
export const givesEnough = (shownGB: number): boolean => shownGB >= GIVES_LEAST_GB;
