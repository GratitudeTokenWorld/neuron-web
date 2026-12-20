/**
 * D21's UBI pot (DECISIONS 2026-12-20 evening): a send neither claimed nor
 * recalled within 10 periods goes to a pot, shared equally per verified human
 * per period, credited as one field of each account's checkpoint. Pure: the
 * cosigners feed it what their archives hold (relay/checkpoints.ts).
 *
 * Periods are GLOBAL — `floor(ts / ubiPeriodMs)` of cosigner-dated records
 * (checkpoints, whose timestamps lie in the cosigners' windows, T6; opens, in
 * the attesters' windows, T5) — never a cross-signer ranking of account clocks.
 *
 * For period p, in integer milli-UNIT:
 *   humans_p = root accounts opened in a period ≤ p (a sub-account is its
 *              human's, never a second one)
 *   pot_p    = pooled_p + carry_p
 *   carry_p  = pot_q − share_q × claimers_q, for q = p − W − 1 (q's claims
 *              closed at the end of q + W): unclaimed shares AND the division
 *              remainder roll over, so no milli-UNIT is created or lost
 *   share_p  = ⌊pot_p / humans_p⌋ (0 while nobody is eligible)
 * A checkpoint in period c claims the closed periods it has not claimed:
 * from max(previous ubiThrough + 1, the account's open period, c − W) to c − 1.
 * Older missed periods are not caught up — their remainder has rolled over.
 */
import type { Block } from './block.js';
import { anchorBefore, checkpointFromHex, ubiPeriodOf, type CheckpointPolicy } from './checkpoint.js';

export interface PotEvents {
  /** Open period of every root (attested) account. */
  openPeriods: readonly number[];
  /** milli-UNIT pooled, by the period of the checkpoint that pooled it. */
  pooled: ReadonlyMap<number, bigint>;
  /** How many accounts' checkpoints claimed each period. */
  claimers: ReadonlyMap<number, number>;
}

export interface PeriodRow { humans: number; pot: bigint; share: bigint }

/**
 * The period table from the first event to `through` inclusive. Work is
 * O(periods + opens): periods are years, so tens, never the account count.
 */
export function potTable(ev: PotEvents, through: number, window: number): Map<number, PeriodRow> {
  const table = new Map<number, PeriodRow>();
  const starts = [...ev.openPeriods, ...ev.pooled.keys()];
  if (starts.length === 0) return table;
  const first = Math.min(...starts);
  const opens = [...ev.openPeriods].sort((a, b) => a - b);
  let oi = 0;
  let humans = 0;
  for (let p = first; p <= through; p++) {
    while (oi < opens.length && opens[oi]! <= p) { humans++; oi++; }
    const q = p - window - 1;
    const old = table.get(q);
    const carry = old ? old.pot - old.share * BigInt(ev.claimers.get(q) ?? 0) : 0n;
    const pot = (ev.pooled.get(p) ?? 0n) + carry;
    const share = humans > 0 ? pot / BigInt(humans) : 0n;
    table.set(p, { humans, pot, share });
  }
  return table;
}

/** The periods a checkpoint in period `current` claims, and what they pay. */
export function claimFor(
  table: ReadonlyMap<number, PeriodRow>, openPeriod: number, prevThrough: number, current: number, window: number,
): { ubiThrough: number; ubi: bigint; from: number } {
  const from = Math.max(prevThrough + 1, openPeriod, current - window);
  const to = current - 1;
  if (to < from) return { ubiThrough: prevThrough, ubi: 0n, from };
  let ubi = 0n;
  for (let p = from; p <= to; p++) ubi += table.get(p)?.share ?? 0n;
  return { ubiThrough: to, ubi, from };
}

/**
 * The pot's events from held chains (what a cosigner's replay holds): each
 * root account's open period, each checkpoint's pooled sends (by the
 * checkpoint's period) and the periods each checkpoint claimed. O(held
 * blocks) — the cosigner's replay already is (§13 S34).
 */
export function potEventsFromChains(
  chains: Iterable<readonly Block[]>, policy: Pick<CheckpointPolicy, 'ubiPeriodMs' | 'ubiWindow'>,
  isSubAccount: (chain: readonly Block[]) => boolean = () => false,
): PotEvents {
  const openPeriods: number[] = [];
  const pooled = new Map<number, bigint>();
  const claimers = new Map<number, number>();
  for (const chain of chains) {
    const open = chain[0];
    if (!open || open.type !== 'open') continue;
    const sub = isSubAccount(chain);
    const openPeriod = ubiPeriodOf(open.timestamp, policy);
    if (!sub) openPeriods.push(openPeriod);
    let prev = 0;
    const amounts = new Map<string, bigint>();
    for (const b of chain) {
      if (b.type === 'send' && b.amount !== undefined) amounts.set(b.hash, b.amount);
      if (b.type !== 'checkpoint') continue;
      let s;
      try { s = checkpointFromHex(b.checkpoint).statement; } catch { continue; }
      const cp = ubiPeriodOf(b.timestamp, policy);
      for (const h of s.pooled) pooled.set(cp, (pooled.get(cp) ?? 0n) + (amounts.get(h) ?? 0n));
      if (!sub && s.ubiThrough > prev) {
        for (let p = Math.max(prev + 1, openPeriod, cp - policy.ubiWindow); p <= s.ubiThrough; p++) claimers.set(p, (claimers.get(p) ?? 0) + 1);
      }
      prev = Math.max(prev, s.ubiThrough);
    }
  }
  return { openPeriods, pooled, claimers };
}

/** What a checkpoint over `chain`'s head, cosigned at `now`, credits (the cosigner's side). */
export function ubiClaimOf(
  chain: readonly Block[], events: PotEvents, policy: Pick<CheckpointPolicy, 'ubiPeriodMs' | 'ubiWindow'>, now: number,
  isSubAccount = false,
): { ubiThrough: number; ubi: bigint } {
  const anchor = anchorBefore(chain, chain.length);
  const prev = anchor?.ubiThrough ?? 0;
  const open = chain[0];
  if (isSubAccount || !open || open.type !== 'open') return { ubiThrough: prev, ubi: 0n };
  const current = ubiPeriodOf(now, policy);
  const table = potTable(events, current - 1, policy.ubiWindow);
  const c = claimFor(table, ubiPeriodOf(open.timestamp, policy), prev, current, policy.ubiWindow);
  return { ubiThrough: c.ubiThrough, ubi: c.ubi };
}
