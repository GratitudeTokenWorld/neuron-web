/**
 * Which files the line of an owner and this holder is over (docs/research/2026-12-29/check-to-payment.md §2). The owner asks "which of these do you have?",
 * with a word for each that is only the same when both have the same bytes under it; a bit each is the answer, and both keep to that set.
 *
 * The set is kept, not worked out from what is here: a file that came after the last line, with its owner gone since, would else leave the holder without
 * a line that fits. Two of them, for the owner's newest may not have reached the relays.
 */

import { hashHex, utf8ToBytes } from '../../engine/core/hash';
import { isPart } from '../../engine/content/day-pay';
import { fileWord, FILE_WORD, lineOf, namedBlocks, pairSecret, type PieceBlock } from '../../engine/content/line-names';
import type { ShelfBlock } from '../../engine/content/shelf-root';
import type { SmokeStore } from '../smoke-store';
import { verifyStorageMsg } from '../storage-signing';
import { MAX_SLICED_LIST_BYTES } from '../../engine/content/holder-list';
import { claimOf, type Claim } from './claims';
import type { PieceNotes } from './piece-notes';
import { SHELF_CLOCK_MS } from './shelf-gate';

/** Files on one line. ASSUMED: past it the question is some megabytes; an owner of more has the rest unpaid at that holder. */
export const MAX_LINE_FILES = 50_000;
export const LINE_BODY_MAX = 5 * 1024 * 1024;
/** Signed lists in one answer, and answers with them an owner gets in {@link ASKED_AGAIN_MS}: together all its files. */
export const LISTS_AT_ONCE = Math.floor(LINE_BODY_MAX / (MAX_SLICED_LIST_BYTES + 1)) - 1;
const LIST_ANSWERS = Math.ceil(MAX_LINE_FILES / LISTS_AT_ONCE);
/** Files named that are not here for the owner, before it is not answered: each costs a look at the disk, and one owner's question keeps the others waiting. */
const MISSES = 1_000;
/** Hashed while an owner waits for the answer; the rest in the hourly round. */
const HASHED_AT_ONCE = 512 * 1024 ** 2;
const ASKED_AGAIN_MS = 60_000, SETS = 2, FORGOTTEN_AFTER_DAYS = 3;

/** `words`: one of `fileWord` for each file, joined. No files: which are on that part's line, asked by a device that did not place them (owner-lines.ts).
 * Files without words: the lists of holders its account signed for them, which say what of a file in slices is here. */
export interface LineAsk { owner: string; part: string; holder: string; to: string; ts: number; files: string[]; words: string; sig: string }
export const lineAskPayload = (network: string, q: Omit<LineAsk, 'sig'>): string =>
  `line-ask-v1|${network}|${q.owner}|${q.part}|${q.holder}|${q.to}|${q.ts}|${hashHex(utf8ToBytes(`${q.files.join(',')}|${q.words}`))}`;

const NAME = /^[A-Za-z0-9]{1,128}$/, KEY = /^0[23][0-9a-f]{64}$/;
export function parseLineAsk(raw: unknown): LineAsk | null {
  const q = raw as LineAsk | null;
  if (!q || typeof q.owner !== 'string' || !KEY.test(q.owner) || !isPart(q.part) || typeof q.holder !== 'string' || typeof q.to !== 'string' || !Number.isSafeInteger(q.ts)) return null;
  if (typeof q.sig !== 'string' || q.sig.length > 512 || !Array.isArray(q.files) || q.files.length > MAX_LINE_FILES) return null;
  if (typeof q.words !== 'string' || (q.words.length !== q.files.length * FILE_WORD && !(q.words === '' && q.files.length <= LISTS_AT_ONCE)) || !q.files.every(f => typeof f === 'string' && NAME.test(f))) return null;
  return new Set(q.files).size === q.files.length ? q : null;
}

const keyOf = (l: { owner: string; part: string }): string => `${l.owner}-${l.part}`;

export interface LineBookDeps {
  store: Pick<SmokeStore, 'readClaims' | 'partsOf' | 'notes' | 'blockSize' | 'getSmokeHostname'>;
  pieces: Pick<PieceNotes, 'of' | 'make'>;
  network: () => string;
  /** The provider account served from this device, as a key pair of the engine. */
  me: () => { pub: string; priv: string } | undefined;
}

export class LineBook {
  private busy = false;
  private readonly asked = new Map<string, number>();
  /** Without a line, and since which day. */
  private unlined = new Map<string, number>();
  constructor(private readonly deps: LineBookDeps) {}

  /** A bit for each file asked about: here, whole, for this owner, and the same. Undefined: busy, or not for this asker. */
  async answer(raw: unknown, now = Date.now()): Promise<Uint8Array | undefined> {
    const q = parseLineAsk(raw), me = this.deps.me(), { store } = this.deps;
    if (!q || !me || q.holder !== me.pub || this.busy || Math.abs(now - q.ts) > SHELF_CLOCK_MS) return undefined;
    const key = keyOf(q), lists = q.files.length > 0 && q.words === '';
    const rest = `${q.owner} ${lists ? `lists ${q.files[0]}` : q.files.length > 0 ? '' : q.part}`;   // the part is the asker's own word
    for (const [o, at] of this.asked) if (now - at >= ASKED_AGAIN_MS) this.asked.delete(o);
    if (this.asked.has(rest) || (lists && [...this.asked.keys()].filter(k => k.startsWith(`${q.owner} lists `)).length >= LIST_ANSWERS)) return undefined;
    this.busy = true;
    try {
      if (q.to !== await store.getSmokeHostname() || !verifyStorageMsg(q.sig, lineAskPayload(this.deps.network(), q), q.owner)) return undefined;
      if (q.files.length === 0) {
        const on = (await this.sets(key))[0] ?? [], here: string[] = [];
        this.asked.set(rest, now);
        for (const f of on) if (await this.isFor(f, q.owner)) here.push(f);
        return new TextEncoder().encode(JSON.stringify(here));
      }
      // A key nothing is held for costs a few looks.
      if (!await this.anyOf(q.files, q.owner)) return undefined;
      this.asked.set(rest, now);
      if (lists) return new TextEncoder().encode(JSON.stringify(await Promise.all(q.files.map(async f => (await this.claim(f, q.owner))?.list ?? null))));
      this.unlined.delete(key);
      const secret = pairSecret(this.deps.network(), me, q.owner), out = new Uint8Array(Math.ceil(q.files.length / 8)), agreed: string[] = [];
      const blocks: Array<string[] | undefined> = [];
      let misses = 0;
      for (const f of q.files) {
        const b = await this.blocksOf(f, q.owner);
        if (!b && ++misses > MISSES + blocks.length / 2) return undefined;
        blocks.push(b);
      }
      await this.deps.pieces.make(await this.unhashed(blocks.flatMap(b => b ?? [])), HASHED_AT_ONCE);
      for (const [i, f] of q.files.entries()) {
        const b = blocks[i] && await this.hashed(blocks[i]!);
        if (!b || fileWord(secret, b) !== q.words.slice(i * FILE_WORD, (i + 1) * FILE_WORD)) continue;
        out[i >> 3]! |= 1 << (i & 7);
        agreed.push(f);
      }
      const before = await this.sets(key);
      if (JSON.stringify(before[0]) !== JSON.stringify(agreed)) await this.keep(key, [agreed, ...before].slice(0, SETS));
      return out;
    } finally { this.busy = false; }
  }

  private async anyOf(files: readonly string[], owner: string): Promise<boolean> {
    for (const f of files.slice(0, 64)) if (await this.isFor(f, owner)) return true;
    return false;
  }
  private async claim(cid: string, owner: string): Promise<Claim | undefined> { return claimOf(await this.deps.store.readClaims(cid).catch(() => null), owner); }
  private async isFor(cid: string, owner: string): Promise<boolean> { return !!await this.claim(cid, owner); }

  /** The blocks of a file that are here for this owner; another claimant of the same file may have listed more. */
  private async blocksOf(root: string, owner: string): Promise<string[] | undefined> {
    if (!await this.isFor(root, owner)) return undefined;
    const out = [root];
    for (const p of await this.deps.store.partsOf(root, owner)) if (p !== root && await this.isFor(p, owner)) out.push(p);
    return out;
  }
  private async unhashed(cids: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    for (const c of new Set(cids)) if (!await this.deps.pieces.of(c)) out.push(c);
    return out;
  }
  private async hashed(cids: readonly string[]): Promise<PieceBlock[] | undefined> {
    const out: PieceBlock[] = [];
    for (const c of cids) { const b = await this.deps.pieces.of(c); if (!b) return undefined; out.push(b); }
    return out;
  }

  private async sets(key: string): Promise<string[][]> {
    const raw = await this.deps.store.notes.read('agreed', key);
    try { return raw ? JSON.parse(new TextDecoder().decode(raw)) as string[][] : []; } catch { return []; }
  }
  private keep(key: string, sets: string[][]): Promise<void> { return this.deps.store.notes.write('agreed', key, new TextEncoder().encode(JSON.stringify(sets))); }

  /** The files a line is over and their blocks, under their names on it; undefined when what is here does not come to it. */
  async blocksFor(line: { owner: string; part: string; filesRoot: string; bytes: number }): Promise<{ files: string[]; blocks: ShelfBlock[] } | undefined> {
    const me = this.deps.me();
    if (!me) return undefined;
    const secret = pairSecret(this.deps.network(), me, line.owner), key = keyOf(line), sets = await this.sets(key);
    for (const [i, set] of sets.entries()) {
      // Less what the owner has withdrawn since: it says so in its next line without asking.
      const files: PieceBlock[][] = [], roots: string[] = [];
      for (const f of set) {
        const blocks = await this.blocksOf(f, line.owner), known = blocks && await this.hashed(blocks);
        if (known) { files.push(known); roots.push(f); }
      }
      if (files.length === 0) continue;
      const is = lineOf(secret, files);
      if (is.filesRoot !== line.filesRoot || is.bytes !== line.bytes) continue;
      // The hashes outlive a block the disk lost; signed for, it would cost the day for everybody else's too.
      for (const b of files.flat()) if (await this.deps.store.blockSize(b.cid).catch(() => undefined) !== b.size) return undefined;
      if (i + 1 < sets.length) await this.keep(key, sets.slice(0, i + 1));
      return { files: roots, blocks: namedBlocks(secret, files) };
    }
    return undefined;
  }

  /** The same blocks after a restart, by the names of their owner. */
  async named(owner: string, cids: readonly string[]): Promise<ShelfBlock[] | undefined> {
    const me = this.deps.me(), blocks = me && await this.hashed(cids);
    return blocks && namedBlocks(pairSecret(this.deps.network(), me, owner), [blocks]);
  }

  /** Who has had no line for some days is forgotten; not at once: the owner does not ask again for a line that is still on its way to one relay. */
  async forget(lines: ReadonlyArray<{ owner: string; part: string }>, day: number): Promise<void> {
    const lined = new Set(lines.map(keyOf)), since = new Map((await this.deps.store.notes.list('agreed')).filter(o => !lined.has(o)).map(o => [o, this.unlined.get(o) ?? day]));
    for (const [o, d] of since) if (day - d >= FORGOTTEN_AFTER_DAYS) { await this.deps.store.notes.drop('agreed', o); since.delete(o); }
    this.unlined = since;
  }
}
