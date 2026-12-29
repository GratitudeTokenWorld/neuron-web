/**
 * The timed check (docs/research/2026-12-27/pay-for-holding-by-random-checks.md, "The corrected design"): 100 reads of 1 KB, one
 * after another, over what a holder keeps for the asker. Each answer decides where the next read is, so a holder that borrows
 * from another device waits for the line 100 times. Nothing is paid by it and nobody loses a place: it only measures.
 *
 * Four steps, so that only the reading is timed. `ready`: the holder looks up the blocks and states their sizes, or is busy,
 * before it has seen anything to prepare for. `ping`: how long the line takes. `go`: the asker's secret number, answered with the
 * last hash. `proof`: the pieces read, untimed; from them the asker walks the same way again.
 */

import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils';
import type { LocalBlocks } from './local-blocks';

export const TIMED_STEPS = 100, TIMED_PIECE = 1024;
/** Blocks in one check, as in a shelf question. */
export const TIMED_LINES = 500;
/** What an honest device needs at most; a payment will use it (DECISIONS 2026-12-27). */
export const TIMED_LIMIT_MS = 2_500;
/** From `ready` to `go` (three pings of up to 3 s come between), from `go` to `proof`, and between two checks for the same owner. */
const GO_WITHIN_MS = 15_000, PROOF_WITHIN_MS = 60_000, OWNER_REST_MS = 10 * 60_000;
/** The holder gives up past this: nobody waits for the answer. */
export const TIMED_WORK_MS = 20_000;

export interface TimedQuestion { owner: string; to: string; ts: number; blocks: string[]; sig: string }
export const timedPayload = (q: Omit<TimedQuestion, 'sig'>): string => `timed-v1|${q.owner}|${q.to}|${q.ts}|${q.blocks.join(',')}`;

const NAME = /^[A-Za-z0-9]{1,128}$/;
export const isTimedId = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);

export function parseTimedQuestion(raw: unknown): TimedQuestion | null {
  const q = raw as Partial<TimedQuestion> | null;
  if (!q || typeof q !== 'object' || !Array.isArray(q.blocks) || q.blocks.length === 0 || q.blocks.length > TIMED_LINES) return null;
  if (!q.blocks.every(b => typeof b === 'string' && NAME.test(b)) || new Set(q.blocks).size !== q.blocks.length) return null;
  const { owner, to, ts, blocks, sig } = q;
  if (typeof owner !== 'string' || !NAME.test(owner) || typeof to !== 'string' || to.length > 128 || to.includes('|')) return null;
  if (!Number.isSafeInteger(ts) || typeof sig !== 'string' || sig.length > 512) return null;
  return { owner, to, ts: ts!, blocks, sig };
}

/** The blocks of one check laid end to end; `sizes`: 0 for one that is not there. */
export class TimedShelf {
  readonly total: number;
  private readonly ends: number[] = [];
  constructor(readonly blocks: readonly string[], readonly sizes: readonly number[]) {
    let end = 0;
    for (const s of sizes) this.ends.push(end += s);
    this.total = end;
  }

  /** Where a hash points: every byte is as likely, so a large block is read as often as its size says. */
  at(h: Uint8Array): { cid: string; start: number; end: number } {
    const p = Number(new DataView(h.buffer, h.byteOffset).getBigUint64(0) % BigInt(this.total));
    let lo = 0, hi = this.ends.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.ends[mid]! > p) hi = mid; else lo = mid + 1; }
    const size = this.sizes[lo]!, start = Math.min(p - (this.ends[lo]! - size), Math.max(0, size - TIMED_PIECE));
    return { cid: this.blocks[lo]!, start, end: Math.min(size, start + TIMED_PIECE) };
  }

  first(nonce: string): Uint8Array {
    return sha256(utf8ToBytes(`timed-v1 ${nonce} ${this.blocks.map((b, i) => `${b}:${this.sizes[i]}`).join(',')}`));
  }

  /** The walk itself. Undefined: a block could not be read, or it took past `until`. */
  async walk(nonce: string, read: (cid: string, start: number, end: number) => Promise<Uint8Array | null>, late: () => boolean = () => false,
  ): Promise<{ hash: Uint8Array; pieces: Uint8Array } | undefined> {
    const pieces: Uint8Array[] = [];
    let h = this.first(nonce);
    for (let i = 0; i < TIMED_STEPS; i++) {
      const { cid, start, end } = this.at(h), piece = await read(cid, start, end);
      if (!piece || piece.byteLength !== end - start || late()) return undefined;
      pieces.push(piece);
      h = sha256(concatBytes(h, piece));
    }
    return { hash: h, pieces: concatBytes(...pieces) };
  }

  /** The same walk over the pieces the holder sent: where each was read, or undefined when they do not lead to `hash`. */
  retrace(nonce: string, hash: Uint8Array, pieces: Uint8Array): Array<{ cid: string; start: number; end: number; bytes: Uint8Array }> | undefined {
    const out = [];
    let h = this.first(nonce), from = 0;
    for (let i = 0; i < TIMED_STEPS; i++) {
      const place = this.at(h), bytes = pieces.subarray(from, from += place.end - place.start);
      out.push({ ...place, bytes });
      h = sha256(concatBytes(h, bytes));
    }
    return from === pieces.byteLength && bytesToHex(h) === bytesToHex(hash) ? out : undefined;
  }
}

type Read = (cid: string, start: number, end: number) => Promise<Uint8Array | null>;
/** A walk ready to go: from the asker's number to the answer, and what proves it, made only when asked for. Undefined: it could not be walked. */
export type Walk = (number: string, read: Read, late: () => boolean) => Promise<{ answer: Uint8Array; proof: () => Uint8Array | Promise<Uint8Array>; /** The proof is a second of work. */ heavy?: boolean } | undefined>;

/** The holder's side, of an owner's check and of a drawn person's (storage/day-shelf.ts). One check at a time, whoever asks: two together would each measure the other. */
export class TimedHolder {
  private current?: { id: string; walk: Walk; until: number; walking?: Promise<unknown> };
  /** Of the last walk, until fetched. It holds nobody up: an asker that never fetches them would. */
  private done?: { id: string; proof: () => Uint8Array | Promise<Uint8Array>; heavy?: boolean; until: number };
  private preparing = false;
  /** Heavy work under way or waiting for its turn: no check begins meanwhile. */
  private heavy = 0;
  /** Owner → its last check here; all keys not shown to be a person's are one owner, or a few free ones would keep this busy for ever. */
  private readonly last = new Map<string, number>();

  constructor(private readonly blocks: Pick<LocalBlocks, 'size' | 'read'>, private readonly now: () => number = Date.now) {}

  /** `mine`: is this block held for that owner? Undefined: none of them is. */
  async ready(q: TimedQuestion, human: boolean, mine: (cid: string) => Promise<boolean>): Promise<{ id: string; sizes: number[] } | 'busy' | undefined> {
    const got = await this.take(human ? q.owner : 'a key', async (late) => {
      const sizes: number[] = [];
      for (const cid of q.blocks) {
        if (late()) return 'busy';
        sizes.push(await mine(cid) ? await this.blocks.size(cid) ?? 0 : 0);
      }
      const shelf = new TimedShelf(q.blocks, sizes);
      return shelf.total === 0 ? undefined : { tell: { sizes }, walk: async (nonce, read, l) => {
        const w = await shelf.walk(nonce, read, l);
        return w && { answer: w.hash, proof: () => w.pieces };
      } };
    });
    return got && got !== 'busy' ? { id: got.id, ...got.tell } : got;
  }

  /** Takes the place for one asker, if it is free. */
  async take<T>(who: string, prepare: (late: () => boolean) => Promise<{ walk: Walk; tell: T } | 'busy' | undefined>): Promise<{ id: string; tell: T } | 'busy' | undefined> {
    const now = this.now();
    if (this.preparing || this.heavy > 0 || (this.current && now < this.current.until)) return 'busy';
    for (const [o, at] of this.last) if (now - at >= OWNER_REST_MS) this.last.delete(o);
    if (this.last.has(who)) return 'busy';
    this.preparing = true;
    this.last.set(who, now);
    try {
      const got = await prepare(() => this.now() - now > TIMED_WORK_MS);
      if (!got || got === 'busy') return got;
      const id = bytesToHex(randomBytes(16));
      this.current = { id, walk: got.walk, until: this.now() + GO_WITHIN_MS };
      return { id, tell: got.tell };
    } finally { this.preparing = false; }
  }

  private waiting(id: string) {
    const c = this.current;
    return c && c.id === id && !c.walking && this.now() < c.until ? c : undefined;
  }

  ping(id: string): boolean { return !!this.waiting(id); }

  /** Other work on the disk waits here while a walk is timed; past the limit there is nothing left to spoil. */
  async quiet(): Promise<void> {
    const c = this.current, left = c?.walking ? c.until - TIMED_WORK_MS + TIMED_LIMIT_MS - this.now() : 0;
    if (left <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([c!.walking, new Promise(r => { timer = setTimeout(r, left); })]);
    clearTimeout(timer);
  }

  /** Work that would hold up everything else for a second: after the check that has the place, and before the next. */
  async alone<T>(run: () => T | Promise<T>): Promise<T> {
    this.heavy++;
    try {
      while (this.preparing || (this.current && this.now() < this.current.until)) await (this.current?.walking ?? new Promise(r => setTimeout(r, 100)));
      return await run();
    } finally { this.heavy--; }
  }

  /** Once: a second number would let the first be a rehearsal. */
  async go(id: string, nonce: string): Promise<Uint8Array | undefined> {
    const c = this.waiting(id);
    if (!c) return undefined;
    const end = c.until = this.now() + TIMED_WORK_MS;
    const walk = c.walk(nonce, (cid, a, b) => this.blocks.read(cid, a, b), () => this.now() > end).catch(() => undefined);
    c.walking = walk;
    const walked = await walk;
    if (this.current !== c) return undefined;
    this.current = undefined;
    if (!walked) return undefined;
    this.done = { id, proof: walked.proof, heavy: walked.heavy, until: this.now() + PROOF_WITHIN_MS };
    return walked.answer;
  }

  /** Once. */
  async proof(id: string): Promise<Uint8Array | undefined> {
    const d = this.done;
    if (!d || d.id !== id) return undefined;
    this.done = undefined;
    if (this.now() >= d.until) return undefined;
    return d.heavy ? this.alone(d.proof) : d.proof();
  }
}

/** The steps over HTTP, all POST `/timed/<step>`; 503 = busy, ask again soon; 404 = too late, or nothing here for this asker. */
export async function answerTimed(
  step: string, body: string, holder: TimedHolder,
  may: (q: TimedQuestion) => Promise<{ human: boolean; mine: (cid: string) => Promise<boolean> } | undefined>,
  /** The first step of a drawn person's check, `day`; from there on the two are the same. */
  day: (raw: unknown) => Promise<{ id: string; tell: unknown } | 'busy' | undefined> = async () => undefined,
): Promise<{ status: number; body?: Uint8Array | string }> {
  let raw: { id?: unknown; nonce?: unknown };
  try { raw = JSON.parse(body) as typeof raw; } catch { return { status: 400 }; }
  const reply = (b: Uint8Array | string | undefined) => (b === undefined ? { status: 404 } : { status: 200, body: b });
  if (step === 'ready') {
    const q = parseTimedQuestion(raw);
    if (!q) return { status: 400 };
    const pass = await may(q), got = pass && await holder.ready(q, pass.human, pass.mine);
    return got === 'busy' ? { status: 503 } : reply(got && JSON.stringify(got));
  }
  if (step === 'day') {
    const got = await day(raw);
    return got === 'busy' ? { status: 503 } : reply(got && JSON.stringify(got));
  }
  if (!raw || !isTimedId(raw.id)) return { status: 400 };
  if (step === 'ping') return reply(holder.ping(raw.id) ? 'ok' : undefined);
  if (step === 'go') return typeof raw.nonce === 'string' && /^[0-9a-f]{32,200}$/.test(raw.nonce) ? reply(await holder.go(raw.id, raw.nonce)) : { status: 400 };
  if (step === 'proof') return reply(await holder.proof(raw.id));
  return { status: 404 };
}

/** What `ready` answered, for the blocks asked; null when malformed. */
export function parseReady(raw: unknown, blocks: readonly string[]): { id: string; shelf: TimedShelf } | null {
  const r = raw as { id?: unknown; sizes?: unknown } | null;
  if (!r || !isTimedId(r.id) || !Array.isArray(r.sizes) || r.sizes.length !== blocks.length) return null;
  if (!r.sizes.every(s => Number.isSafeInteger(s) && s >= 0 && s < 2 ** 40)) return null;
  const shelf = new TimedShelf(blocks, r.sizes as number[]);
  return shelf.total > 0 ? { id: r.id, shelf } : null;
}
