/**
 * A shelf this device signed for today (engine/content/day-check.ts), and how it is walked for whoever is drawn: of files others pay for, of free ones (day-shelf.ts), or of filler
 * (filler.ts). What is on it, and how it outlives a restart, is for the class above it.
 */

import { hexToBytes } from '../../engine/core/hash';
import { dayOf } from '../../engine/content/checker-draw';
import { encodeWalk, numberOfWalk, parseSeat, signAnswer, type DayShelf, type Seat, type ShelfKind } from '../../engine/content/day-check';
import type { Shelf } from '../../engine/content/shelf-root';
import type { SmokeStore } from '../smoke-store';
import type { Walk } from '../smoke/timed';
import { verifyStorageMsg } from '../storage-signing';
import { SHELF_CLOCK_MS } from './shelf-gate';

export interface DayAsk { seat: Seat; to: string; ts: number; sig: string }
export const dayAskPayload = (q: Omit<DayAsk, 'sig'>): string => `day-ask-v1|${q.seat.sig}|${q.to}|${q.ts}`;

export interface SignedShelfDeps {
  store: Pick<SmokeStore, 'getSmokeHostname'>;
  network: () => string;
  /** The provider account served from this device. */
  me: () => string | undefined;
  sign: (payload: string, me: string) => string;
  referees: () => ReadonlySet<string>;
}

type Read = Parameters<Walk>[1];

export abstract class SignedShelf {
  private current?: { day: number; me: string; signed: DayShelf; shelf: Shelf };
  /** Whom today's shelf was walked for: each person and each relay once, or one could have it walked and proved all day. */
  private readonly answered = new Set<string>();
  constructor(private readonly base: SignedShelfDeps, protected readonly kind: ShelfKind | undefined) {}

  /** The path of a piece in its block. */
  protected abstract path(cid: string, index: number): Promise<string[]>;
  /** Where its blocks are read; `blocks` is the store's own way. */
  protected reader(blocks: Read): Read { return blocks; }

  protected use(day: number, me: string, signed: DayShelf, shelf: Shelf): void {
    this.current = { day, me, signed, shelf };
    this.answered.clear();
  }

  /** The shelf signed for this day, if there is one. */
  signedOn(day: number): DayShelf | undefined { return this.current?.day === day ? this.current.signed : undefined; }

  /** Once for each `who`. Undefined: no such shelf, a number that is none, or a piece that cannot be read. */
  private async walkFor(who: string, checker: string, pi: string, read: Read, late: () => boolean): ReturnType<Walk> {
    const today = this.current;
    if (!today) return undefined;
    const { shelf, signed, me } = today, number = numberOfWalk(signed, checker, pi);
    if (!number || this.answered.has(who)) return undefined;
    this.answered.add(who);
    const walked = await shelf.walk(number, this.reader(read), late);
    if (!walked) return undefined;
    const answer = hexToBytes(walked.hash + signAnswer(signed, number, walked.hash, p => this.base.sign(p, me)));
    return { answer, heavy: true, proof: async () => encodeWalk(await shelf.prove(walked.read, (cid, i) => this.path(cid, i))) };
  }

  /** For a relay that checks by itself (own-check.ts). */
  walkForRelay(day: number, relay: string, pi: string, read: Read, late: () => boolean): ReturnType<Walk> {
    if (!this.signedOn(day) || !this.base.referees().has(relay)) return Promise.resolve(undefined);
    return this.walkFor(`relay ${relay}`, relay, pi, read, late);
  }

  /** Whom it is walked for, and how; undefined: not drawn, not for this device, or no such shelf today. */
  async admit(raw: unknown, now = Date.now()): Promise<{ who: string; tell: DayShelf; walk: Walk } | undefined> {
    const q = raw as DayAsk | null, { base } = this, me = base.me(), today = this.current;
    const seat = parseSeat(q?.seat, base.network(), base.referees());
    if (!q || !seat || !me || seat.kind !== this.kind || seat.holder !== me || seat.day !== dayOf(now) || this.answered.has(seat.person) || !today || today.day !== seat.day || today.me !== me) return undefined;
    if (typeof q.ts !== 'number' || Math.abs(now - q.ts) > SHELF_CLOCK_MS || q.to !== await base.store.getSmokeHostname()) return undefined;
    if (!verifyStorageMsg(q.sig, dayAskPayload({ seat, to: q.to, ts: q.ts }), seat.checker)) return undefined;
    return { who: this.kind ? `${seat.person} ${this.kind}` : seat.person, tell: today.signed, walk: (pi, read, late) => this.walkFor(seat.person, seat.checker, pi, read, late) };
  }
}

/** Each relay's word on a shelf handed to it; `told`: those that have it. The rest are asked again the next round. */
export function noteTold(day: number, told: Set<string>, answers: ReadonlyArray<[relay: string, answer: string | undefined]>): void {
  for (const [relay, answer] of answers) {
    if (answer === undefined || told.has(relay)) continue;
    if (answer === 'stored' || answer === 'known') told.add(relay);
    else console.warn(`[StorageManager] ${relay} did not take the shelf of day ${day}: ${answer}`);
  }
}
