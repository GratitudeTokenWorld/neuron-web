/**
 * What a group gains by storing made-up files with each other (docs/research/2026-12-29/check-to-payment.md §2, §4). A friend's file needs no disk: it can be
 * made again when it is asked for. It does two things for the group: each friend on a shelf draws steps of the walk away from the strangers whose files are not
 * there, and what friends pay each other comes back, but for what is burned.
 *
 * DERIVED from the rules in content/ (shelf-root.ts: three steps of four choose a person, one a byte; escrow.ts: closeRow) and from the owners' own check of a file about
 * once a week (network/storage/data-checks.ts). Not measured on devices.
 */
import { closeRow } from '../content/escrow.js';
import { STORAGE_CHARGE_MILLI_PER_GB_PERIOD } from '../content/storage-charge.js';
import { WALK_STEPS } from '../content/shelf-root.js';

export interface Shelf { /** People and gigabytes on it. */ strangers: number; strangersGB: number; friends: number; friendsGB: number }

/** The chance that a day's walk misses what is gone, of `gone` (0–1) of the strangers' bytes. */
export function walkPasses(s: Shelf, gone: number): number {
  const person = s.strangers / (s.strangers + s.friends), byte = s.strangersGB / (s.strangersGB + s.friendsGB);
  return (1 - gone * person) ** (WALK_STEPS * 0.75) * (1 - gone * byte) ** (WALK_STEPS * 0.25);
}

/**
 * The strangers' pay a day, honest being 1, for one that throws away `gone` of their bytes. `ownersCheck`: the chance a day that an owner looks at a given file, which ends the line of
 * one that is not there; each such file is paid for until then, once, in the `days` looked at. 0: the walk alone.
 */
export function payOfHidden(s: Shelf, gone: number, ownersCheck: number, days = 30): number {
  const paidDays = ownersCheck === 0 ? days : (1 - (1 - ownersCheck) ** days) / ownersCheck;
  // Files whose line ended are on no shelf any more, so what is left of them is all there; while they are on it, the walk may find them.
  let pay = 0;
  for (let d = 0; d < days; d++) {
    const still = ownersCheck === 0 ? gone : gone * (1 - ownersCheck) ** d;
    pay += walkPasses(s, still) * (1 - gone + still);
  }
  return Math.min(pay / days, 1 - gone + (gone * paidDays) / days);
}

/** What is burned in a period, in milli-UNIT a friend, when each pays the others for `gb` kept past what is free. */
export function burnOfSwap(gb: number): bigint {
  const spent = BigInt(Math.round(gb * STORAGE_CHARGE_MILLI_PER_GB_PERIOD));
  return closeRow(spent, spent, 0n).burned;
}
