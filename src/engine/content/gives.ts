/** Who gives space enough for the free gigabyte (D36.4; docs/research/2027-01-01/offered-space.md): the numbers of the rule, read by the relays that count it and by sim/space-steps.ts. */

/** What one gives for the free gigabyte, on all devices together (DECISIONS 2027-01-01). */
export const GIVES_GB = 12.5;
/** Of what 12.5 GB would hold at the network's fill, how much must be shown. DERIVED in sim/space-steps.ts: three quarters would hit 7 % of the honest, a third lets a liar do with 3.3 GB. */
export const GIVES_PART = 0.5;
/** Nobody is judged while the person in the middle is less full: there is room, and some honest people were given little yet. The mark from which only who gives may store more (upload-room.ts). */
export const JUDGED_FROM = 0.8;
/** Days a new person is not judged; of the last 30 days, how many must be short before it is told; and the days it then has before the surplus goes. */
export const NEW_DAYS = 30, SHORT_DAYS = 20, NOTICE_DAYS = 60;

/** `full`: the fill of the person in the middle, 0 to 1. */
export const givesEnough = (shownGB: number, full: number, part = GIVES_PART): boolean => shownGB >= part * full * GIVES_GB;
