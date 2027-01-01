/**
 * The holder's side of a day (engine/content/day-pay.ts, day-check.ts; docs/research/2026-12-29/check-to-payment.md §2, §4, §5). Once a day it signs one
 * root over the lines its owners gave the relays, hands it to every relay, and walks it for whoever is drawn: a person, or a relay while there are few.
 *
 * Only lines that every relay shows alike, that are paid for, and that what is here comes to are on it: one more or less and a relay finds another root, and the day pays nothing.
 * The shelf is on disk before it is signed for: a restart must not sign a second one.
 */

import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { dayOf } from '../../engine/content/checker-draw';
import { signDayShelf, type DayShelf } from '../../engine/content/day-check';
import { lineOnShelf, MAX_SHELF_LINES, onShelf, type HeldLine, type ShelfPost } from '../../engine/content/day-pay';
import { Shelf, type ShelfBlock } from '../../engine/content/shelf-root';
import type { SmokeStore } from '../smoke-store';
import type { LineBook } from './line-book';
import type { PieceNotes } from './piece-notes';
import { noteTold, SignedShelf, type SignedShelfDeps } from './signed-shelf';

export interface DayShelfDeps extends SignedShelfDeps {
  store: Pick<SmokeStore, 'isStarted' | 'listCached' | 'notes' | 'besideChecks' | 'getSmokeHostname' | 'dropGoing'>;
  pieces: Pick<PieceNotes, 'round' | 'path'>;
  book: Pick<LineBook, 'blocksFor' | 'named' | 'forget'>;
  /** The lines this account has at each referee; undefined when one did not answer. */
  lines: (me: string) => Promise<HeldLine[][] | undefined>;
  /** The files here that are on a line all relays show alike, paid for or free, and those on one that only some show. */
  listed?: (files: ReadonlySet<string>, doubtful: ReadonlySet<string>, day: number) => Promise<void>;
  /** For the shelf of files nobody pays for, which is laid once a week: is today that day? Undefined: not known yet. */
  freeDay?: (me: string) => Promise<boolean | undefined>;
  /** What each referee says to the shelf, by its address; undefined: no answer. */
  post: (p: ShelfPost) => Promise<Array<[relay: string, answer: string | undefined]>>;
}

interface Kept { day: number; me: string; network: string; salt: string; lines: Array<{ line: HeldLine; blocks: string[] }>; signed: DayShelf }

/** The lines all relays show alike: their newest from each owner. */
export function linesOfAll(answers: ReadonlyArray<readonly HeldLine[]>): HeldLine[] {
  const [first, ...rest] = answers.map(a => new Map(a.map(l => [`${l.owner} ${l.part}`, l])));
  return [...first ?? []].filter(([key, l]) => rest.every(m => {
    const o = m.get(key);
    return o?.number === l.number && o.person === l.person && o.filesRoot === l.filesRoot && o.bytes === l.bytes;
  })).map(([key, l]) => (rest.some(m => m.get(key)!.free) ? { ...l, free: true as const } : l));
}

/** Persons, and their share, whose lines are missing at some relay before that is the relay's doing and not theirs. ASSUMED: far above what churn makes. */
const DIFFER_LEAST = 3, DIFFER_OF = 5;
/** A relay leaves lines out: what only the others show counts then as shown by all, for keeping the files, never for pay (room.ts). */
export function relaysDiffer(answers: ReadonlyArray<readonly HeldLine[]>, alike: readonly HeldLine[]): boolean {
  const key = (l: HeldLine) => `${l.owner} ${l.part}`, same = new Set(alike.map(key)), all = new Set<string>(), missing = new Set<string>();
  for (const l of answers.flat()) { if (l.bytes === 0) continue; all.add(l.person); if (!same.has(key(l))) missing.add(l.person); }
  return missing.size >= DIFFER_LEAST && missing.size * DIFFER_OF > all.size;
}

export class DayShelfKeeper extends SignedShelf {
  private today?: { kept: Kept; blocks: Set<string>; told: Set<string> };
  /** Person → bytes of theirs on the shelf laid last: a relay counts nothing else as shown (relay/day-pay.ts → shownIn). */
  private of = new Map<string, number>();
  /** The day whose signed shelf cannot be laid out again. */
  private lost?: number;
  /** The last day this was asked for on; before the first time nobody knows whether a shelf was signed. */
  private looked?: number;
  private running = false;
  constructor(private readonly deps: DayShelfDeps) { super(deps, deps.freeDay ? 'free' : undefined); }
  protected path(cid: string, index: number): Promise<string[]> { return this.deps.pieces.path(cid, index); }
  private get free(): boolean { return this.deps.freeDay !== undefined; }
  /** Its name on disk. */
  private get note(): string { return this.free ? 'free' : 'current'; }

  /** What is kept here for others and was on a shelf: at most `ofOne` for each person. */
  shownBytes(ofOne: number): number { return [...this.of.values()].reduce((n, b) => n + Math.min(b, ofOne), 0); }

  /** May this block still be asked for today? Also while that is not known, just after the start. */
  has(cid: string, now = Date.now()): boolean {
    const day = dayOf(now);
    if (this.today?.kept.day === day) return this.today.blocks.has(cid);
    return this.looked === undefined && this.deps.me() !== undefined;
  }

  async round(now = Date.now()): Promise<void> {
    if (this.running || !this.deps.me() || !this.deps.store.isStarted()) return;
    this.running = true;
    try {
      const day = dayOf(now), me = this.deps.me()!;
      if (!this.signedOn(day) && this.lost !== day) await this.open(day, me);
      this.looked = day;
      // Once for both shelves, by the one that is laid each day.
      if (!this.free) {
        await this.deps.store.dropGoing();
        await this.deps.pieces.round(await this.deps.store.listCached(), cid => this.has(cid, now));
      }
      if (!this.signedOn(day) && this.lost !== day && this.free && await this.deps.freeDay!(me) !== true) return;
      if (!this.signedOn(day) && this.lost !== day && this.deps.me() === me && dayOf(Date.now()) <= day) await this.lay(day, me);
      await this.tell(day);
    } finally { this.running = false; }
  }

  private build(lines: ReadonlyArray<{ line: HeldLine; blocks: ShelfBlock[] }>, me: string, network: string, salt: string): Promise<Shelf> {
    // The same as engine/content/day-pay.ts → shelfLines, which a relay makes of its own lines.
    return this.deps.store.besideChecks.alone(() => new Shelf(lines.map(({ line: l, blocks }) => ({   // a second for 100,000 blocks
      person: onShelf(salt, l.person), ...lineOnShelf(network, me, salt, l), blocks,
    }))));
  }

  /** The one signed before a restart; when it cannot be laid out again there is no second one that day. */
  private async open(day: number, me: string): Promise<void> {
    const raw = await this.deps.store.notes.read('day-shelf', this.note);
    if (!raw || raw.byteLength === 0) return;
    let kept: Kept;
    try { kept = JSON.parse(new TextDecoder().decode(raw)) as Kept; } catch { return; }
    if (kept.me !== me || kept.network !== this.deps.network()) return;
    if (kept.day !== day) { if (this.of.size === 0) this.count(kept.lines.map(l => l.line)); return; }   // the free one is laid once a week, and counts until the next
    const lines: Array<{ line: HeldLine; blocks: ShelfBlock[] }> = [];
    for (const l of kept.lines) {
      const blocks = await this.deps.book.named(l.line.owner, l.blocks);
      if (!blocks) { this.lost = day; return; }
      lines.push({ line: l.line, blocks });
    }
    this.count(lines.map(l => l.line));
    const shelf = await this.build(lines, me, kept.network, kept.salt).catch(() => undefined);
    if (shelf?.root.hash === kept.signed?.root?.hash && shelf) this.put(kept, shelf); else this.lost = day;
  }

  private put(kept: Kept, shelf: Shelf): void {
    this.today = { kept, blocks: new Set(kept.lines.flatMap(l => l.blocks)), told: new Set() };
    this.use(kept.day, kept.me, kept.signed, shelf);
  }

  private async lay(day: number, me: string): Promise<void> {
    const { store, book } = this.deps, network = this.deps.network(), salt = bytesToHex(randomBytes(16));
    const shown = await this.deps.lines(me);
    if (!shown) return;   // this day pays only once all have the shelf
    const all = linesOfAll(shown).filter(l => !this.free || l.free);
    const lines: Array<{ line: HeldLine; blocks: ShelfBlock[] }> = [];
    const listed = new Set<string>();
    let unlike = 0, more = 0;
    for (const line of all.sort((a, b) => b.bytes - a.bytes)) {
      const got = await book.blocksFor(line);
      if (!got) { unlike++; continue; }
      for (const f of got.files) listed.add(f);
      if (line.free && !this.free) continue;
      if (lines.length < MAX_SHELF_LINES) lines.push({ line, blocks: got.blocks }); else more++;
    }
    this.count(lines.map(l => l.line));
    if (!this.free) await this.noteListed(shown, all, listed, day);
    if (unlike + more > 0) console.log(`[StorageManager] ${unlike} line(s) are not what is here, ${more} too many: not on today's shelf${this.free ? ' of free files' : ''}`);
    if (lines.length === 0) return;
    const shelf = await this.build(lines, me, network, salt);
    const signed = signDayShelf({ network, day, holder: me, root: shelf.root, ...(this.free ? { kind: 'free' as const } : {}) }, p => this.deps.sign(p, me));
    const kept: Kept = { day, me, network, salt, lines: lines.map(l => ({ line: l.line, blocks: l.blocks.map(b => b.cid) })), signed };
    await store.notes.write('day-shelf', this.note, new TextEncoder().encode(JSON.stringify(kept)));
    this.put(kept, shelf);
    console.log(`[StorageManager] Shelf of ${this.free ? 'free files, ' : ''}day ${day} signed: ${(shelf.root.bytes / 1_048_576).toFixed(1)} MB for ${shelf.root.people} people, ${lines.length} line(s)`);
  }

  private count(lines: readonly HeldLine[]): void {
    this.of = new Map();
    for (const l of lines) this.of.set(l.person, (this.of.get(l.person) ?? 0) + l.bytes);
  }

  /** Which files here are on somebody's line, and which only some relays show (room.ts). */
  private async noteListed(shown: HeldLine[][], all: readonly HeldLine[], listed: Set<string>, day: number): Promise<void> {
    const { book } = this.deps;
    const doubtful = new Set<string>(), alike = new Set(all.map(l => `${l.owner} ${l.part}`)), differ = relaysDiffer(shown, all);
    // Each version once; the older first, for the book forgets what came before the one that fits.
    const some = new Map(shown.flat().filter(l => l.bytes > 0 && !alike.has(`${l.owner} ${l.part}`)).sort((a, b) => a.number - b.number).map(l => [`${l.owner} ${l.part} ${l.number} ${l.filesRoot}`, l]));
    // What one relay alone says may be anything, a key that is none too.
    for (const line of some.values()) for (const f of (await book.blocksFor(line).catch(() => undefined))?.files ?? []) (differ ? listed : doubtful).add(f);
    if (some.size > 0) console.warn(`[StorageManager] ${some.size} line(s) are not at every relay${differ ? ': too many to be their owners\' doing' : ''}`);
    await book.forget(shown.flat(), day);
    await this.deps.listed?.(listed, doubtful, day).catch(e => console.warn('[StorageManager] what is on no line is not counted:', e));
  }

  /** Each round again, until every relay has it. */
  private async tell(day: number): Promise<void> {
    const t = this.today;
    if (!t || t.kept.day !== day) return;
    const lines = t.kept.lines.map(({ line }): [string, string, number] => [line.owner, line.part, line.number]).sort((a, b) => (`${a[0]}.${a[1]}` < `${b[0]}.${b[1]}` ? -1 : 1));
    noteTold(day, t.told, await this.deps.post({ shelf: t.kept.signed, salt: t.kept.salt, lines }));
  }
}
