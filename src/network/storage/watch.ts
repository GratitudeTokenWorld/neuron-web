/**
 * The holders look after a file while its owner is away (docs/research/2026-12-27/pay-for-holding-by-random-checks.md,
 * "The owner away"; ARCHITECTURE.md §8.2). Checks and repair run on the owner's device: with it gone, ten copies melt away.
 *
 * Each hour a holder asks the others of a file the shelf question (smoke/shelf.ts), for the files whose owner has asked it
 * nothing for a day. It has the file, so it knows the right answer. With fewer than ten left it calls the next stand-in of the
 * list the owner signed (engine/content/holder-list.ts). It puts nobody out and picks nobody: the owner picked, and a
 * stand-in looks for itself before it takes anything (stand-in.ts), so a liar here can only have a needless look taken.
 *
 * Of a file in slices (slice-checks.ts) each has another one, and fifty have some. So everybody asks only in one round of five, each holder about its own slice of the same part, and the answers must fit each other and the asker's own.
 *
 * A deletion looks like a loss. So before any call every relay must answer, and none may know of a withdrawal.
 */

import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { PeerBusy, type SmokeStore } from '../smoke-store';
import { REDUNDANCY_TARGET } from '../../engine/content/custody';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { listExpired, numbersIn, partsHash, type HolderList } from '../../engine/content/holder-list';
import { SLICES_REPAIR_AT } from '../../engine/content/slices';
import { askOf, SHELF_LINES, UNSURE, GONE, wordBytes, type ShelfQuestion } from '../smoke/shelf';
import { shelfBlocks } from './shelf-checks';
import { askAbout, rightAtMost, type ListedPart } from './slice-checks';
import { LISTS_A_QUESTION } from './shelf-gate';
import { claimOf } from './claims';

/** An owner silent for this long is away: a day at production timing. Its own shelf check comes hourly while it is there. */
export const awayMs = () => STORAGE_EPOCH_MS;
/** Devices asked in one round, the files read to find work, and the stand-ins called. ASSUMED; the rest wait for the next round. */
export const WATCH_DEVICES = 200, WATCH_LOOKUPS = 5_000, WATCH_CALLS = 30;
/** The same stand-in is not called for the same file again before this. Half a day: how long it may wait itself (stand-in.ts). */
export const callAgainMs = () => STORAGE_EPOCH_MS / 2;
/** Blocks named as missing in one call: the stand-in fetches each before it asks about it. */
export const MISSING_NAMED = 4;
/** Of a file in slices one round in so many: about ten of its fifty holders ask in an hour. ASSUMED. */
const SLICE_ROUNDS = 5;
const AT_ONCE = 4;
/** What is remembered of owners and of silent devices, each; the oldest goes. */
const MAX_REMEMBERED = 5_000;
const KEY = 'neuronchain_watch';

// ── Asking ──────────────────────────────────────────────────────────────────

/** A file as one asks about it. `at`: when the list one goes by was signed; `blocks`: its root first. */
export interface AskedFile { at: number; blocks: string[] }
export interface AskDeps {
  store: Pick<SmokeStore, 'askShelf'>;
  addrOf: (pub: string) => string | undefined;
  /** Signed as the provider account of this device. */
  sign: (q: Omit<ShelfQuestion, 'sig'>) => ShelfQuestion;
}

/** holder → block → its word. One that answered nothing is not in it. */
export type Answers = Map<string, Map<string, string>>;

/**
 * Ask each of these holders about its files. `refused`: it replied, but answered nothing. If anybody replied at all, silence
 * is the others' and not this device's own connection.
 */
export async function askHolders(
  deps: AskDeps, me: string, nonce: string, questions: ReadonlyMap<string, readonly AskedFile[]>,
): Promise<{ answers: Answers; refused: Set<string> }> {
  const out: Answers = new Map(), jobs = [...questions];
  const refused = new Set<string>();
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const [pub, files] = job, addr = deps.addrOf(pub), got = new Map<string, string>();
      const pages: Array<{ blocks: string[]; lists: number[] }> = [];
      for (const f of files) {
        let page = pages[pages.length - 1];
        if (!page || page.blocks.length + f.blocks.length > SHELF_LINES) pages.push(page = { blocks: [], lists: [] });
        f.blocks.forEach((b, i) => { page.blocks.push(b); page.lists.push(i === 0 ? f.at : 0); });
      }
      for (const { blocks, lists } of addr ? pages : []) {
        const words = await deps.store.askShelf(addr!, deps.sign({ owner: me, to: addr!, ts: Date.now(), nonce, blocks, lists })).catch((e: unknown) => {
          if (e instanceof PeerBusy) refused.add(pub);
          return null;
        });
        if (!words) break;
        blocks.forEach((b, i) => got.set(b, words[i]!));
      }
      if (got.size > 0) out.set(pub, got);
    }
  }));
  return { answers: out, refused };
}

/** What one holder's answer says about one file; `wrong`: the blocks it does not have, or not right. `slices`: questions about its own, whose words are held against each other later. */
export function verdictOf(
  words: ReadonlyMap<string, string> | undefined, blocks: readonly string[], truth: ReadonlyMap<string, string>, slices: readonly string[] = [],
): { is: 'right' | 'gone' | 'silent'; wrong: string[] } {
  const wrong = [...blocks.filter(b => { const w = words?.get(b); return w !== undefined && w !== UNSURE && w !== truth.get(b); }), ...slices.filter(b => words?.get(b) === GONE)];
  if (wrong.length > 0) return { is: 'gone', wrong };
  return { is: words && blocks.every(b => words.get(b) === truth.get(b)) && slices.every(b => (words.get(b) ?? UNSURE) !== UNSURE) ? 'right' : 'silent', wrong };
}

const saysAnything = (words: ReadonlyMap<string, string> | undefined): boolean => !!words && [...words.values()].some(w => w !== UNSURE);

/** Good copies, or slices, a file is to have while its owner is away; with no more than `few` nobody waits to see whether the others come back. */
export const FEW_SLICES = 20;
export const wantedOf = (list: HolderList): { enough: number; few: number } => (list.slices ? { enough: SLICES_REPAIR_AT + 1, few: FEW_SLICES } : { enough: REDUNDANCY_TARGET, few: 4 });

/** A run of unanswered questions. */
export interface Silence { since: number; misses: number; last: number }

const MISSES = 3;
const waitOf = (right: number, sliced: boolean): number => STORAGE_EPOCH_MS * (right >= (sliced ? 35 : 8) ? 3 : right >= (sliced ? 25 : 6) ? 1 : 0.5);

/**
 * The copies that still count. Who says "not here" is gone at once. Who is silent counts for as long as the others leave time
 * to wait: three days when eight or more answer, a day with six or seven, half a day with fewer, and three questions at least.
 * In an outage nobody's silence means a loss, unless five or fewer are left. Of slices, of which ten make the file: 35, 25 and 20 in place of eight, six and five. ASSUMED.
 */
export function stillCounted(right: number, silent: ReadonlyArray<Silence | undefined>, now: number, outage: boolean, sliced = false): number {
  const wait = waitOf(right, sliced);
  return right + silent.filter(s => !s || (outage && right > (sliced ? FEW_SLICES : 5)) || s.misses < MISSES || now - s.since < wait).length;
}

// ── The call ────────────────────────────────────────────────────────────────

export interface StandInCall {
  list: HolderList;
  /** The file's other blocks; the owner's signature on the list covers them (`HolderList.parts`). */
  parts: string[];
  missing: string[];
  /** Of a file in slices: a part of which somebody's slice was missing, or any: the stand-in asks about the same one. */
  part?: number;
  from: string; addr: string; to: string; ts: number; sig: string;
}
export const callPayload = (network: string, c: Omit<StandInCall, 'sig'>): string =>
  `stand-in-v2|${network}|${c.list.signature}|${c.missing.join(',')}|${c.part ?? ''}|${c.from}|${c.addr}|${c.to}|${c.ts}`;

/** What the relays say of a file, when all of them answered. */
export interface RelayWord {
  /** Its owner withdrew it, at this time of its own clock. */
  withdrawnAt?: number;
  /** The owner's newest list, of a public file. */
  list?: HolderList;
}

// ── The round ───────────────────────────────────────────────────────────────

export interface WatchDeps extends AskDeps {
  store: Pick<SmokeStore, 'askShelf' | 'isStarted' | 'listCached' | 'readClaims' | 'partsOf' | 'localShelfWord' | 'getBlock' | 'verifyBlockIntegrity' | 'getSmokeHostname'>;
  /** The provider account served from this device. */
  me: () => string | undefined;
  /** Find where these can be reached now. */
  findAddresses: (pubs: string[]) => Promise<unknown>;
  /** Undefined: not every relay answered. */
  relayWord: (cid: string, owner: string) => Promise<RelayWord | undefined>;
  /** Drop what this owner withdrew. */
  withdrawn: (cid: string, owner: string, at: number) => Promise<unknown>;
  /** A newer list than the one held here. */
  keepList: (list: HolderList) => Promise<unknown>;
  /** Show this holder the list this device goes by: one of the two may have missed a newer one (storage-manager.ts → onHolderList). */
  showList: (to: string, list: HolderList) => void;
  call: (to: string, c: Pick<StandInCall, 'list' | 'parts' | 'missing' | 'part'>) => void;
  /** Some parts of a file in slices, by its lists (slice-files.ts -> drawFrom). Undefined: not now. */
  drawSlices: (lists: readonly string[], random: () => number) => Promise<ListedPart[] | undefined>;
  memory: { get(key: string): string | null; set(key: string, value: string): void };
  random?: () => number;
}

interface Watched {
  cid: string; list: HolderList; parts: string[]; blocks: string[]; truth: Map<string, string>;
  right: Set<string>; silent: Set<string>; wrong: Set<string>;
  /** Stand-ins taking it in now. */
  coming: Set<string>;
  slices?: Sliced;
}
/** `own`: this device's number. `said`: by part, the words of those not known to be wrong. `atMost`: so many can be right. `lost`: a part somebody has no right slice of. */
interface Sliced { numbers: ReadonlyMap<string, number>; own: number; drawn: ListedPart[]; said: Array<Map<number, Uint8Array>>; atMost: number; lost?: number }
const asksOf = ({ slices }: Watched, pub: string): string[] => slices?.drawn.map(p => askAbout(p, slices.numbers.get(pub)!)) ?? [];

export class Watch {
  /** Files here with a list, root → when it was last looked at (0: not yet). */
  private files?: Map<string, number>;
  /** Stand-ins that have been seen to have a file: root → who. In memory: after a restart they are asked again. */
  private readonly took = new Map<string, Set<string>>();
  /** `root stand-in` → since when it says it is taking the file in: waited for as long as before it is called again, once a month. */
  private readonly coming = new Map<string, number>();
  /** `root stand-in` → when it was called. Swept each round. */
  private readonly called = new Map<string, number>();
  /** Owner → its last question here; who is not here is away. Entries go after `awayMs`. */
  private readonly asked = new Map<string, number>();
  /** By device, one that answers nothing; by `root device`, one that answers for other files and not for this one. */
  private readonly silences = new Map<string, Silence>();
  /** Files with a holder that fell silent → when to look again: each round until it is known to be silent, then once when it stops counting. With many files their own turn comes after weeks. */
  private readonly due = new Map<string, number>();
  private running = false;

  constructor(private readonly deps: WatchDeps) {
    try {
      const m = JSON.parse(deps.memory.get(KEY) ?? '{}') as { asked?: Record<string, number>; silent?: Record<string, [number, number, number]> };
      for (const [pub, at] of Object.entries(m.asked ?? {})) if (Number.isFinite(at)) this.asked.set(pub, at);
      for (const [pub, s] of Object.entries(m.silent ?? {})) {
        if (Array.isArray(s) && s.every(Number.isFinite)) this.silences.set(pub, { since: s[0], misses: s[1], last: s[2] });
      }
    } catch { /* nothing remembered: owners count as away, and silence starts anew */ }
  }

  /** An owner asked this device about its files. */
  ownerAsked(owner: string, now = Date.now()): void { this.asked.set(owner, now); }
  /** A list for this file is now held here. */
  noteFile(cid: string): void { if (this.files && !this.files.has(cid)) this.files.set(cid, 0); }

  clear(): void { for (const m of [this.took, this.called, this.coming, this.asked, this.silences, this.due]) m.clear(); this.files = undefined; }

  /** Returns how many stand-ins it called. */
  async round(now = Date.now()): Promise<number> {
    const { deps } = this, me = deps.me();
    if (this.running || !me || !deps.store.isStarted()) return 0;
    this.running = true;
    try {
      const watched = await this.pick(me, now);
      if (watched.length === 0) return 0;
      const nonce = bytesToHex(randomBytes(16));
      for (const w of watched) for (const b of [...w.blocks, ...asksOf(w, me)]) w.truth.set(b, await deps.store.localShelfWord(askOf(me, nonce), b).catch(() => UNSURE));
      // Who does not have it itself is no judge; its own loss is the owner's, or the others', to find.
      let judged = watched.filter(w => [...w.truth.values()].every(t => t !== GONE && t !== UNSURE));

      const { answers: answered, refused } = await this.ask(me, nonce, judged, w => w.list.holders);
      const holders = new Set(judged.flatMap(w => w.list.holders.filter(p => p !== me)));
      // Nobody at all: that is this device's own connection, unless a stand-in can be reached. The last holder left must still call one.
      if (answered.size + refused.size === 0) {
        const asked = await this.ask(me, nonce, judged, w => w.list.standIns);
        if (asked.answers.size + asked.refused.size === 0) return 0;
      }
      for (const pub of refused) for (const w of judged.filter(w => w.list.holders.includes(pub)).slice(0, LISTS_A_QUESTION)) deps.showList(pub, w.list);
      for (const pub of holders) this.noteAnswer(pub, saysAnything(answered.get(pub)), now);
      const fell = [...holders].filter(p => { const s = this.silences.get(p); return s && now - s.since < STORAGE_EPOCH_MS; }).length;
      const outage = holders.size >= 10 && fell * 5 > holders.size;

      judged = await this.judge(judged, answered, w => w.list.holders, me);
      for (const w of judged) for (const pub of w.list.holders) this.noteWord(w, pub, answered, now);
      for (const w of judged) this.lookAgain(w, now);
      let short = judged.filter(w => this.count(w, now, outage) < wantedOf(w.list).enough);
      if (short.length > 0) {
        const { answers: more } = await this.ask(me, nonce, short, w => w.list.standIns);
        short = await this.judge(short, more, w => w.list.standIns, me);
        for (const w of short) {
          const took = this.took.get(w.cid) ?? new Set<string>();
          for (const pub of w.list.standIns) {
            if (w.right.has(pub)) { took.add(pub); this.silences.delete(pub); this.noteWord(w, pub, more, now); }
            else if (!w.silent.has(pub)) took.delete(pub);   // it says it does not have it
            else if (took.has(pub)) { this.noteAnswer(pub, saysAnything(more.get(pub)), now); this.noteWord(w, pub, more, now); }
            else {                                           // never had it: its silence is no copy, unless it is just taking it in
              w.silent.delete(pub);
              if (more.get(pub)?.get(w.cid) === UNSURE && this.waitFor(`${w.cid} ${pub}`, now)) w.coming.add(pub);
            }
          }
          if (took.size > 0) this.took.set(w.cid, took); else this.took.delete(w.cid);
        }
        short = short.filter(w => this.count(w, now, outage) < wantedOf(w.list).enough);
      }
      const calls = await this.callStandIns(short, me, now);
      console.log(`[StorageManager] Watch: ${judged.length} file(s) of absent owners at ${holders.size} holder(s), ${answered.size} answered`
        + `${outage ? ' (an outage: silence is not a loss)' : ''}, ${short.length} file(s) short, ${calls} stand-in(s) called`);
      return calls;
    } finally {
      this.running = false;
      this.sweep(now);
    }
  }

  /** Files longest not looked at first, as many as this round's devices allow. */
  private async pick(me: string, now: number): Promise<Watched[]> {
    const { store, random = Math.random } = this.deps;
    if (!this.files) {
      const files = new Map<string, number>();
      for (const cid of await store.listCached()) if ((await store.readClaims(cid).catch(() => null))?.claims.some(c => c.list)) files.set(cid, 0);
      this.files = files;
    }
    const out: Watched[] = [], devices = new Set<string>();
    const order = [...this.files].map(([cid, at]) => ({ cid, at, r: random() })).sort((a, b) => a.at - b.at || a.r - b.r);
    // At most half of a round goes to those with somebody silent, or an outage would leave no time for the rest.
    const again = new Set([...this.due].filter(([, at]) => at <= now).sort((a, b) => a[1] - b[1]).map(([cid]) => cid));
    for (const cid of [...again, ...order.slice(0, WATCH_LOOKUPS).map(f => f.cid).filter(c => !again.has(c))]) {
      if (devices.size >= WATCH_DEVICES) break;
      if (again.has(cid) && devices.size >= WATCH_DEVICES / 2) continue;
      this.due.delete(cid);
      const set = await store.readClaims(cid).catch(() => undefined);
      if (set === undefined) continue;                                   // the disk did not answer: next time
      const lists = set?.claims.flatMap(c => (c.list ? [{ list: c.list, publishedAt: c.publishedAt }] : [])) ?? [];
      if (lists.length === 0) { this.files.delete(cid); this.took.delete(cid); continue; }
      this.files.set(cid, now);
      for (const { list, publishedAt } of lists) {
        if (listExpired(list, now) || !(list.holders.includes(me) || list.standIns.includes(me))) continue;
        // Its own times count as signs of life only when they can be true.
        const seen = Math.max(...[this.asked.get(list.owner) ?? 0, publishedAt, list.timestamp].filter(t => t <= now));
        if (now - seen < awayMs()) continue;
        if (list.slices && !again.has(cid) && random() * SLICE_ROUNDS >= 1) continue;
        const parts = await this.partsHeldFor(list), slices = list.slices && await this.slicesOf(list, me);
        if (!parts || (list.slices && !slices)) continue;                                            // not all of it is here: nothing to pass on
        out.push({ cid, list, parts, blocks: shelfBlocks(cid, parts, random), truth: new Map(), right: new Set([me]), silent: new Set(), wrong: new Set(), coming: new Set(), ...(slices ? { slices } : {}) });
        for (const pub of list.holders) if (pub !== me) devices.add(pub);
      }
    }
    return out;
  }

  /** The parts the owner's list covers, when all of them are filed here. Another claimant's request may have filed more under the root. */
  private async partsHeldFor(list: HolderList): Promise<string[] | undefined> {
    const { store } = this.deps, all = await store.partsOf(list.cid), filed = await store.partsOf(list.cid, list.owner);
    if (list.slices) return list.slices.lists.every(c => all.includes(c)) ? list.slices.lists : undefined;
    if (partsHash(all) === list.parts) return all;
    if (partsHash(filed) === list.parts) return filed;
    const mine: string[] = [];
    for (const c of all) if (claimOf(await store.readClaims(c).catch(() => null), list.owner)) mine.push(c);
    return partsHash(mine) === list.parts ? mine : undefined;
  }

  private async slicesOf(list: HolderList, me: string): Promise<Sliced | undefined> {
    const numbers = numbersIn(list)!, drawn = await this.deps.drawSlices(list.slices!.lists, this.deps.random ?? Math.random).catch(() => undefined);
    return drawn && { numbers, own: numbers.get(me)!, drawn, said: drawn.map(() => new Map()), atMost: Infinity };
  }

  private async ask(me: string, nonce: string, files: readonly Watched[], names: (w: Watched) => readonly string[]) {
    const questions = new Map<string, AskedFile[]>();
    for (const w of files) for (const pub of names(w)) {
      if (pub === me || (!questions.has(pub) && questions.size >= 2 * WATCH_DEVICES)) continue;
      questions.set(pub, [...questions.get(pub) ?? [], { at: w.list.timestamp, blocks: [...w.blocks, ...asksOf(w, pub)] }]);
    }
    await this.deps.findAddresses([...questions.keys()]).catch(() => 0);
    return askHolders(this.deps, me, nonce, questions);
  }

  /** Files each answer into its file. A file whose blocks here turn out not to be right is left out: nobody is judged by it. */
  private async judge(files: Watched[], answered: Answers, names: (w: Watched) => readonly string[], me: string): Promise<Watched[]> {
    const { store } = this.deps, good = new Map<string, boolean>(), out: Watched[] = [];
    for (const w of files) {
      let ok = true;
      for (const pub of names(w)) {
        if (pub === me) continue;
        const words = answered.get(pub), asked = asksOf(w, pub), v = verdictOf(words, w.blocks, w.truth, asked);
        for (const b of v.wrong) {
          if (asked.includes(b)) { w.slices!.lost = w.slices!.drawn[asked.indexOf(b)]!.index; continue; }
          if (words!.get(b) !== GONE && !good.has(b)) {
            const own = await store.getBlock(b).catch(() => null);
            good.set(b, !!own && await store.verifyBlockIntegrity(b, own));
          }
          if (good.get(b) === false) ok = false;
          w.wrong.add(b);
        }
        if (v.is === 'right') { w.right.add(pub); asked.forEach((b, i) => w.slices!.said[i]!.set(w.slices!.numbers.get(pub)!, wordBytes(words!.get(b)!))); } else if (v.is === 'silent') w.silent.add(pub);
      }
      if (ok && w.slices) ok = await this.fitting(w, w.slices, me);
      if (ok) out.push(w);
    }
    return out;
  }

  /** Holds the words for each part against each other and this device's own. False: what is here is not right itself. */
  private async fitting(w: Watched, s: Sliced, me: string): Promise<boolean> {
    const { store, random = Math.random } = this.deps;
    s.atMost = Infinity;
    for (const [i, p] of s.drawn.entries()) {
      const { wrong, atMost } = rightAtMost(new Map([...s.said[i]!, [s.own, wordBytes(w.truth.get(askAbout(p, s.own))!)]]), [s.own], random);
      if (atMost <= s.said[i]!.size) {                                   // some do not fit
        const own = await store.getBlock(p.nameOf(s.own)).catch(() => null);
        if (!own || !await store.verifyBlockIntegrity(p.nameOf(s.own), own)) return false;
        s.lost = p.index;
      }
      s.atMost = Math.min(s.atMost, atMost);
      for (const [pub, n] of s.numbers) if (wrong.includes(n) && pub !== me) w.right.delete(pub);
    }
    return true;
  }

  private count(w: Watched, now: number, outage: boolean): number {
    const right = Math.min(w.right.size, w.slices?.atMost ?? Infinity), coming = right > wantedOf(w.list).few ? w.coming.size : 0;   // with so few left, one copy too many is better than one late
    return stillCounted(right, [...w.silent].map(p => this.silenceOf(w, p)), now, outage, !!w.slices) + coming;
  }

  private lookAgain(w: Watched, now: number): void {
    const wait = waitOf(w.right.size, !!w.slices);
    const at = [...w.silent].flatMap(p => { const s = this.silenceOf(w, p), until = s && (s.misses < MISSES ? now : s.since + wait); return until !== undefined && until >= now ? [until] : []; });
    if (at.length > 0) this.due.set(w.cid, Math.min(...at));
  }

  private waitFor(key: string, now: number): boolean {
    if (!this.coming.has(key)) this.coming.set(key, now);
    return now - this.coming.get(key)! < callAgainMs();
  }

  /** One stand-in a file and round. */
  private async callStandIns(short: Watched[], me: string, now: number): Promise<number> {
    const { deps } = this, random = deps.random ?? Math.random;
    let calls = 0;
    for (const w of short.map(w => ({ w, r: random() })).sort((a, b) => a.r - b.r).map(x => x.w)) {   // ten holders each start elsewhere
      if (calls >= WATCH_CALLS) break;
      const next = w.list.standIns.find(p => p !== me && !w.right.has(p) && !w.silent.has(p) && !w.coming.has(p)
        && !this.called.has(`${w.cid} ${p}`) && deps.addrOf(p) !== undefined);
      if (!next) continue;
      const word = await deps.relayWord(w.cid, w.list.owner).catch(() => undefined);
      if (!word) {
        console.log('[StorageManager] Watch: a relay did not answer, so a deletion cannot be told from a loss: nobody is called');
        break;
      }
      if (word.withdrawnAt !== undefined && word.withdrawnAt >= w.list.timestamp) { await deps.withdrawn(w.cid, w.list.owner, word.withdrawnAt); continue; }
      if (word.list && word.list.timestamp > w.list.timestamp) { await deps.keepList(word.list); continue; }   // it decides from the next round on
      this.called.set(`${w.cid} ${next}`, now);
      deps.call(next, { list: w.list, parts: w.parts, missing: [...w.wrong].filter(b => b !== w.cid).slice(0, MISSING_NAMED), ...(w.slices ? { part: w.slices.lost ?? w.slices.drawn[0]!.index } : {}) });
      calls++;
      console.log(`[StorageManager] Watch: ${w.cid.slice(0, 16)}… has ${w.right.size} good ${w.slices ? 'slices' : 'copies'} left and its owner is away; called ${next.slice(0, 12)}…`);
    }
    return calls;
  }

  /** "Cannot say" is right for a disk that is busy, not for ever: or it would be how to drop a file and still count. */
  private noteWord(w: Watched, pub: string, answers: Answers, now: number): void {
    const key = `${w.cid} ${pub}`;
    if (w.right.has(pub)) this.silences.delete(key);
    else if (w.silent.has(pub) && saysAnything(answers.get(pub))) this.noteAnswer(key, false, now);
  }
  private silenceOf(w: Watched, pub: string): Silence | undefined {
    const all = [this.silences.get(pub), this.silences.get(`${w.cid} ${pub}`)].filter((s): s is Silence => !!s);
    return all.sort((a, b) => a.since - b.since)[0];
  }

  private noteAnswer(pub: string, answered: boolean, now: number): void {
    if (answered) { this.silences.delete(pub); return; }
    const s = this.silences.get(pub);
    if (s && s.last === now) return;   // one round is one question
    this.silences.set(pub, { since: s?.since ?? now, misses: (s?.misses ?? 0) + 1, last: now });
  }

  private sweep(now: number): void {
    for (const [k, at] of this.called) if (now - at >= callAgainMs()) this.called.delete(k);
    for (const [k, at] of this.coming) if (now - at >= 30 * STORAGE_EPOCH_MS) this.coming.delete(k);
    for (const [pub, at] of this.asked) if (now - at >= awayMs()) this.asked.delete(pub);
    for (const [pub, s] of this.silences) if (now - s.last >= 30 * STORAGE_EPOCH_MS) this.silences.delete(pub);
    const newest = <T,>(m: Map<string, T>, at: (v: T) => number) => {
      if (m.size > MAX_REMEMBERED) for (const [k] of [...m].sort((a, b) => at(a[1]) - at(b[1])).slice(0, m.size - MAX_REMEMBERED)) m.delete(k);
    };
    newest(this.asked, at => at);
    newest(this.silences, s => s.last + (s.last - s.since) / 100);   // of those seen last, the longest silent stay, or none would ever count
    try {
      this.deps.memory.set(KEY, JSON.stringify({
        asked: Object.fromEntries(this.asked), silent: Object.fromEntries([...this.silences].map(([p, s]) => [p, [s.since, s.misses, s.last]])),
      }));
    } catch { /* kept in memory */ }
  }
}
