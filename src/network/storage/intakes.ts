/**
 * How much each provider got to keep lately, for whose turn it is (engine/content/intake.ts): what the referees counted from every owner's lines, and what
 * this owner just gave, which no relay knows yet; without the second, one evening's files would all go to the same devices.
 *
 * Of the referees' counts the LEAST: one that adds to a count, or is told more than another, sends nobody to the back alone. It can still leave out whom it
 * likes and have them picked first, as the holders that hide what they got do (sim/placement.ts); even spread and free space bound both.
 *
 * How much each person was SHOWN to keep, for how far an offer is believed: the one in the MIDDLE of what the referees say. Neither one that boasts for a friend nor one
 * that hides what an honest device keeps changes it alone (of two, the lower).
 *
 * How many people are steady, and which devices: the middle one again. A relay that has not watched for a week counts as one that knows of none.
 *
 * And who is to get nothing new, for not passing its checks while it was there: only as ALL referees say, or one of them could shut people out.
 */
import { gotPayload, intakeAfter, intakeAt, type GotAnswer, type Intake } from '../../engine/content/intake';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { verify } from '../../engine/core/keys';

/** A referee may say anything; more than this (a petabyte) would only take longer to be forgotten. */
const MAX_BYTES = 1024 ** 5;
const CLOCK_MS = 10 * 60_000;
/** How long what one was shown to keep is believed after a referee last said it: a relay may be away for a weekend. ASSUMED. */
const KEPT_MS = 3 * STORAGE_EPOCH_MS;

export interface IntakesDeps { network: () => string; referees: () => ReadonlySet<string> }

export class Intakes {
  private readonly given = new Map<string, Intake>();
  /** Account → referee → its last count, with what was given from here since. */
  private readonly counted = new Map<string, Map<string, Intake>>();
  /** Referee → the accounts it said are to get nothing new, and when. */
  private readonly out = new Map<string, Map<string, number>>();
  /** Referee → account → what it said its person was shown to keep, and when. */
  private readonly kept = new Map<string, Map<string, { bytes: number; at: number }>>();
  /** Referee → how many people it said are steady, which of the accounts it was asked about are not or are, and when. */
  private readonly steady = new Map<string, { people: number; at: number; of: Map<string, number> }>();
  constructor(private readonly deps: IntakesDeps) {}

  /** One relay's answer about the accounts it was `asked` for. */
  heard(raw: unknown, asked: readonly string[], now = Date.now()): void {
    const a = raw as GotAnswer | null | undefined;
    if (!a || typeof a !== 'object' || typeof a.by !== 'string' || !this.deps.referees().has(a.by) || !(Math.abs(now - a.ts) <= CLOCK_MS)) return;
    if (!Array.isArray(a.of) || a.of.length > asked.length || !Array.isArray(a.out) || !Array.isArray(a.kept) || a.kept.length > asked.length || typeof a.sig !== 'string') return;
    if (a.steady !== null && !(Number.isSafeInteger(a.steady?.people) && a.steady.people >= 0 && Array.isArray(a.steady.of))) return;
    try { if (!verify(a.sig, gotPayload(this.deps.network(), asked, a), a.by)) return; } catch { return; }
    const on = this.steady.get(a.by) ?? { people: 0, at: now, of: new Map<string, number>() };
    this.steady.set(a.by, on);
    on.people = a.steady?.people ?? 0;
    on.at = now;
    for (const pub of asked) if (a.steady?.of.includes(pub)) on.of.set(pub, now); else on.of.delete(pub);
    const counts = (xs: GotAnswer['of']) => new Map(xs.filter(x => Array.isArray(x) && typeof x[1] === 'number' && x[1] > 0));
    const said = counts(a.of), shown = counts(a.kept), kept = this.kept.get(a.by) ?? new Map<string, { bytes: number; at: number }>();
    this.kept.set(a.by, kept);
    const out = this.out.get(a.by) ?? new Map<string, number>();
    this.out.set(a.by, out);
    for (const pub of asked) {
      if (a.out.includes(pub)) out.set(pub, now); else out.delete(pub);
      if (shown.has(pub)) kept.set(pub, { bytes: Math.min(shown.get(pub)!, MAX_BYTES), at: now }); else kept.delete(pub);
      const m = this.counted.get(pub) ?? new Map<string, Intake>();
      this.counted.set(pub, m.set(a.by, { bytes: Math.min(said.get(pub) ?? 0, MAX_BYTES), at: now }));
    }
  }

  gave(pubs: readonly string[], bytes: number, now = Date.now()): void {
    if (bytes > 0) for (const pub of pubs) {
      this.given.set(pub, intakeAfter(this.given.get(pub), bytes, now));
      for (const [by, i] of this.counted.get(pub) ?? []) this.counted.get(pub)!.set(by, intakeAfter(i, bytes, now));
    }
  }

  of(pub: string, now = Date.now()): number {
    const counts = [...this.counted.get(pub)?.values() ?? []].map(i => intakeAt(i, now));
    return Math.max(intakeAt(this.given.get(pub), now), counts.length > 0 ? Math.min(...counts) : 0);
  }

  /** Bytes its person was shown to keep for others. A referee that said nothing for {@link KEPT_MS} counts as one that knows of none. */
  shown(pub: string, now = Date.now()): number {
    return this.middle(r => { const k = this.kept.get(r)?.get(pub); return k && now - k.at < KEPT_MS ? k.bytes : 0; });
  }

  /** How many people have a device that is on most of the time. */
  steadyPeople(now = Date.now()): number {
    return this.middle(r => { const s = this.steady.get(r); return s && now - s.at < KEPT_MS ? s.people : 0; });
  }
  /** Is this device on most of the time? */
  isSteady(pub: string, now = Date.now()): boolean { return this.middle(r => +(now - (this.steady.get(r)?.of.get(pub) ?? -Infinity) < KEPT_MS)) === 1; }

  /** Of two referees the lower. */
  private middle(of: (referee: string) => number): number {
    const all = [...this.deps.referees()].map(of).sort((a, b) => a - b);
    return all[(all.length - 1) >> 1] ?? 0;
  }

  /** A day old at most: a relay that has nothing to say any more says nothing. */
  isOut(pub: string, now = Date.now()): boolean {
    const referees = [...this.deps.referees()];
    return referees.length > 0 && referees.every(r => now - (this.out.get(r)?.get(pub) ?? -Infinity) < STORAGE_EPOCH_MS);
  }

  sweep(isKnown: (pub: string) => boolean, now = Date.now()): void {
    for (const [pub, i] of this.given) if (intakeAt(i, now) === 0 || !isKnown(pub)) this.given.delete(pub);
    for (const [pub, m] of this.counted) if (!isKnown(pub) || [...m.values()].every(i => intakeAt(i, now) === 0)) this.counted.delete(pub);
    for (const m of this.out.values()) for (const [pub, at] of m) if (!isKnown(pub) || now - at >= STORAGE_EPOCH_MS) m.delete(pub);
    for (const m of this.kept.values()) for (const [pub, k] of m) if (!isKnown(pub) || now - k.at >= KEPT_MS) m.delete(pub);
    for (const { of: m } of this.steady.values()) for (const [pub, at] of m) if (!isKnown(pub) || now - at >= KEPT_MS) m.delete(pub);
  }
}
