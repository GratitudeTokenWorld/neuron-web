/**
 * How much each provider got to keep lately, for whose turn it is (engine/content/intake.ts): what the referees counted from every owner's lines, and what
 * this owner just gave, which no relay knows yet; without the second, one evening's files would all go to the same devices.
 *
 * Of the referees' counts the LEAST: one that adds to a count, or is told more than another, sends nobody to the back alone. It can still leave out whom it
 * likes and have them picked first, as the holders that hide what they got do (sim/placement.ts); even spread and free space bound both.
 */
import { gotPayload, intakeAfter, intakeAt, type GotAnswer, type Intake } from '../../engine/content/intake';
import { verify } from '../../engine/core/keys';

/** A referee may say anything; more than this (a petabyte) would only take longer to be forgotten. */
const MAX_BYTES = 1024 ** 5;
const CLOCK_MS = 10 * 60_000;

export interface IntakesDeps { network: () => string; referees: () => ReadonlySet<string> }

export class Intakes {
  private readonly given = new Map<string, Intake>();
  /** Account → referee → its last count, with what was given from here since. */
  private readonly counted = new Map<string, Map<string, Intake>>();
  constructor(private readonly deps: IntakesDeps) {}

  /** One relay's answer about the accounts it was `asked` for. */
  heard(raw: unknown, asked: readonly string[], now = Date.now()): void {
    const a = raw as GotAnswer | null | undefined;
    if (!a || typeof a !== 'object' || typeof a.by !== 'string' || !this.deps.referees().has(a.by) || !(Math.abs(now - a.ts) <= CLOCK_MS)) return;
    if (!Array.isArray(a.of) || a.of.length > asked.length || typeof a.sig !== 'string') return;
    try { if (!verify(a.sig, gotPayload(this.deps.network(), asked, a.ts, a.of), a.by)) return; } catch { return; }
    const said = new Map(a.of.filter(x => Array.isArray(x) && typeof x[1] === 'number' && x[1] > 0));
    for (const pub of asked) {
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

  sweep(isKnown: (pub: string) => boolean, now = Date.now()): void {
    for (const [pub, i] of this.given) if (intakeAt(i, now) === 0 || !isKnown(pub)) this.given.delete(pub);
    for (const [pub, m] of this.counted) if (!isKnown(pub) || [...m.values()].every(i => intakeAt(i, now) === 0)) this.counted.delete(pub);
  }
}
