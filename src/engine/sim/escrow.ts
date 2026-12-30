/**
 * Does the escrow of check-to-payment.md make or lose a milli? Many people store, change what they store, lock, take back, stay away; days pass or not; two
 * referees close each period, each from the blocks it holds; people collect or forget to. After every period:
 * balances + locks + closed and not collected + burned + expired = what there was at the start.
 *
 * `hidden`: accounts keep a cosigned checkpoint to themselves until closes have passed. Two mistakes the design had can be put back: `forgetful`: referees pay
 * such an account's days without regard to what they signed; `oneSided`: referees close without exchanging what they hold. That sum says nothing about the price: what a storer
 * bent on paying less gets kept for what it pays is {@link cheapest}. DERIVED, all of it: nothing here is measured on devices.
 */

import { closedOn, closeRow, collectable, chargedAt, dayFee, dayLock, drained, keptOn, lockError, paidOn, PERIOD_DAYS, RATE_PLAIN, raiseFee, splitDay, type Lock, type Row } from '../content/escrow.js';
import { GB_BYTES } from '../content/storage-price.js';

export interface EscrowRun { people?: number; periods?: number; seed?: number; hidden?: boolean; forgetful?: boolean; oneSided?: boolean }
export interface EscrowResult { start: bigint; end: bigint; burned: bigint; expired: bigint; collected: bigint; back: bigint; /** Periods whose two referees found different rows. */ split: number; refused: number }

/** Periods within which one must collect, here: fewer than the real ones (escrow.ts), so that some are late within a run. */
const WITHIN = 12;

interface Block { lock: Lock; /** Of the two referees, those it reached. */ at: [boolean, boolean]; /** The day the network first sees it. */ seen: number }
interface Person { balance: bigint; chain: Block[]; bytes: number; through: number; /** Away, in days: `from` to `to`, longer than anybody may leave it uncollected. */ from: number; to: number }

/** The checkpoint that fixes a day's fee. */
function lastBefore(chain: readonly Block[], day: number): Lock | undefined {
  for (let i = chain.length - 1; i >= 0; i--) if (chain[i]!.lock.day < day) return chain[i]!.lock;
  return undefined;
}

export function runEscrow({ people = 12, periods = 30, seed = 1, hidden = false, forgetful = false, oneSided = false }: EscrowRun = {}): EscrowResult {
  let x = seed >>> 0 || 1;
  const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; };
  const pick = (n: number) => Math.floor(rnd() * n);
  const all: Person[] = Array.from({ length: people }, (_, i) => ({
    balance: BigInt(pick(5_000_000)), chain: [{ lock: { locked: 0n, bytes: 0, day: -1 }, at: [true, true], seen: 0 }], bytes: 0, through: -1,
    ...(i % 4 === 0 ? { from: 90 + pick(90), to: 700 + pick(60) } : { from: 0, to: 0 }),
  }));
  const start = all.reduce((s, p) => s + p.balance, 0n), rows = new Map<number, Row[]>();
  let burned = 0n, expired = 0n, collected = 0n, back = 0n, split = 0, refused = 0;

  const checkpoint = (p: Person, day: number, wants: (left: bigint) => bigint, at: [boolean, boolean], seen = day) => {
    const before = p.chain.at(-1)!.lock, left = before.locked - drained(before, day);
    const next: Lock = { locked: wants(left), bytes: p.bytes, day };
    if (lockError(before, next, p.balance, p.bytes)) { refused++; next.locked = left; }
    p.balance -= next.locked - left;
    const now = Math.floor(day / PERIOD_DAYS), got = collectable(p.through, now, q => rows.get(q)?.[all.indexOf(p)], WITHIN);
    p.balance += got.paid; collected += got.paid; p.through = got.through;
    p.chain.push({ lock: next, at, seen });
  };

  const commit = (p: Person, bytes: number) => {
    const fee = raiseFee(p.bytes, bytes);
    if (fee > p.balance) { refused++; return; }
    p.balance -= fee; burned += fee; p.bytes = bytes;
  };

  const rowsBy = (referee: 0 | 1 | 'both', today: number, period: number, passes: (holder: number, day: number) => boolean): { rows: Row[]; burned: bigint } => {
    const sums = all.map(() => ({ gross: 0n, spent: 0n, back: 0n }));
    for (const [i, p] of all.entries()) {
      // What this one holds: its chain up to the first block that did not reach it.
      const gap = referee === 'both' ? -1 : p.chain.findIndex(b => !b.at[referee]), held = (gap < 0 ? p.chain : p.chain.slice(0, gap)).filter(b => b.seen <= today);
      const unseen = forgetful ? [] : p.chain.filter(b => b.seen > today).map(b => b.lock);
      for (let d = period * PERIOD_DAYS; d < (period + 1) * PERIOD_DAYS; d++) {
        const l = lastBefore(held, d);
        if (!l) continue;
        const paid = closedOn(l, unseen, d), lines = Array.from({ length: 11 }, (_, k) => ({ holder: String((i + 1 + k) % people), bytes: k < 10 ? l.bytes : Math.floor(l.bytes / 3) }));
        const s = splitDay(paid, l.bytes, lines.slice(0, 10).filter(h => passes(Number(h.holder), d)), lines.slice(10).filter(h => passes(Number(h.holder), d)));
        for (const [h, n] of s.earned) sums[Number(h)]!.gross += n;
        sums[i]!.back += s.back; sums[i]!.spent += paid - s.back;
      }
    }
    const closed = sums.map(s => closeRow(s.gross, s.spent, s.back));
    return { rows: closed.map(c => c.row), burned: closed.reduce((s, c) => s + c.burned, 0n) };
  };

  for (let day = 0; day < periods * PERIOD_DAYS; day++) {
    // The close, some days into the period after. Before that day's checkpoints, which may collect it.
    if (day % PERIOD_DAYS === 5 && day > PERIOD_DAYS) {
      const period = Math.floor(day / PERIOD_DAYS) - 1, luck = pick(1e9), passes = (h: number, d: number) => ((h * 7919 + d * 104729 + luck) % 100) < 85;
      const views = oneSided ? [rowsBy(0, day, period, passes), rowsBy(1, day, period, passes)] : [rowsBy('both', day, period, passes)];
      if (!oneSided) for (const p of all) for (const b of p.chain) b.at = [true, true];
      if (views.some(v => v.rows.some((r, i) => r.earned !== views[0]!.rows[i]!.earned || r.back !== views[0]!.rows[i]!.back))) split++;
      rows.set(period, views[0]!.rows);
      burned += views[0]!.burned;
      for (const r of views[0]!.rows) back += r.back;
    }
    for (const p of all) {
      if (day >= p.from && day < p.to) continue;
      for (let n = pick(8) === 0 ? 1 + pick(3) : 0; n > 0; n--) {      // several commits a day
        commit(p, pick(4) === 0 ? 0 : pick(200) * GB_BYTES + pick(GB_BYTES));
      }
      if (pick(6) !== 0) continue;
      const at: [boolean, boolean] = pick(5) === 0 ? [true, false] : [true, true], need = dayLock(p.bytes) * BigInt(PERIOD_DAYS);
      if (hidden && pick(3) === 0) {
        // Everything deleted and taken back, cosigned, and shown to nobody until the days that follow have been closed and paid from the lock it empties.
        commit(p, 0);
        const shown = (Math.floor(day / PERIOD_DAYS) + 2) * PERIOD_DAYS;
        checkpoint(p, day, () => 0n, at, shown);
        p.from = day; p.to = shown;
        continue;
      }
      checkpoint(p, day, left => [left, need, need * 12n, left + 1n, 0n, left + BigInt(pick(100_000))][pick(6)]!, at);
      if (pick(10) === 0) checkpoint(p, day, () => need, at);            // twice a day
    }
    // What nobody collected in time is dropped with its row.
    if (day % PERIOD_DAYS === 0) {
      const old = day / PERIOD_DAYS - WITHIN - 1, gone = rows.get(old);
      if (gone) { for (const [i, r] of gone.entries()) if (all[i]!.through < old) expired += r.earned + r.back; rows.delete(old); }
    }
  }

  // At the end: a last checkpoint for everybody, so every day is in a lock or drained; days drained and not closed are counted as they are.
  const last = periods * PERIOD_DAYS - 1, closed = Math.max(...rows.keys(), -1);
  let end = burned + expired;
  for (const [i, p] of all.entries()) {
    for (let d = (closed + 1) * PERIOD_DAYS; d <= last; d++) end += paidOn(lastBefore(p.chain, d)!, d);
    const l = p.chain.at(-1)!.lock;
    end += p.balance + l.locked - drained(l, last);
    for (const [q, r] of rows) if (q > p.through) end += r[i]!.earned + r[i]!.back;
  }
  return { start, end, burned, expired, collected, back, split, refused };
}

export interface PriceRun { days?: number; seed?: number; /** Without the fee at the commit, as in the version before. */ free?: boolean }
/**
 * One storer tries at random to have more kept than it pays for: several commits and checkpoints a day, up and down around them, a lock left empty or run dry,
 * everything taken back. A day counts as kept by the most it had kept at any time of that day. Returns what the kept bytes cost by the day's
 * fee, and what left its hands.
 */
export function cheapest({ days = 60, seed = 1, free = false }: PriceRun = {}): { worth: bigint; paid: bigint } {
  let x = (seed * 2654435761) >>> 0 || 1;
  const pick = (n: number) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return Math.floor((x / 2 ** 32) * n); };
  const sizes = [0, 0, 100 * GB_BYTES, 1000 * GB_BYTES], lazy = 1 + pick(6);
  let worth = 0n, burned = 0n, paid = 0n, bytes = 0, overSince: number | undefined, last: Lock = { locked: 0n, bytes: 0, day: -1 };
  for (let day = 0; day < days; day++) {
    const before = last;       // fixes this day's fee, and what is kept on it
    let most = 0n;
    const look = () => { if (keptOn(before, day, bytes, overSince) && dayFee(bytes) > most) most = dayFee(bytes); };
    let since = overSince;
    look();
    for (let n = pick(lazy) === 0 ? pick(5) : 0; n > 0; n--) {
      if (pick(2) === 0) {
        const next = sizes[pick(sizes.length)]!;
        if (!free) burned += raiseFee(bytes, next);
        bytes = next;
        if (bytes > before.bytes) overSince ??= day;
        if (bytes > last.bytes) since ??= day;
        look();
      } else {
        const left = last.locked - drained(last, day), wants = [left, 0n, dayLock(bytes), dayLock(bytes) * 30n][pick(4)]!, next: Lock = { locked: wants, bytes, day };
        if (lockError(last, next, 10n ** 15n, bytes)) continue;
        paid += next.locked - left;
        last = next; since = undefined;
      }
    }
    worth += most;
    overSince = since;
  }
  return { worth, paid: burned + chargedAt(paid - (last.locked - drained(last, days - 1)), RATE_PLAIN) };   // the other half of what drains comes back
}
