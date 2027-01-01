/**
 * What is signed when a drawn person checks a holder on a day (docs/research/2026-12-29/check-to-payment.md §4), and an answer's form on the wire. **Only
 * logged:** nothing is paid or lost by it yet.
 *
 *   seat    a relay to the checker: you are drawn for this holder today. The holder needs no list of the day to know whom to answer.
 *   shelf   the holder, once a day: the root over all it keeps (shelf-root.ts).
 *   number  the checker's one VRF value for that shelf: neither can choose it, and there is no second.
 *   answer  the holder, over the hash its walk ended in: what it said it cannot take back.
 *   result  the checker, to the relays.
 *
 * `kind` in any of them: another shelf than the one that is paid. `free`: the files nobody pays the holder for, asked about once a week (checker-draw.ts → isFreeDay); nothing is lost
 * by it. `filler`: its empty space (filler.ts), every day. It is under every signature, so no shelf can pass for another.
 */

import { concatBytes, hashHex, hexToBytes, utf8ToBytes, type Hex } from '../core/hash.js';
import { sign, verify } from '../core/keys.js';
import { vrfProve, vrfVerify } from '../consensus/vrf.js';
import { WALK_STEPS, type ShelfRoot, type WalkStep } from './shelf-root.js';

const KEY = /^0[23][0-9a-f]{64}$/, HASH = /^[0-9a-f]{64}$/, SIG = /^[0-9a-f]{128}$/;
const isDay = (d: unknown): d is number => Number.isSafeInteger(d) && (d as number) >= 0;
const signed = (sig: unknown, payload: string, by: Hex): boolean => typeof sig === 'string' && SIG.test(sig) && verify(sig, payload, by);

/** A device asks a relay which holders it is drawn for; `ts`: its clock, so an answer cannot be asked for again by others for ever. */
export const mySeatsPayload = (network: string, checker: Hex, ts: number): string => `my-seats-v1|${network}|${checker}|${ts}`;

/** A holder asks a relay that checks by itself: now? (relay/own-checks.ts) Names the relay, or whoever got it could use up the day's one number at another. */
export const ownAskPayload = (network: string, relay: Hex, holder: Hex, ts: number, kind?: ShelfKind): string => `own-ask-v2|${network}|${relay}|${holder}|${ts}${tail({ kind })}`;

export type ShelfKind = 'free' | 'filler';
/** Kept only when it is one, so a record has one form. */
export const kindOf = (x: { kind?: unknown } | null | undefined): { kind?: ShelfKind } => (x?.kind === 'free' || x?.kind === 'filler' ? { kind: x.kind } : {});
const tail = (x: { kind?: ShelfKind | undefined }): string => (x.kind ? `|${x.kind}` : '');

export interface Seat { network: string; day: number; holder: Hex; checker: Hex; /** The checker's. */ person: Hex; referee: Hex; kind?: ShelfKind; sig: string }
const seatPayload = (s: Omit<Seat, 'sig'>): string => `seat-v1|${s.network}|${s.day}|${s.holder}|${s.checker}|${s.person}|${s.referee}${tail(s)}`;
export function signSeat(s: Omit<Seat, 'sig' | 'referee'>, referee: { pub: Hex; priv: Hex }): Seat {
  const seat = { ...s, referee: referee.pub };
  return { ...seat, sig: sign(seatPayload(seat), referee.priv) };
}
export function parseSeat(raw: unknown, network: string, referees: ReadonlySet<Hex>): Seat | null {
  const s = raw as Seat | null;
  if (!s || s.network !== network || !isDay(s.day) || ![s.holder, s.checker, s.person].every(k => typeof k === 'string' && KEY.test(k)) || !referees.has(s.referee)) return null;
  const { day, holder, checker, person, referee, sig } = s, seat = { network, day, holder, checker, person, referee, ...kindOf(s) };
  return signed(sig, seatPayload(seat), referee) ? { ...seat, sig } : null;
}

export interface DayShelf { network: string; day: number; holder: Hex; root: ShelfRoot; kind?: ShelfKind; sig: string }
const shelfPayload = (s: Omit<DayShelf, 'sig'>): string => `shelf-day-v1|${s.network}|${s.day}|${s.holder}|${s.root.hash}|${s.root.people}|${s.root.bytes}${tail(s)}`;
export const signDayShelf = (s: Omit<DayShelf, 'sig'>, signer: (payload: string) => string): DayShelf => ({ ...s, sig: signer(shelfPayload(s)) });
export function parseDayShelf(raw: unknown, network: string, day: number, holder: Hex): DayShelf | null {
  const s = raw as DayShelf | null, r = s?.root;
  if (!s || !r || s.network !== network || s.day !== day || s.holder !== holder || typeof r.hash !== 'string' || !HASH.test(r.hash)) return null;
  if (![r.people, r.bytes].every(n => Number.isSafeInteger(n) && n > 0)) return null;
  const shelf = { network, day, holder, root: { hash: r.hash, people: r.people, bytes: r.bytes }, ...kindOf(s) };
  return signed(s.sig, shelfPayload(shelf), holder) ? { ...shelf, sig: s.sig } : null;
}

const numberInput = (s: DayShelf): Uint8Array => hexToBytes(hashHex(utf8ToBytes(`walk-number-v1|${shelfPayload(s)}`)));
export const giveNumber = (s: DayShelf, checkerPriv: Hex): Hex => vrfProve(checkerPriv, numberInput(s)).pi;
/** What the walk starts from, or null when this is not this checker's value for this shelf. */
export const numberOfWalk = (s: DayShelf, checker: Hex, pi: unknown): Hex | null =>
  (typeof pi === 'string' && pi.length <= 200 ? vrfVerify(checker, numberInput(s), pi) : null);

const answerPayload = (s: DayShelf, number: Hex, hash: Hex): string => `walk-answer-v1|${s.sig}|${number}|${hash}`;
export const signAnswer = (s: DayShelf, number: Hex, hash: Hex, signer: (payload: string) => string): string => signer(answerPayload(s, number, hash));
export const answerError = (s: DayShelf, number: Hex, hash: unknown, sig: unknown): boolean =>
  typeof hash !== 'string' || !HASH.test(hash) || !signed(sig, answerPayload(s, number, hash), s.holder);

/** `fail`: what it signed is wrong. `nothing`: no answer, or not in time: a relay in between could cause that, so it is no failure. */
export type Verdict = 'pass' | 'fail' | 'nothing';
export interface CheckResult {
  network: string; day: number; holder: Hex; checker: Hex; verdict: Verdict; /** Of the signed shelf; of two results only the same one counts together. */ shelf: Hex; ms: number; bytes: number; why: string; kind?: ShelfKind; sig: string;
}
const resultPayload = (r: Omit<CheckResult, 'sig'>): string => `check-result-v1|${r.network}|${r.day}|${r.holder}|${r.checker}|${r.verdict}|${r.shelf}|${r.ms}|${r.bytes}|${r.why}${tail(r)}`;
export const signResult = (r: Omit<CheckResult, 'sig'>, signer: (payload: string) => string): CheckResult => ({ ...r, sig: signer(resultPayload(r)) });
export function parseResult(raw: unknown, network: string): CheckResult | null {
  const r = raw as CheckResult | null;
  if (!r || r.network !== network || !isDay(r.day) || ![r.holder, r.checker].every(k => typeof k === 'string' && KEY.test(k))) return null;
  if (!['pass', 'fail', 'nothing'].includes(r.verdict) || typeof r.shelf !== 'string' || !HASH.test(r.shelf) || typeof r.why !== 'string' || !/^[a-z0-9 ,:'-]{0,80}$/i.test(r.why)) return null;
  if (![r.ms, r.bytes].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const { day, holder, checker, verdict, shelf, ms, bytes, why, sig } = r, out = { network, day, holder, checker, verdict, shelf, ms, bytes, why, ...kindOf(r) };
  return signed(sig, resultPayload(out), checker) ? { ...out, sig } : null;
}

// ── The steps on the wire: their JSON, then the pieces one after another ─────

/** 100 steps over a shelf of 1,000 people are about 450 KB. */
export const MAX_WALK_BYTES = 2 * 1024 * 1024;
export function encodeWalk(steps: readonly WalkStep[]): Uint8Array {
  const text = utf8ToBytes(JSON.stringify(steps.map(s => ({ ...s, piece: s.piece.length })))), size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, text.length);
  return concatBytes(size, text, ...steps.map(s => s.piece));
}
/** Only cut up; whether it is a walk says shelf-root.ts → walkError, which takes anything. */
export function decodeWalk(bytes: Uint8Array): WalkStep[] | null {
  if (bytes.length < 4 || bytes.length > MAX_WALK_BYTES) return null;
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  let raw: unknown, at = 4 + n;
  if (at > bytes.length) return null;
  try { raw = JSON.parse(new TextDecoder().decode(bytes.subarray(4, at))); } catch { return null; }
  if (!Array.isArray(raw) || raw.length !== WALK_STEPS) return null;
  const steps: WalkStep[] = [];
  for (const s of raw as Array<{ piece?: unknown } | null>) {
    const len = s?.piece;
    if (!Number.isSafeInteger(len) || (len as number) < 0 || at + (len as number) > bytes.length) return null;
    steps.push({ ...s, piece: bytes.subarray(at, at += len as number) } as unknown as WalkStep);
  }
  return at === bytes.length ? steps : null;
}
