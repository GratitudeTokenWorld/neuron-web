/**
 * One question about many blocks: "do you have these, and what is in them?". The answer is 8 bytes a block, so an
 * owner asks a holder for ALL its files at once (storage/shelf-checks.ts) where a fetch each would take hours.
 * Every holder of a block gets the same nonce and so reads the same place in it: their answers can be compared
 * without the asker having the bytes. It proves nothing against a holder that asks another one: nothing is timed.
 *
 * What is in a block hears only the owner it is held for, by its signature (`shelfPayload`; checked in
 * storage/shelf-gate.ts), and, for a file whose list of holders names it, another holder that looks after the file while
 * its owner is away (storage/watch.ts); owners shown to be people first: it costs a disk read a block, and there is one queue.
 */

import { sha256 } from '@noble/hashes/sha2';
import { SLICES_MAX, sliceWord } from '../../engine/content/slices';
import type { LocalBlocks } from './local-blocks';

/** Blocks in one question: 500 names are about 32 KB. */
export const SHELF_LINES = 500;
export const SHELF_BODY_MAX = 48 * 1024;
/** Bytes read of each block. ASSUMED: one disk page. */
export const SHELF_BYTES = 4096;
/** Bytes of an answer per block. */
export const SHELF_WORD = 8;
/** Owners waiting for the one being answered, each with one question; more are told "busy". */
export const SHELF_WAITING = 32;
/** Of those, how many may be keys not shown to be a person's (a device's own account among them). */
export const SHELF_KEYS_WAITING = 8;
/** How long an asker waits, and the most one question may take here: past either nobody reads the answer. */
export const SHELF_WAIT_MS = 30_000;
const SHELF_WORK_MS = 20_000;
/** Of the names a question starts with, how many the holder looks up to find one it holds for this owner. */
export const SHELF_ROOTS = 8;

/** "Not here", and "cannot say now" (the disk did not answer): a digest is either by chance once in 2^64. */
export const GONE = '0'.repeat(SHELF_WORD * 2);
export const UNSURE = 'f'.repeat(SHELF_WORD * 2);

/**
 * `owner`: who asks. `to`: the address asked, signed, so a holder cannot pass on the question it got.
 * `lists`: a holder asks, about files it holds for others. One number a block: at a file's root, when the list it goes by
 * was signed; at the file's parts, which follow it, 0.
 */
export interface ShelfQuestion { owner: string; to: string; ts: number; nonce: string; blocks: string[]; lists?: number[]; sig: string }

export const shelfPayload = (q: Omit<ShelfQuestion, 'sig'>): string =>
  `shelf-${q.lists ? 'w1' : 'v1'}|${q.owner}|${q.to}|${q.ts}|${q.nonce}|${q.blocks.join(',')}${q.lists ? `|${q.lists.join(',')}` : ''}`;

/** A block name, or a nonce, is letters and digits only: both go into a path or a hash. */
const NAME = /^[A-Za-z0-9]{1,128}$/;
/**
 * A slice is asked about by its name, its holder's number and a name for the part, which is the asker's own word: it is only the same for all the slices of one part, for they are read at the same place, and their words
 * are made to fit together (engine/content/slices.ts). A holder that is told a wrong number says what fits nobody.
 */
export interface SliceAsked { cid: string; number: number; tag: string }
const SLICE = /^([A-Za-z0-9]{1,128})\.(\d{1,2})\.([A-Za-z0-9]{1,24})$/;
export const sliceAsk = ({ cid, number, tag }: SliceAsked): string => `${cid}.${number}.${tag}`;
export function askedSlice(block: string): SliceAsked | undefined {
  const m = SLICE.exec(block), number = Number(m?.[2]);
  return m && number < SLICES_MAX ? { cid: m[1]!, number, tag: m[3]! } : undefined;
}

export function parseShelfQuestion(text: string): ShelfQuestion | null {
  let q: Partial<ShelfQuestion> | null;
  try { q = JSON.parse(text) as Partial<ShelfQuestion> | null; } catch { return null; }
  if (!q || typeof q !== 'object' || typeof q.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(q.nonce) || !Array.isArray(q.blocks)) return null;
  if (q.blocks.length === 0 || q.blocks.length > SHELF_LINES || !q.blocks.every(b => typeof b === 'string' && (NAME.test(b) || askedSlice(b)))) return null;
  const { owner, to, ts, sig } = q;
  if (typeof owner !== 'string' || !NAME.test(owner) || typeof to !== 'string' || to.length > 128 || to.includes('|')) return null;
  if (!Number.isSafeInteger(ts) || typeof sig !== 'string' || sig.length > 512) return null;
  const { lists } = q;
  if (lists !== undefined) {
    if (!Array.isArray(lists) || lists.length !== q.blocks.length || !lists.every(n => Number.isSafeInteger(n) && n >= 0) || !lists[0]) return null;
  }
  return { owner, to, ts: ts!, nonce: q.nonce, blocks: q.blocks, ...(lists ? { lists } : {}), sig };
}

const enc = new TextEncoder();
export const hex = (b: Uint8Array): string => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');

/**
 * What the words below are made with: who asks, and the nonce. With the nonce alone a holder that has nothing could put the owner's question to another holder, as one of those who watch the file,
 * and pass the answer on (found by attack, 2027-01-01).
 */
export const askOf = (owner: string, nonce: string): string => `${owner} ${nonce}`;

/** Where in a block of `size` bytes this question reads. `ask`: {@link askOf}. */
export function shelfRange(ask: string, cid: string, size: number): [number, number] {
  const h = sha256(enc.encode(`${ask} ${cid} at`));
  const places = Math.max(1, size - SHELF_BYTES + 1);
  const start = Number(new DataView(h.buffer, h.byteOffset).getBigUint64(0) % BigInt(places));
  return [start, Math.min(size, start + SHELF_BYTES)];
}

/** The same place in every slice of a part: by its tag, for the slices' own names differ. */
export const sliceRange = (ask: string, tag: string, size: number): [number, number] => shelfRange(ask, `slice ${tag}`, size);

/** The answer for a block of `size` bytes whose asked range holds `bytes`. The size is in it: a cut-off copy differs. */
export function shelfWord(ask: string, cid: string, size: number, bytes: Uint8Array): string {
  const head = enc.encode(`${ask} ${cid} ${size} `);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head); all.set(bytes, head.length);
  return hex(sha256(all).subarray(0, SHELF_WORD));
}

/** The same from the whole block. */
export function shelfWordOf(ask: string, cid: string, whole: Uint8Array): string {
  const [start, end] = shelfRange(ask, cid, whole.byteLength);
  return shelfWord(ask, cid, whole.byteLength, whole.subarray(start, end));
}

/** This device's own answer for one block. */
export async function localShelfWord(blocks: Pick<LocalBlocks, 'size' | 'read'>, ask: string, block: string): Promise<string> {
  const slice = askedSlice(block), cid = slice?.cid ?? block;
  try {
    const size = await blocks.size(cid);
    if (size === undefined) return GONE;
    const [start, end] = slice ? sliceRange(ask, slice.tag, size) : shelfRange(ask, cid, size);
    const bytes = await blocks.read(cid, start, end);
    if (!bytes) return GONE;
    if (bytes.byteLength !== end - start) return UNSURE;
    return slice ? hex(sliceWord(ask, slice.tag, slice.number, size, bytes)) : shelfWord(ask, cid, size, bytes);
  } catch { return UNSURE; }   // an outage is not a loss
}

/**
 * `mine`: is this block held for that asker? Of any other it hears "not here", like of one that is not: or whoever has one
 * file here could find out which others this device holds, private ones too. When it throws, the answer is "cannot say".
 *
 * Answers questions one at a time, one per owner, so any number of askers costs one disk read at a time; undefined = busy
 * or too late. Owners shown to be people (`human`) go before the others: a key with a file here is free to make, so keys
 * alone could stand in line for ever, and they get only a few of the places.
 */
export function shelfAnswerer(
  blocks: Pick<LocalBlocks, 'size' | 'read'>, now: () => number = Date.now, quiet: () => Promise<void> = async () => {},
): (q: Pick<ShelfQuestion, 'owner' | 'nonce' | 'blocks'>, human: boolean, mine?: (cid: string) => Promise<boolean>) => Promise<Uint8Array | undefined> {
  const people: Array<() => Promise<void>> = [], keys: Array<() => Promise<void>> = [], waiting = new Set<string>();
  let busy = false;
  const work = async () => {
    if (busy) return;
    busy = true;
    try { for (let job = people.shift() ?? keys.shift(); job; job = people.shift() ?? keys.shift()) await job(); } finally { busy = false; }
  };
  return (q, human, mine = async () => true) => {
    if (waiting.has(q.owner) || waiting.size >= SHELF_WAITING || (!human && keys.length >= SHELF_KEYS_WAITING)) return Promise.resolve(undefined);
    waiting.add(q.owner);
    const askedAt = now();
    return new Promise((done) => {
      (human ? people : keys).push(async () => {
        const until = Math.min(askedAt + SHELF_WAIT_MS, now() + SHELF_WORK_MS);
        let out: Uint8Array | undefined = new Uint8Array(q.blocks.length * SHELF_WORD);
        for (const [i, cid] of q.blocks.entries()) {
          await quiet();   // a timed check is under way (timed.ts)
          if (now() > until) { out = undefined; break; }
          const word = await mine(askedSlice(cid)?.cid ?? cid).then(yes => (yes ? localShelfWord(blocks, askOf(q.owner, q.nonce), cid) : GONE), () => UNSURE);
          out.set(wordBytes(word), i * SHELF_WORD);
        }
        waiting.delete(q.owner);
        done(out);
      });
      void work();
    });
  };
}

export const wordBytes = (word: string): Uint8Array => Uint8Array.from({ length: SHELF_WORD }, (_, i) => parseInt(word.slice(i * 2, i * 2 + 2), 16));

/** The words of an answer, or null when it is not one word per block asked. */
export function shelfWords(answer: Uint8Array, blocks: number): string[] | null {
  if (answer.byteLength !== blocks * SHELF_WORD) return null;
  return Array.from({ length: blocks }, (_, i) => hex(answer.subarray(i * SHELF_WORD, (i + 1) * SHELF_WORD)));
}
