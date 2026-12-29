/**
 * How much each provider got to keep lately, for whose turn it is (engine/content/intake.ts): what the relays counted from every owner's lines, and what
 * this owner just gave, which no relay knows yet; without the second, one evening's files would all go to the same devices.
 */
import { intakeAfter, intakeAt, intakeAtLeast, type Intake } from '../../engine/content/intake';

/** A relay may say anything; more than this (a petabyte) would only take longer to be forgotten. */
const MAX_BYTES = 1024 ** 5;

export class Intakes {
  private readonly by = new Map<string, Intake>();

  /** One relay's answer, `[[pub, bytes], …]`, about the accounts it was `asked` for. */
  heard(raw: unknown, asked: readonly string[], now = Date.now()): void {
    if (!Array.isArray(raw)) return;
    for (const x of raw.slice(0, asked.length)) {
      const [pub, bytes] = Array.isArray(x) ? x as [unknown, unknown] : [];
      if (typeof pub === 'string' && typeof bytes === 'number' && bytes > 0 && asked.includes(pub)) this.by.set(pub, intakeAtLeast(this.by.get(pub), Math.min(bytes, MAX_BYTES), now));
    }
  }

  gave(pubs: readonly string[], bytes: number, now = Date.now()): void {
    if (bytes > 0) for (const pub of pubs) this.by.set(pub, intakeAfter(this.by.get(pub), bytes, now));
  }

  of(pub: string, now = Date.now()): number {
    return intakeAt(this.by.get(pub), now);
  }

  sweep(isKnown: (pub: string) => boolean, now = Date.now()): void {
    for (const [pub, i] of this.by) if (intakeAt(i, now) === 0 || !isKnown(pub)) this.by.delete(pub);
  }
}
