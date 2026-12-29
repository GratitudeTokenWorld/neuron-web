/**
 * The holder's side of a drawn person's check (engine/content/day-check.ts; docs/research/2026-12-29/check-to-payment.md §4). Once a day it signs one root
 * over all it keeps for people, then walks it for each person a relay says is drawn. **Only measured:** nothing is paid or lost by it.
 *
 * Kept on the disk: beside each block the hashes over its 64 KB parts, or each answer would read a hundred whole blocks; and the day's
 * shelf, before it is signed: a restart must not sign a second one. A block without its hashes yet is not on it.
 */

import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { hashHex, hexToBytes, utf8ToBytes } from '../../engine/core/hash';
import { dayOf } from '../../engine/content/checker-draw';
import { encodeWalk, numberOfWalk, parseSeat, signAnswer, signDayShelf, type DayShelf, type Seat } from '../../engine/content/day-check';
import { GROUP, pathInGroups, PIECE, pieceGroups, rootOfGroups, Shelf, type ShelfBlock } from '../../engine/content/shelf-root';
import type { SmokeStore } from '../smoke-store';
import type { Walk } from '../smoke/timed';
import { verifyStorageMsg } from '../storage-signing';
import { SHELF_CLOCK_MS } from './shelf-gate';

/** Read in one round to hash what is new: at most this, a few minutes of a disk; the rest an hour later. ASSUMED. */
export const HASHED_A_ROUND = 8 * 1024 ** 3;
/** Hashed without a pause: about 10 ms. */
const AT_ONCE = 1024 * 1024;

export interface DayAsk { seat: Seat; to: string; ts: number; sig: string }
export const dayAskPayload = (q: Omit<DayAsk, 'sig'>): string => `day-ask-v1|${q.seat.sig}|${q.to}|${q.ts}`;

export interface DayShelfDeps {
  store: Pick<SmokeStore, 'isStarted' | 'listCached' | 'readClaims' | 'localRange' | 'blockSize' | 'notes' | 'besideChecks' | 'getSmokeHostname'>;
  network: () => string;
  /** The provider account served from this device. */
  me: () => string | undefined;
  sign: (payload: string, me: string) => string;
  referees: () => ReadonlySet<string>;
  /** The person behind an owner; none for a key nobody has shown to be one's: free keys would water the draw by person down. */
  personOf: (owner: string) => string | undefined;
}

interface Kept { day: number; me: string; network: string; salt: string; owners: Array<{ person: string; owner: string; commit: string; blocks: string[] }>; signed: DayShelf }

const hidden = (salt: string, x: string): string => hashHex(utf8ToBytes(`on-shelf-v1|${salt}|${x}`));

export class DayShelfKeeper {
  private today?: { kept: Kept; shelf: Shelf };
  /** Whom today's shelf was walked for: each person once, or one could have it walked and proved all day. */
  private readonly answered = new Set<string>();
  /** The day whose signed shelf cannot be laid out again. */
  private lost?: number;
  private running = false;
  constructor(private readonly deps: DayShelfDeps) {}

  /** The shelf signed for this day, if there is one. */
  signedOn(day: number): DayShelf | undefined { return this.today?.kept.day === day ? this.today.kept.signed : undefined; }

  async round(now = Date.now()): Promise<void> {
    if (this.running || !this.deps.me() || !this.deps.store.isStarted()) return;
    this.running = true;
    try {
      const held = await this.deps.store.listCached();
      await this.hashNew(held);
      const day = dayOf(now), me = this.deps.me();
      if (!me || this.signedOn(day) || this.lost === day) return;
      if (!await this.open(day, me)) await this.lay(held, day, me);
    } finally { this.running = false; }
  }

  // ── The hashes beside each block ──────────────────────────────────────────

  private async hashNew(held: readonly string[]): Promise<void> {
    const { store } = this.deps, here = new Set(held), known = new Set(await store.notes.list('pieces'));
    for (const cid of known) if (!here.has(cid)) await store.notes.drop('pieces', cid);
    let left = HASHED_A_ROUND;
    for (const cid of held) {
      if (known.has(cid) || left <= 0) continue;
      const size = await store.blockSize(cid).catch(() => undefined);
      if (!size) continue;
      const groups: Uint8Array[] = [];
      let at = 0;
      for (; at < size; at += AT_ONCE) {
        await store.besideChecks.quiet();
        const part = await store.localRange(cid, at, Math.min(size, at + AT_ONCE)).catch(() => null);
        if (!part || part.byteLength !== Math.min(AT_ONCE, size - at)) break;
        groups.push(pieceGroups(part));
        await new Promise(r => setTimeout(r, 0));   // a page must stay usable
      }
      left -= size;
      if (at < size) continue;                      // gone, or the disk did not answer
      const note = new Uint8Array(8 + groups.reduce((n, g) => n + g.byteLength, 0));
      new DataView(note.buffer).setFloat64(0, size);
      let to = 8;
      for (const g of groups) { note.set(g, to); to += g.byteLength; }
      await store.notes.write('pieces', cid, note);
    }
  }

  private async noteOf(cid: string): Promise<{ size: number; groups: Uint8Array } | undefined> {
    const n = await this.deps.store.notes.read('pieces', cid);
    if (!n || n.byteLength < 40) return undefined;
    const size = new DataView(n.buffer, n.byteOffset).getFloat64(0), groups = n.subarray(8);
    return Number.isSafeInteger(size) && size > 0 && groups.byteLength === 32 * Math.ceil(size / GROUP) ? { size, groups } : undefined;
  }

  private async blockOf(cid: string, salt: string): Promise<ShelfBlock | undefined> {
    const n = await this.noteOf(cid);
    return n && { cid, name: hidden(salt, cid), size: n.size, pieces: rootOfGroups(n.groups) };
  }

  // ── The day's shelf ───────────────────────────────────────────────────────

  private async build(owners: Kept['owners'], salt: string): Promise<Shelf | undefined> {
    const lines: ConstructorParameters<typeof Shelf>[0][number][] = [];
    for (const o of owners) {
      const blocks = await Promise.all(o.blocks.map(c => this.blockOf(c, salt)));
      if (blocks.some(b => !b)) return undefined;
      lines.push({ ...o, blocks: blocks as ShelfBlock[] });
    }
    return this.deps.store.besideChecks.alone(() => new Shelf(lines));   // a second for 100,000 blocks
  }

  /** The one signed before a restart. True also when it cannot be laid out again: there is no second one that day. */
  private async open(day: number, me: string): Promise<boolean> {
    const raw = await this.deps.store.notes.read('day-shelf', 'current');
    if (!raw || raw.byteLength === 0) return false;
    let kept: Kept;
    try { kept = JSON.parse(new TextDecoder().decode(raw)) as Kept; } catch { return false; }
    if (kept.day !== day || kept.me !== me || kept.network !== this.deps.network()) return false;
    const shelf = await this.build(kept.owners, kept.salt).catch(() => undefined);
    if (shelf?.root.hash === kept.signed?.root?.hash && shelf) this.use(kept, shelf); else this.lost = day;
    return true;
  }

  private use(kept: Kept, shelf: Shelf): void { this.today = { kept, shelf }; this.answered.clear(); }

  private async lay(held: readonly string[], day: number, me: string): Promise<void> {
    const { store } = this.deps, network = this.deps.network(), salt = bytesToHex(randomBytes(16));
    const byOwner = new Map<string, { person: string; blocks: string[] }>();
    let unhashed = 0, unshown = 0;
    for (const cid of held) {
      const set = await store.readClaims(cid).catch(() => null);
      if (!set?.claims.length) continue;
      if (!await this.noteOf(cid)) { unhashed++; continue; }
      let any = false;
      for (const c of set.claims) {
        const person = this.deps.personOf(c.uploaderPub) ?? (c.attested ? c.uploaderPub : undefined);
        if (!person) continue;
        any = true;
        const o = byOwner.get(c.uploaderPub);
        if (o) o.blocks.push(cid); else byOwner.set(c.uploaderPub, { person, blocks: [cid] });
      }
      if (!any) unshown++;
    }
    if (byOwner.size === 0) return;
    // A checker sees whose files it was drawn for, and which, only as names that change each day. The commit comes with the lines on the owner's chain.
    const owners = [...byOwner].map(([owner, o]) => ({ person: hidden(salt, o.person), owner: hidden(salt, owner), commit: '0'.repeat(64), blocks: o.blocks.sort() }));
    const shelf = await this.build(owners, salt);
    if (!shelf) return;
    const signed = signDayShelf({ network, day, holder: me, root: shelf.root }, p => this.deps.sign(p, me));
    const kept: Kept = { day, me, network, salt, owners, signed };
    await store.notes.write('day-shelf', 'current', new TextEncoder().encode(JSON.stringify(kept)));
    this.use(kept, shelf);
    console.log(`[StorageManager] Shelf of day ${day} signed: ${(shelf.root.bytes / 1_048_576).toFixed(1)} MB for ${shelf.root.people} people`
      + `${unhashed + unshown ? `; not on it: ${unhashed} block(s) not hashed yet, ${unshown} of owners not shown to be people` : ''}. Only measured`);
  }

  // ── A drawn person asks ───────────────────────────────────────────────────

  /** Whom it is walked for, and how; undefined: not drawn, not for this device, or no shelf today. */
  async admit(raw: unknown, now = Date.now()): Promise<{ who: string; tell: DayShelf; walk: Walk } | undefined> {
    const q = raw as DayAsk | null, me = this.deps.me(), today = this.today;
    const seat = parseSeat(q?.seat, this.deps.network(), this.deps.referees());
    if (!q || !seat || !me || seat.holder !== me || seat.day !== dayOf(now) || this.answered.has(seat.person) || !today || today.kept.day !== seat.day || today.kept.me !== me) return undefined;
    if (typeof q.ts !== 'number' || Math.abs(now - q.ts) > SHELF_CLOCK_MS || q.to !== await this.deps.store.getSmokeHostname()) return undefined;
    if (!verifyStorageMsg(q.sig, dayAskPayload({ seat, to: q.to, ts: q.ts }), seat.checker)) return undefined;
    const { shelf, kept: { signed } } = today;
    return {
      who: seat.person, tell: signed,
      walk: async (pi, read, late) => {
        const number = numberOfWalk(signed, seat.checker, pi);
        if (!number || this.answered.has(seat.person)) return undefined;
        this.answered.add(seat.person);
        const walked = await shelf.walk(number, read, late);
        if (!walked) return undefined;
        const answer = hexToBytes(walked.hash + signAnswer(signed, number, walked.hash, p => this.deps.sign(p, me)));
        return { answer, heavy: true, proof: async () => encodeWalk(await shelf.prove(walked.read, (cid, i) => this.pathOf(cid, i))) };
      },
    };
  }

  private async pathOf(cid: string, index: number): Promise<string[]> {
    const n = await this.noteOf(cid), at = Math.floor((index * PIECE) / GROUP) * GROUP;
    const around = n && await this.deps.store.localRange(cid, at, Math.min(n.size, at + GROUP));
    if (!around) throw new Error('a block on the shelf is gone');
    return pathInGroups(n.groups, index, around);
  }
}
