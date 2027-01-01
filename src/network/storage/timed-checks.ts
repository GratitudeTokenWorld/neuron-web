/**
 * The owner's side of the timed check (smoke/timed.ts): about once a day it times each device that holds its files. A
 * measurement on real devices and lines, before anything is paid by it: the result goes to the log and to `results`, and
 * changes nothing. A wrong piece is the business of the other checks, which find it without this one.
 */

import { PeerBusy, type SmokeStore, type TimedAnswer } from '../smoke-store';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { PauseStanding } from '../../engine/content/presence-pause';
import { SHELF_ROOTS } from '../smoke/shelf';
import { TIMED_LIMIT_MS, TIMED_LINES, TIMED_STEPS, type TimedQuestion } from '../smoke/timed';
import { sharedParts, spotCheckBaseMs, type TrackedCid } from './types';

/** Sweeps are hourly: each device about daily. */
export const TIMED_SWEEPS = 24;
/** Checks in one sweep, one after another; ASSUMED. */
export const TIMED_A_SWEEP = 20;
/** Results kept, in memory; the oldest goes. */
export const TIMED_RESULTS = 200;

export interface TimedResult {
  at: number; pub: string;
  /** Blocks asked about, and those it has; their bytes by its word. */
  asked: number; blocks: number; bytes: number;
  /** The 100 reads with one trip over the line, and that trip alone. */
  ms: number; pingMs: number;
  /** Pieces compared with this device's own copy, and those that differ. None once it gave that up for its ten copies. */
  compared: number; wrong: number;
  /** Do the pieces lead to the hash it gave in time? */
  honestWalk: boolean;
}

export interface TimedCheckDeps {
  ledger: { providerLedger: Pick<EngineLedger['providerLedger'], 'get'> };
  store: Pick<SmokeStore, 'isStarted' | 'askTimed' | 'localRange'>;
  trackedCids: Map<string, TrackedCid>;
  pauseStandingOf: (pub: string) => PauseStanding;
  isMine: (owner: string) => boolean;
  sign: (q: Omit<TimedQuestion, 'sig'>) => TimedQuestion | undefined;
  memory: TimedMemory;
  random?: () => number;
}

export class TimedMemory {
  readonly results: TimedResult[] = [];
  /** `address owner` → its last check. Kept to the shelves there are. */
  readonly last = new Map<string, number>();
  running = false;
}

export async function runTimedChecks(deps: TimedCheckDeps, now = Date.now()): Promise<void> {
  if (!deps.store.isStarted() || deps.memory.running) return;
  deps.memory.running = true;
  try { await sweep(deps, now); } finally { deps.memory.running = false; }
}

async function sweep(deps: TimedCheckDeps, now: number): Promise<void> {
  const { store, memory, random = Math.random } = deps, hour = spotCheckBaseMs();
  const shuffle = <T,>(xs: T[]): T[] => {
    for (let i = xs.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [xs[i], xs[j]] = [xs[j]!, xs[i]!]; }
    return xs;
  };
  const shelves = new Map<string, { key: string; owner: string; addr: string; pub: string; roots: string[]; parts: string[] }>();
  for (const [cid, t] of deps.trackedCids) {
    if (!deps.isMine(t.ownerPub)) continue;
    for (const pub of t.confirmedProviders) {
      const addr = deps.ledger.providerLedger.get(pub)?.smokeAddr;
      if (!addr || deps.pauseStandingOf(pub) !== 'serving') continue;
      const key = `${addr} ${t.ownerPub}`, s = shelves.get(key) ?? { key, owner: t.ownerPub, addr, pub, roots: [], parts: [] };
      shelves.set(key, s);
      s.roots.push(cid);
      s.parts.push(...sharedParts(t));
    }
  }
  for (const key of memory.last.keys()) if (!shelves.has(key)) memory.last.delete(key);
  // Longest ago first; a new one waits a random part of a day, or an upload would have all its holders timed at once.
  for (const key of shelves.keys()) if (!memory.last.has(key)) memory.last.set(key, now - Math.floor(random() * TIMED_SWEEPS) * hour);
  const due = [...shelves.values()].filter(s => now - memory.last.get(s.key)! >= (TIMED_SWEEPS - 1) * hour)
    .sort((a, b) => memory.last.get(a.key)! - memory.last.get(b.key)!).slice(0, TIMED_A_SWEEP);

  for (const s of due) {
    memory.last.set(s.key, now);
    const first = shuffle([...new Set(s.roots)]).slice(0, SHELF_ROOTS), named = new Set(first);
    const rest = shuffle([...new Set([...s.roots, ...s.parts])].filter(b => !named.has(b))).slice(0, TIMED_LINES - first.length);
    const q = deps.sign({ owner: s.owner, to: s.addr, ts: Date.now(), blocks: [...first, ...rest] });
    const got = q && await store.askTimed(s.addr, q).catch((e: unknown) => {
      if (e instanceof PeerBusy) memory.last.set(s.key, now - (TIMED_SWEEPS - 1) * hour);   // again in the next sweep
      console.log(`[StorageManager] Timed check of ${s.pub.slice(0, 12)}…: no result (${e instanceof Error ? e.message : String(e)})`);
      return undefined;
    });
    if (got) note(memory, await judge(s.pub, got, store));
  }
}

async function judge(pub: string, a: TimedAnswer, store: Pick<SmokeStore, 'localRange'>): Promise<TimedResult> {
  const places = a.shelf.retrace(a.nonce, a.hash, a.pieces);
  let compared = 0, wrong = 0;
  for (const p of places ?? []) {
    const own = await store.localRange(p.cid, p.start, p.end).catch(() => null);
    if (!own) continue;
    compared++;
    if (own.byteLength !== p.bytes.byteLength || own.some((v, i) => v !== p.bytes[i])) wrong++;
  }
  return {
    at: Date.now(), pub, asked: a.shelf.blocks.length, blocks: a.shelf.sizes.filter(s => s > 0).length, bytes: a.shelf.total, ms: a.ms, pingMs: a.pingMs,
    compared, wrong, honestWalk: !!places,
  };
}

function note(memory: TimedMemory, r: TimedResult): void {
  memory.results.push(r);
  if (memory.results.length > TIMED_RESULTS) memory.results.shift();
  const s = (ms: number) => (ms / 1000).toFixed(2);
  console.log(`[StorageManager] Timed check of ${r.pub.slice(0, 12)}…: ${TIMED_STEPS} reads over ${(r.bytes / 1_048_576).toFixed(1)} MB in ${r.blocks} of ${r.asked} block(s) `
    + `took ${s(r.ms)} s, the line alone ${s(r.pingMs)} s (${r.ms <= TIMED_LIMIT_MS ? 'within' : 'over'} the limit of ${s(TIMED_LIMIT_MS)} s); `
    + (r.honestWalk ? `${r.compared} piece(s) compared with the copy here, ${r.wrong} wrong` : 'its pieces do not lead to its answer')
    + '. Only measured');
}
