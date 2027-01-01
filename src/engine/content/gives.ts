/** Who gives space enough for the free gigabyte (D36.4; docs/research/2027-01-01/space-check.md): the numbers of the rule, read by the relays that count it. */

/** What one gives for the free gigabyte, on all devices together (DECISIONS 2027-01-01). */
export const GIVES_GB = 12.5;
/** Of it, what must be shown each day, as files and as filler (filler.ts). ASSUMED: a tenth is left for the files of the day, a tenth for what a check misses. */
export const GIVES_LEAST_GB = 10;
/** Days a new person is not judged; of the last 30 days, how many must be short before it is told; and the days it then has before the surplus goes. */
export const NEW_DAYS = 30, SHORT_DAYS = 20, NOTICE_DAYS = 60;

/** However full the network is: empty space is shown too (DECISIONS 2027-01-01, evening). */
export const givesEnough = (shownGB: number): boolean => shownGB >= GIVES_LEAST_GB;
