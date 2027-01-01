/**
 * The checker's side (engine/content/day-check.ts): a relay says which holders this device's person is drawn for today; each is walked
 * once, at a time of the day nobody else knows, and the result goes to the relays. **Only measured.**
 *
 * One number a seat and day: once the holder has it there is no second try, also not after a restart, or it could hang up,
 * fetch what it lacks, and pass. So that it was given is written down before it is.
 */

import { bytesToHex } from '@noble/hashes/utils';
import { dayOf } from '../../engine/content/checker-draw';
import { answerError, decodeWalk, numberOfWalk, parseDayShelf, parseSeat, signResult, type CheckResult, type DayShelf, type Seat, type Verdict } from '../../engine/content/day-check';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { fillerLie, fillerWalkError } from '../../engine/content/filler';
import { walkError, type BlockProof, type WalkStep } from '../../engine/content/shelf-root';
import type { SmokeStore } from '../smoke-store';
import { TIMED_LIMIT_MS } from '../smoke/timed';
import { pause } from '../smoke/pieces';
import { dayAskPayload } from './signed-shelf';

/** Seats taken from the relays' answers; three times the holders there are for each person is what to expect. ASSUMED. */
export const MAX_SEATS = 50;
const KEY = 'neuronchain_day_checks', UNTOLD = 'neuronchain_day_results';

/** A holder is checked for each of its shelves. */
const seatOf = (s: Seat): string => `${s.holder}${s.kind ? ` ${s.kind}` : ''}`;
/** `lie`: a block of filler that is none, which a relay makes again for itself; not signed, for it proves itself (filler.ts). */
export type ToldResult = CheckResult & { lie?: BlockProof };

export interface DayCheckDeps {
  store: Pick<SmokeStore, 'isStarted' | 'askWalk'>;
  network: () => string;
  me: () => string | undefined;
  sign: (payload: string, me: string) => string;
  /** This device's value for the holder's shelf (day-check.ts → giveNumber). */
  number: (shelf: DayShelf, me: string) => string;
  referees: () => ReadonlySet<string>;
  /** What each relay answers when this device asks for its seats, unverified. */
  seats: (me: string) => Promise<unknown[]>;
  /** Hands it to every relay; true once all have it. */
  report: (r: ToldResult) => Promise<boolean>;
  findAddresses: (pubs: string[]) => Promise<unknown>;
  addrOf: (pub: string) => string | undefined;
  memory: { get(key: string): string | null; set(key: string, value: string): void };
  random?: () => number;
}

export class DayChecker {
  private running = false;
  constructor(private readonly deps: DayCheckDeps) {}

  /** Seat → when to check it; 0: its number is given. Of one day and account. */
  private plan(day: number, me: string): Record<string, number> {
    try {
      const p = JSON.parse(this.deps.memory.get(KEY) ?? 'null') as { day?: number; me?: string; at?: Record<string, number> } | null;
      if (p?.day === day && p.me === me && p.at) return p.at;
    } catch { /* unreadable: planned again */ }
    return {};
  }
  private save(day: number, me: string, at: Record<string, number>): void { this.deps.memory.set(KEY, JSON.stringify({ day, me, at })); }

  /** Returns how many holders were checked. */
  async round(now = Date.now()): Promise<number> {
    const { deps } = this, me = deps.me(), day = dayOf(now), network = deps.network();
    if (this.running || !me || !deps.store.isStarted()) return 0;
    this.running = true;
    try {
      const seats = new Map<string, Seat>();
      for (const raw of await deps.seats(me)) {
        for (const r of Array.isArray(raw) ? raw.slice(0, MAX_SEATS) : []) {
          if (seats.size >= MAX_SEATS) break;
          const s = parseSeat(r, network, deps.referees());
          if (s && s.day === day && s.checker === me && !seats.has(seatOf(s))) seats.set(seatOf(s), s);
        }
      }
      await this.retell(day);
      const at = this.plan(day, me), left = (day + 1) * STORAGE_EPOCH_MS - now;
      // Rounds are hourly, so nothing is planned for the last hour and a half.
      for (const h of seats.keys()) at[h] ??= now + Math.floor((deps.random ?? Math.random)() * Math.max(0, left - STORAGE_EPOCH_MS / 16));
      this.save(day, me, at);
      const due = [...seats.values()].filter(s => at[seatOf(s)]! > 0 && at[seatOf(s)]! <= now);
      if (due.length > 0) await deps.findAddresses(due.map(s => s.holder)).catch(() => 0);
      let checked = 0;
      for (const s of due) if (await this.check(s, me, at)) checked++;
      return checked;
    } finally { this.running = false; }
  }

  // A day is paid by what every relay heard, so one that was restarting hears it later; they take a result until the next day is over.
  private untold(): ToldResult[] {
    try { const l = JSON.parse(this.deps.memory.get(UNTOLD) ?? '[]') as unknown; return Array.isArray(l) ? l as ToldResult[] : []; } catch { return []; }
  }
  private keepUntold(l: ToldResult[]): void { this.deps.memory.set(UNTOLD, JSON.stringify(l.slice(-2 * MAX_SEATS))); }
  private async retell(day: number): Promise<void> {
    const all = this.untold();
    if (all.length === 0) return;
    const left: ToldResult[] = [];
    for (const r of all) if (r.day >= day - 1 && !await this.deps.report(r).catch(() => false)) left.push(r);
    this.keepUntold(left);
  }

  private async check(seat: Seat, me: string, at: Record<string, number>): Promise<boolean> {
    const { deps } = this, { network, day, holder } = seat, addr = deps.addrOf(holder);
    // Empty space is asked about once, whatever comes of it: a knock, or the lack of an address, would give the holder an hour to get it ready.
    if (seat.kind === 'filler') { at[seatOf(seat)] = 0; this.save(day, me, at); }
    if (!addr) return false;
    const ask = { seat, to: addr, ts: Date.now() };
    let given: { shelf: DayShelf; pi: string } | undefined;
    const got = await deps.store.askWalk(addr, { ...ask, sig: deps.sign(dayAskPayload(ask), me) }, raw => {
      const shelf = parseDayShelf(raw, network, day, holder);
      if (!shelf || shelf.kind !== seat.kind) throw new Error('its shelf of the day is not signed by it');
      const pi = deps.number(shelf, me);
      given = { shelf, pi };
      at[seatOf(seat)] = 0;
      this.save(day, me, at);
      return pi;
    }).catch((e: unknown) => {
      console.log(`[StorageManager] Drawn check of ${holder.slice(0, 12)}…: not begun${seat.kind === 'filler' ? '' : ', tried again within the hour'} (${e instanceof Error ? e.message : String(e)})`);
      return undefined;
    });
    if (!got || !given) return false;
    const { shelf: s, pi } = given as { shelf: DayShelf; pi: string }, seen = judge(s, me, pi, got);
    const lie = seat.kind === 'filler' && seen.steps ? await fillerLie(network, holder, s.root, seen.steps, Math.random, pause) : null;
    const { verdict, why }: { verdict: Verdict; why: string } = lie ? { verdict: 'fail', why: 'filler that is not what it must be' } : seen;
    const result = signResult({ network, day, holder, checker: me, verdict, shelf: s.root.hash, ms: Math.round(got.ms), bytes: s.root.bytes, why, ...(seat.kind ? { kind: seat.kind } : {}) }, p => deps.sign(p, me)), told: ToldResult = lie ? { ...result, lie } : result;
    if (!await deps.report(told).catch(() => false)) this.keepUntold([...this.untold(), told]);
    console.log(`[StorageManager] Drawn check of ${holder.slice(0, 12)}…${seat.kind === 'free' ? ', free files' : seat.kind ? ', empty space' : ''}: ${verdict}${why ? ` (${why})` : ''}, ${(got.ms / 1000).toFixed(2)} s over ${(s.root.bytes / 1_048_576).toFixed(1)} MB for ${s.root.people} people. Only measured`);
    return true;
  }
}

/** What an answer is worth. Only what the holder signed can be held against it. */
export function judge(shelf: DayShelf, checker: string, pi: string, got: { answer?: Uint8Array; proof?: Uint8Array; ms: number }): { verdict: Verdict; why: string; /** Of a walk that passed. */ steps?: WalkStep[] } {
  const number = numberOfWalk(shelf, checker, pi)!;
  if (!got.answer || got.answer.byteLength !== 96) return { verdict: 'nothing', why: 'no answer' };
  const hash = bytesToHex(got.answer.subarray(0, 32));
  if (answerError(shelf, number, hash, bytesToHex(got.answer.subarray(32)))) return { verdict: 'nothing', why: 'an answer it did not sign' };
  if (got.ms > TIMED_LIMIT_MS) return { verdict: 'nothing', why: 'too late' };
  if (!got.proof) return { verdict: 'nothing', why: 'no proof came' };
  const steps = decodeWalk(got.proof), wrong = !steps ? 'not a proof' : shelf.kind === 'filler' ? fillerWalkError(shelf.holder, shelf.root, number, hash, steps) : walkError(shelf.root, number, hash, steps);
  // Good enough to count failures. Before one costs anything the holder must sign its proof as well: a checker could bend it.
  return wrong ? { verdict: 'fail', why: wrong.replace(/[^a-z0-9 ,:'-]/gi, '').slice(0, 80) } : { verdict: 'pass', why: '', steps: steps! };
}
