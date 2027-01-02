/**
 * Who is still taking in an own file, by its own signed word. Without it the owner's repair loop asks ten others after 25 seconds, and again and again, while the first ten share its
 * line: a film went to several times as many people as it needs, each slower than the last (still-coming.test.ts).
 *
 * The word is believed only while the number of parts rises, only from who was asked, and it makes nobody a holder: that stays the receipt's and the checks' affair (confirmed-holders.ts).
 * Who lies with it holds one place for a day; the owner has its own copy meanwhile, and without one enough others are needed first (storage-manager.ts).
 */

const MINUTE = 60_000;
/** Without another part for so long, it is not coming any more. DERIVED: past the 13 minutes a holder gives one part (cache-intake.ts → fetchFor). */
export const STALLED_MS = 15 * MINUTE;
/** Nor after this, however it goes. ASSUMED: ten copies of 16 GB at 20 Mbit/s take 18 hours. */
export const COMING_MAX_MS = 24 * 60 * MINUTE;
const CLOCK_MS = 10 * MINUTE;

/** `have`: parts of it that are here. */
export interface ComingWord { cid: string; ownerPub: string; providerPub: string; have: number; timestamp: number; signature: string }
export const comingPayload = (network: string, w: Omit<ComingWord, 'signature'>): string =>
  'coming-v1:' + JSON.stringify([network, w.cid, w.ownerPub, w.providerPub, w.have, w.timestamp]);

interface Entry { have: number; at: number; since: number }

export interface ComingDeps {
  network: () => string;
  /** Of an own file: who was asked and is no holder yet, and of how many blocks a holder has. Undefined: not an own file. */
  file: (cid: string) => { owner: string; awaits: (pub: string) => boolean; blocks: number } | undefined;
  verify: (signature: string, payload: string, pub: string) => boolean;
}

export class Coming {
  /** File → who said so. Goes with the file, with whoever is no longer awaited, and a day after the last word that counted. */
  private readonly files = new Map<string, Map<string, Entry>>();
  constructor(private readonly deps: ComingDeps) {}

  heard(raw: unknown, now = Date.now()): void {
    const w = raw as Partial<ComingWord> | null;
    if (!w || typeof w.cid !== 'string' || typeof w.providerPub !== 'string' || typeof w.signature !== 'string' || !Number.isSafeInteger(w.have) || w.have! < 0) return;
    const file = this.deps.file(w.cid);
    if (!file || file.owner !== w.ownerPub || !file.awaits(w.providerPub) || !(Math.abs(now - w.timestamp!) <= CLOCK_MS)) return;
    const of = this.files.get(w.cid) ?? new Map<string, Entry>(), had = of.get(w.providerPub), have = Math.min(w.have!, file.blocks);
    if (had && have <= had.have) return;       // nothing new: not worth a signature check
    if (!this.deps.verify(w.signature, comingPayload(this.deps.network(), w as ComingWord), w.providerPub)) return;
    of.set(w.providerPub, { have, at: now, since: had?.since ?? now });
    this.files.set(w.cid, of);
  }

  /** Who is getting on with it. */
  of(cid: string, now = Date.now()): string[] {
    const file = this.deps.file(cid);
    return file ? [...this.files.get(cid) ?? []].filter(([p, e]) => file.awaits(p) && now - e.at < STALLED_MS && now - e.since < COMING_MAX_MS).map(([p]) => p) : [];
  }

  /** Who stopped is remembered for a while: else it could begin its day anew with the next word. */
  sweep(now = Date.now()): void {
    for (const [cid, of] of this.files) {
      const file = this.deps.file(cid);
      for (const [p, e] of of) if (!file?.awaits(p) || now - e.at >= COMING_MAX_MS) of.delete(p);
      if (of.size === 0) this.files.delete(cid);
    }
  }
}
