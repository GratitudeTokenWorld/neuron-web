/**
 * Does every holder still have EVERY file of this owner? One question per holder and sweep covers all of them
 * (smoke/shelf.ts): 8 bytes a block. A lost copy is so noticed within one sweep, and replaced; the spot checks, a few
 * fetches a sweep, would need a week to come round.
 *
 * "Not here" costs the place at once (DECISIONS 2026-12-28): only a holder that is there and looked says it. A wrong
 * answer does too, once it is shown wrong: against this device's own copy, or, when it gave that up, against a block
 * fetched whole because the holders' answers differ. A holder's word, or a majority's, is never enough against another.
 * No answer costs nothing here, but one that is there and says nothing of a file twice running is asked for the file
 * itself (`doubt`), or keeping quiet would be how to hide a loss. Twice: a busy disk answers a part, another each time.
 * A holder that fetches its answer from another one passes, as in the other checks: nothing is timed.
 */

import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { PeerRefusal, type SmokeStore } from '../smoke-store';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { PauseStanding } from '../../engine/content/presence-pause';
import { askOf, GONE, SHELF_LINES, SHELF_ROOTS, shelfWordOf, sliceAsk, UNSURE, wordBytes, type ShelfQuestion } from '../smoke/shelf';
import { judgeSlices, type DrawnPart } from './slice-checks';
import { sharedParts, type TrackedCid } from './types';

/** In each sweep one in this many parts of a large file, drawn anew: each about daily on average. Its root, and a file without parts, in every sweep. */
export const PART_SWEEPS = 24;
/** Blocks (≤ 8 MB) one sweep may fetch to settle answers that differ; the rest wait for the next sweep. */
export const SETTLE_FETCHES = 4;
/** The same for slices (≤ 0.8 MB). */
export const SLICE_FETCHES = 20;
/** Holders asked at the same time, and the time one may take in a sweep. */
const HOLDERS_AT_ONCE = 8, HOLDER_BUDGET_MS = 2 * 60_000;

/** `holder cid` of what the last sweep got no word on. In memory only. */
export class ShelfMemory { unsaid = new Set<string>(); }

export interface ShelfCheckDeps {
  ledger: { providerLedger: Pick<EngineLedger['providerLedger'], 'get'> };
  store: Pick<SmokeStore, 'isStarted' | 'askShelf' | 'getBlock' | 'localRange' | 'localShelfWord' | 'fetchBlockFromProvider' | 'verifyBlockIntegrity'>;
  trackedCids: Map<string, TrackedCid>;
  pauseStandingOf: (pub: string) => PauseStanding;
  /** Is this owner's key loaded here? Without it nobody is asked, and nobody blamed for not answering. */
  isMine: (owner: string) => boolean;
  /** Of a file in slices: the parts to ask about, one in `of` (slice-files.ts → draw). */
  drawSlices?: (t: TrackedCid, of: number, random: () => number) => Promise<DrawnPart[]>;
  /** Signed as the owner. */
  sign: (q: Omit<ShelfQuestion, 'sig'>) => ShelfQuestion | undefined;
  /** These have shown their slices of every part asked about that the owner has a copy of. */
  shown?: (cid: string, pubs: string[]) => void;
  /** This holder no longer has the file: it stops counting, and a new copy is made now. */
  lost: (cid: string, pub: string, why: string) => void;
  /** This holder did not say whether it has these files. */
  doubt: (pub: string, cids: string[]) => void;
  memory: ShelfMemory;
  random?: () => number;
}

/** The blocks of one file asked for in one sweep: its root, and enough random parts to see each about daily. */
export function shelfBlocks(root: string, parts: readonly string[], random: () => number): string[] {
  const left = [...parts], out = [root];
  for (let n = Math.ceil(parts.length / PART_SWEEPS); n > 0; n--) out.push(...left.splice(Math.floor(random() * left.length), 1));
  return [...new Set(out)];
}

/** What this holder is asked about its own slices of these parts. */
function slicesAsked(t: TrackedCid | undefined, pub: string, drawn: readonly DrawnPart[]): string[] {
  const number = t?.slices?.numbers.get(pub);
  return number === undefined ? [] : drawn.map(p => sliceAsk({ cid: p.nameOf(number), number, tag: p.tag }));
}

export async function runShelfChecks(deps: ShelfCheckDeps): Promise<void> {
  const { store, trackedCids, random = Math.random } = deps;
  if (!store.isStarted()) return;
  const nonce = bytesToHex(randomBytes(16));

  // One draw per file for all its holders: only answers about the same block can be compared. A shelf is what one device
  // has of one owner, since the owner signs the question; two provider accounts on a device are asked together.
  interface Shelf { owner: string; addr: string; roots: Set<string>; blocks: Set<string> }
  const asked = new Map<string, { owner: string; blocks: string[]; drawn: DrawnPart[] }>(), shelves = new Map<string, Shelf>(), addrOf = new Map<string, string>();
  for (const [cid, t] of trackedCids) {
    if (!deps.isMine(t.ownerPub)) continue;
    const blocks = shelfBlocks(cid, sharedParts(t), random), drawn = t.slices ? await deps.drawSlices?.(t, PART_SWEEPS, random) ?? [] : [];
    for (const pub of t.confirmedProviders) {
      const addr = deps.ledger.providerLedger.get(pub)?.smokeAddr;
      if (!addr || deps.pauseStandingOf(pub) !== 'serving') continue;   // a paused holder's pause decides (D33.3)
      asked.set(cid, { owner: t.ownerPub, blocks, drawn });
      addrOf.set(pub, addr);
      const key = `${addr} ${t.ownerPub}`, shelf = shelves.get(key) ?? { owner: t.ownerPub, addr, roots: new Set<string>(), blocks: new Set<string>() };
      shelves.set(key, shelf);
      shelf.roots.add(cid);
      for (const b of [...blocks, ...slicesAsked(t, pub, drawn)]) shelf.blocks.add(b);
    }
  }
  const shuffle = <T,>(xs: T[]): T[] => {
    for (let i = xs.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [xs[i], xs[j]] = [xs[j]!, xs[i]!]; }
    return xs;
  };

  /** Address and who asked it → block → its word: two accounts here that have a block in common get two words for it. */
  const words = new Map<string, Map<string, string>>();
  const wordOf = (pub: string, owner: string, block: string) => words.get(`${addrOf.get(pub)!} ${owner}`)?.get(block);
  const jobs = [...shelves.values()];
  await Promise.all(Array.from({ length: HOLDERS_AT_ONCE }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { owner, addr, roots, blocks } = job, got = new Map<string, string>(), until = Date.now() + HOLDER_BUDGET_MS;
      words.set(`${addr} ${owner}`, got);
      // In a random order: what the budget cuts off is another part each time. Each page starts with files it holds for this owner (shelf-gate.ts).
      const first = shuffle([...roots]).slice(0, SHELF_ROOTS), rest = shuffle([...blocks].filter(b => !first.includes(b)));
      for (let i = 0; (i === 0 || i < rest.length) && Date.now() < until; i += SHELF_LINES - SHELF_ROOTS) {
        const page = [...first, ...rest.slice(i, i + SHELF_LINES - SHELF_ROOTS)];
        const q = deps.sign({ owner, to: addr, ts: Date.now(), nonce, blocks: page });
        const answer = q && await store.askShelf(addr, q).catch(() => null);
        if (!answer) break;
        page.forEach((b, n) => got.set(b, answer[n]!));
      }
    }
  }));

  const answered = [...words.values()].filter(w => w.size > 0).length;
  let fetches = SETTLE_FETCHES, sliceFetches = SLICE_FETCHES, gone = 0;
  const before = deps.memory.unsaid;
  deps.memory.unsaid = new Set();
  /** holder → files to ask it for itself; and files with answers that differ and no fetch left to settle them. */
  const unsaid = new Map<string, string[]>(), open: Array<{ cid: string; pubs: string[] }> = [], caught = new Set<string>(), mute = new Set<string>();
  const note = (pub: string, cid: string) => { const l = unsaid.get(pub); if (l) l.push(cid); else unsaid.set(pub, [cid]); };
  for (const [cid, { owner, blocks, drawn }] of shuffle([...asked])) {
    const ask = askOf(owner, nonce);
    // Read at each use: withdrawn or replaced meanwhile, nobody is judged.
    const holders = () => [...trackedCids.get(cid)?.confirmedProviders ?? []].filter(pub => addrOf.has(pub));
    const lose = (pub: string, why: string) => { if (trackedCids.get(cid)?.confirmedProviders.has(pub)) { gone++; deps.lost(cid, pub, why); } };
    // Nobody answered at all: that is this device's own connection.
    if (answered > 0) for (const pub of holders()) {
      if ([...blocks, ...slicesAsked(trackedCids.get(cid), pub, drawn)].some(b => (wordOf(pub, owner, b) ?? UNSURE) === UNSURE)) {
        deps.memory.unsaid.add(`${pub} ${cid}`);
        if (before.has(`${pub} ${cid}`)) note(pub, cid);
      }
    }
    let shown: string[] | undefined;
    for (const p of drawn) {
      const said = holders().flatMap(pub => {
        const number = trackedCids.get(cid)?.slices?.numbers.get(pub), word = number === undefined ? undefined : wordOf(pub, owner, sliceAsk({ cid: p.nameOf(number), number, tag: p.tag }));
        if (word === GONE) lose(pub, 'it says it does not have its slice');
        return word && word !== GONE && word !== UNSURE ? [{ pub, number: number!, word: wordBytes(word) }] : [];
      });
      const right = await judgeSlices({ store, addrOf: pub => addrOf.get(pub)!, mayFetch: () => sliceFetches-- > 0, lose, doubt: pub => note(pub, cid), random }, ask, p, said);
      if (right) shown = shown ? shown.filter(pub => right.includes(pub)) : right;
    }
    for (const block of blocks) {
      const said = holders().flatMap(pub => { const word = wordOf(pub, owner, block); return word ? [{ pub, word }] : []; });
      for (const { pub, word } of said) if (word === GONE) lose(pub, 'it says it does not have it');
      const digests = said.filter(s => s.word !== GONE && s.word !== UNSURE);
      if (digests.length === 0) continue;

      /** Against bytes shown to be the block, and nothing else. */
      const judge = (right: Uint8Array) => {
        const word = shelfWordOf(ask, block, right);
        for (const d of digests) if (d.word !== word) { caught.add(d.pub); lose(d.pub, 'what it has is not the file'); }
      };
      const own = await store.localShelfWord(ask, block).catch(() => UNSURE);
      if (own !== GONE && own !== UNSURE) {
        if (digests.every(d => d.word === own)) continue;
        const mine = await store.getBlock(block).catch(() => null);
        if (mine && await store.verifyBlockIntegrity(block, mine)) { judge(mine); continue; }
        // This device's copy is the damaged one (data-checks.ts replaces it): the holders are compared with each other.
      }
      if (new Set(digests.map(d => d.word)).size === 1) continue;
      // Any holder that sends the block whole and right settles it for all, itself included. One that sends something else is out.
      for (const { pub } of shuffle(digests.filter(d => !mute.has(d.pub)))) {
        if (fetches <= 0) { open.push({ cid, pubs: digests.map(d => d.pub) }); break; }
        fetches--;
        const whole = await store.fetchBlockFromProvider(addrOf.get(pub)!, block, 60_000).catch((e: unknown) => {
          if (e instanceof PeerRefusal) lose(pub, 'it says it does not have it');
          else { mute.add(pub); note(pub, cid); }   // not asked again in this sweep, or it would use up the fetches
          return null;
        });
        if (!whole) continue;
        if (await store.verifyBlockIntegrity(block, whole)) { judge(whole); break; }
        lose(pub, 'it sent wrong bytes');
      }
    }
    if (shown) deps.shown?.(cid, shown);
  }
  // One shown wrong today is asked for the files that differ too; the next sweeps settle the others'.
  for (const { cid, pubs } of open) for (const pub of pubs) if (caught.has(pub)) note(pub, cid);
  for (const [pub, cids] of unsaid) deps.doubt(pub, [...new Set(cids)]);
  if (shelves.size > 0) {
    console.log(`[StorageManager] Shelf check: ${asked.size} file(s) at ${new Set(addrOf.values()).size} holder(s), ${answered} answered, `
      + `${gone} cop${gone === 1 ? 'y' : 'ies'} gone`);
  }
}
