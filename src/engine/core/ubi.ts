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
import { anchorBefore, checkpointFromHex, ubiPeriodOf, type CheckpointPolicy, type CheckpointStatement } from './checkpoint.js';
import type { Hex } from './hash.js';

export interface PotEvents {
  /** Root (attested) accounts opened in each period. */
  opens: ReadonlyMap<number, number>;
  /** milli-UNIT pooled, by the period of the checkpoint that pooled it. */
  pooled: ReadonlyMap<number, bigint>;
  /** How many accounts' checkpoints claimed each period. */
  claimers: ReadonlyMap<number, number>;
}

export interface PeriodRow { humans: number; pot: bigint; share: bigint }

/**
 * The period table from the first event to `through` inclusive. Work is
 * O(periods): years, so tens, never the account count.
 */
export function potTable(ev: PotEvents, through: number, window: number): Map<number, PeriodRow> {
  const table = new Map<number, PeriodRow>();
  const starts = [...ev.opens.keys(), ...ev.pooled.keys()];
  if (starts.length === 0) return table;
  const first = Math.min(...starts);
  let humans = 0;
  for (let p = first; p <= through; p++) {
    humans += ev.opens.get(p) ?? 0;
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
 * The pot's events from whole held chains: what {@link PotTable} must equal
 * (ubi.test.ts, relay/ubi-pot.test.ts). A sub-account's pooled sends count, its
 * open and claims do not.
 */
export function potEventsFromChains(
  chains: Iterable<readonly Block[]>, policy: Pick<CheckpointPolicy, 'ubiPeriodMs' | 'ubiWindow'>,
): PotEvents {
  const opens = new Map<number, number>();
  const pooled = new Map<number, bigint>();
  const claimers = new Map<number, number>();
  for (const chain of chains) {
    const open = chain[0];
    if (open?.type !== 'open' && open?.type !== 'sub-open') continue;
    const sub = open.type === 'sub-open';
    const openPeriod = ubiPeriodOf(open.timestamp, policy);
    if (!sub) bump(opens, openPeriod);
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
        for (let p = Math.max(prev + 1, openPeriod, cp - policy.ubiWindow); p <= s.ubiThrough; p++) bump(claimers, p);
      }
      prev = Math.max(prev, s.ubiThrough);
    }
  }
  return { opens, pooled, claimers };
}

function bump(m: Map<number, number>, p: number, n = 1): void { m.set(p, (m.get(p) ?? 0) + n); }

interface PotAccount { open?: number; claimed: number[] }
export interface PotTableJson {
  floor: number;
  accounts: [Hex, number | null, number[]][];
  sends: [Hex, number, string][];
  closed: [number, string, number][];
}

/**
 * The pot's events kept as a table, so they outlive the blocks they came from
 * (§4.6 prerequisite 9): fed one validated block at a time, in ANY order and
 * any number of times. Every fact is keyed by what it is about — an account's
 * open, an account's claim of one period, one pooled send — so a repeat, a
 * sibling block over the same statement, or a late arrival counts once.
 *
 * The caller admits only attested opens and checkpoints k cosigners signed:
 * facts of the records, never of a node's own replay, so two cosigners holding
 * the same archive always compute the same share.
 *
 * Size: one entry per archived account with ≤ `window` + 1 periods, one per
 * pooled send. {@link fold} removes both kinds of key once no new claim can
 * name them; it goes with the pruning of checkpoints that old, never before
 * (a relay filling an empty table from an unpruned archive needs every record).
 */
export class PotTable {
  readonly #accounts = new Map<Hex, PotAccount>();
  readonly #sends = new Map<Hex, { period: number; amount: bigint }>();
  /** Folded periods: totals only. */
  readonly #closed = new Map<number, { pooled: bigint; claimers: number }>();
  /** Every period ≤ this is folded: records dated there change nothing. */
  #floor = -1;

  constructor(readonly policy: Pick<CheckpointPolicy, 'ubiPeriodMs' | 'ubiWindow'>) {}

  /** An attested open. The earliest wins: an account may sign two. True if anything changed. */
  noteOpen(accountId: Hex, timestamp: number): boolean {
    const a = this.#account(accountId), p = ubiPeriodOf(timestamp, this.policy);
    if (a.open !== undefined && a.open <= p) return false;
    a.open = p;
    return true;
  }

  /**
   * A checkpoint block's cosigned statement. Its claim is every period up to
   * `ubiThrough` still inside the window at its date: those an earlier
   * checkpoint already claimed are in the set already, so the previous one need
   * not be held.
   */
  noteCheckpoint(s: Pick<CheckpointStatement, 'accountId' | 'ubiThrough' | 'pooled' | 'pooledAmounts'>, timestamp: number): boolean {
    const at = ubiPeriodOf(timestamp, this.policy);
    let changed = false;
    for (let p = Math.max(1, at - this.policy.ubiWindow, this.#floor + 1); p <= s.ubiThrough; p++) {
      const a = this.#account(s.accountId);
      if (a.claimed.includes(p)) continue;
      a.claimed.push(p);
      changed = true;
    }
    if (at <= this.#floor) return changed;
    for (const [i, h] of s.pooled.entries()) {
      const had = this.#sends.get(h);
      if (had && had.period <= at) continue;
      this.#sends.set(h, { period: at, amount: s.pooledAmounts[i]! });
      changed = true;
    }
    return changed;
  }

  events(): PotEvents {
    const opens = new Map<number, number>(), pooled = new Map<number, bigint>(), claimers = new Map<number, number>();
    for (const [p, c] of this.#closed) { pooled.set(p, c.pooled); claimers.set(p, c.claimers); }
    for (const a of this.#accounts.values()) {
      if (a.open === undefined) continue;   // no attested open shown: not counted yet
      bump(opens, a.open);
      for (const p of a.claimed) if (p >= a.open) bump(claimers, p);
    }
    for (const s of this.#sends.values()) pooled.set(s.period, (pooled.get(s.period) ?? 0n) + s.amount);
    return { opens, pooled, claimers };
  }

  /**
   * Turn every period no checkpoint can claim any more into totals, and drop
   * its keys. One period of slack past the window for records still in flight.
   */
  fold(now: number): number {
    const to = ubiPeriodOf(now, this.policy) - this.policy.ubiWindow - 2;
    if (to <= this.#floor) return 0;
    const ev = this.events();
    for (let p = this.#floor + 1; p <= to; p++) {
      const c = { pooled: ev.pooled.get(p) ?? 0n, claimers: ev.claimers.get(p) ?? 0 };
      if (c.pooled > 0n || c.claimers > 0) this.#closed.set(p, c);
    }
    let dropped = 0;
    for (const a of this.#accounts.values()) { const n = a.claimed.length; a.claimed = a.claimed.filter(p => p > to); dropped += n - a.claimed.length; }
    for (const [h, s] of this.#sends) if (s.period <= to) { this.#sends.delete(h); dropped++; }
    this.#floor = to;
    return dropped;
  }

  /** Keys held: accounts, their claimed periods, pooled sends. */
  get entries(): number {
    let n = this.#accounts.size + this.#sends.size;
    for (const a of this.#accounts.values()) n += a.claimed.length;
    return n;
  }

  toJSON(): PotTableJson {
    return {
      floor: this.#floor,
      accounts: [...this.#accounts].map(([id, a]) => [id, a.open ?? null, [...a.claimed].sort((x, y) => x - y)]),
      sends: [...this.#sends].map(([h, s]) => [h, s.period, s.amount.toString()]),
      closed: [...this.#closed].map(([p, c]) => [p, c.pooled.toString(), c.claimers]),
    };
  }

  /** Throws on anything malformed: a table read wrong states a wrong share. */
  static fromJSON(j: PotTableJson, policy: Pick<CheckpointPolicy, 'ubiPeriodMs' | 'ubiWindow'>): PotTable {
    const t = new PotTable(policy);
    const int = (n: unknown): number => { if (!Number.isSafeInteger(n)) throw new Error('pot table: not a whole number'); return n as number; };
    const sum = (v: unknown): bigint => { if (typeof v !== 'string' || !/^\d+$/.test(v)) throw new Error('pot table: not an amount'); return BigInt(v); };
    t.#floor = int(j.floor);
    for (const [id, open, claimed] of j.accounts) t.#accounts.set(id, { ...(open === null ? {} : { open: int(open) }), claimed: claimed.map(int) });
    for (const [h, p, v] of j.sends) t.#sends.set(h, { period: int(p), amount: sum(v) });
    for (const [p, v, n] of j.closed) t.#closed.set(int(p), { pooled: sum(v), claimers: int(n) });
    return t;
  }

  #account(id: Hex): PotAccount {
    let a = this.#accounts.get(id);
    if (!a) this.#accounts.set(id, a = { claimed: [] });
    return a;
  }
}

/** What a checkpoint over `chain`'s head, cosigned at `now`, credits (the cosigner's side). */
export function ubiClaimOf(
  chain: readonly Block[], events: PotEvents, policy: Pick<CheckpointPolicy, 'ubiPeriodMs' | 'ubiWindow'>, now: number,
  isSubAccount = false,
): { ubiThrough: number; ubi: bigint } {
  const anchor = anchorBefore(chain, Infinity);
  const prev = anchor?.ubiThrough ?? 0;
  const open = chain[0];
  if (isSubAccount || !open || open.type !== 'open') return { ubiThrough: prev, ubi: 0n };
  const current = ubiPeriodOf(now, policy);
  const table = potTable(events, current - 1, policy.ubiWindow);
  const c = claimFor(table, ubiPeriodOf(open.timestamp, policy), prev, current, policy.ubiWindow);
  return { ubiThrough: c.ubiThrough, ubi: c.ubi };
}
