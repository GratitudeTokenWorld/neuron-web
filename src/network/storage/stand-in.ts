/**
 * A stand-in is called (watch.ts): a holder says that a file whose owner is away has too few copies left. A caller's word is
 * worth nothing, so this device looks for itself, and takes the file only if
 *  - the owner's own list names it and the caller, and no newer list turns up that does not;
 *  - the owner is shown to be a person, and this device has room;
 *  - every relay answers, and none knows of a withdrawal;
 *  - fewer than ten of those named give the right answer for the file's root, and for each block the caller misses, which it
 *    fetches first so that it knows what is right. If silence alone makes them fewer than ten, and more than four are there,
 *    right or refusing to say (one that goes by another list refuses, and has the file), it looks again half a day later.
 * Of a file in slices it takes its own one, which nobody has: the owner's list gives it a number, and it makes the slice from ten others (smoke/slice-reads.ts). It knows no right answer for other people's, so theirs must fit each other, and it
 * counts to forty-one. Each that is called reads the whole file for a tenth of it: DERIVED, five times what one that made ten of them and passed them on would cost the network.
 * What it takes is on no line, for its owner is away: it keeps its place for a month, then it is among the first to go for one that needs the room (room.ts). Its owner,
 * back, counts it once it has seen it here itself (DECISIONS.md D7).
 */

import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import type { SmokeStore } from '../smoke-store';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { holderListPayload, listExpired, MAX_SLICE_LISTS, numbersIn, parseHolderList, partsHash, type HolderList } from '../../engine/content/holder-list';
import { askOf, shelfWordOf, wordBytes } from '../smoke/shelf';
import { SLICE_LIST_PARTS, tryDecodeSliceList, type SliceList } from '../smoke/slice-list';
import type { TakenSlice } from '../smoke/slice-source';
import { verifyStorageMsg } from '../storage-signing';
import { claimOf } from './claims';
import { requestCids } from './payloads';
import { SHELF_CLOCK_MS } from './shelf-gate';
import { askAbout, partOfRow, rightAtMost, type ListedPart } from './slice-checks';
import { askHolders, callPayload, MISSING_NAMED, verdictOf, wantedOf, type AskDeps, type RelayWord, type StandInCall } from './watch';

/** Calls waiting while one is looked into; more are dropped, the callers call again. */
export const CALLS_WAITING = 32;
/** The same file is not looked into again before this: ten holders may call at once. */
export const lookAgainMs = () => STORAGE_EPOCH_MS / 24;
/** Between the two looks when only silence speaks for a loss. */
export const secondLookMs = () => STORAGE_EPOCH_MS / 2;
/** Files looked into and not taken, remembered; the oldest goes. */
const MAX_LOOKED = 1_000;
/** Time for a newer list to arrive from those just asked (shelf-gate.ts → `outdated`). */
const LIST_GRACE_MS = 3_000;

export interface StandInDeps extends AskDeps {
  store: Pick<SmokeStore, 'askShelf' | 'isStarted' | 'getClaims' | 'isCached' | 'fetchBlockFromProvider' | 'verifyBlockIntegrity' | 'recordList'>;
  network: () => string;
  /** The provider account served from this device, with its address. */
  me: () => Promise<{ pub: string; addr: string } | undefined>;
  hasRoom: () => Promise<boolean>;
  findAddresses: (pubs: string[]) => Promise<unknown>;
  relayWord: (cid: string, owner: string) => Promise<RelayWord | undefined>;
  isPerson: (owner: string) => Promise<boolean>;
  /** Take the file in as a spare; true once all of it is here (cache-intake.ts). */
  takeIn: (list: HolderList, parts: string[], sources: string[], slices?: ReadonlyMap<string, TakenSlice>) => Promise<boolean>;
  taken: (cid: string) => void;
  graceMs?: number;
  random?: () => number;
}

const names = (l: HolderList, pub: string): boolean => l.holders.includes(pub) || l.standIns.includes(pub);
export const listIsSigned = (l: HolderList, network: string): boolean => verifyStorageMsg(l.signature, holderListPayload(l, network), l.owner);

/** A call off the wire, or null. The caller's signature is checked, the list's not yet. */
export function parseCall(raw: unknown, network: string): StandInCall | null {
  const r = raw as Record<string, unknown> | null;
  const list = parseHolderList(r?.list);
  if (!r || !list) return null;
  const { from, addr, to, ts, sig, missing, part } = r;
  if (list.slices ? !Number.isInteger(part) || (part as number) < 0 || (part as number) >= MAX_SLICE_LISTS * SLICE_LIST_PARTS : part !== undefined) return null;
  if ([from, addr, to, sig].some(v => typeof v !== 'string' || v.length > 512) || !Number.isSafeInteger(ts)) return null;
  const all = requestCids(list.cid, r.parts);
  if (!all || !Array.isArray(missing) || missing.length > MISSING_NAMED || !missing.every(b => all.includes(b as string))) return null;
  const call = { list, parts: all.slice(1), missing: missing as string[], ...(list.slices ? { part } : {}), from, addr, to, ts, sig } as StandInCall;
  return verifyStorageMsg(call.sig, callPayload(network, call), call.from) ? call : null;
}

export class StandIn {
  private readonly waiting = new Map<string, StandInCall>();
  /** `cid owner` → when it was last looked into, and since when only silence spoke for a loss. */
  private readonly looked = new Map<string, { at: number; silentSince?: number }>();
  private working?: { call: StandInCall; newer?: HolderList };

  constructor(private readonly deps: StandInDeps) {}

  clear(): void { this.waiting.clear(); this.looked.clear(); }

  /** Does a file being looked into wait for this list? The caller of this has not verified it yet. */
  wants(list: HolderList): boolean {
    const now = this.working?.newer ?? this.working?.call.list;
    return !!now && now.cid === list.cid && now.owner === list.owner && list.timestamp > now.timestamp;
  }
  /** Is this file being looked into, or fetched? */
  takingIn(cid: string): boolean { return this.working?.call.list.cid === cid; }
  heard(list: HolderList): void { if (this.wants(list)) this.working!.newer = list; }

  async called(raw: unknown, now = Date.now()): Promise<void> {
    const { deps } = this;
    const list = parseHolderList((raw as { list?: unknown } | null)?.list);
    const key = list && `${list.cid} ${list.owner}`;
    // Cheap refusals first: anyone can send this.
    if (!key || this.waiting.has(key) || this.waiting.size >= CALLS_WAITING || now - (this.looked.get(key)?.at ?? -Infinity) < lookAgainMs()) return;
    if (this.working && `${this.working.call.list.cid} ${this.working.call.list.owner}` === key) return;
    const me = await deps.me();
    if (!me || !deps.store.isStarted() || !list.standIns.includes(me.pub)) return;
    const call = parseCall(raw, deps.network());
    if (!call || call.to !== me.pub || call.from === me.pub || !names(list, call.from) || Math.abs(now - call.ts) > SHELF_CLOCK_MS) return;
    if (listExpired(list, now) || list.timestamp > now + SHELF_CLOCK_MS || partsHash(call.parts) !== list.parts) return;
    if (!listIsSigned(list, deps.network()) || this.waiting.size >= CALLS_WAITING) return;
    this.waiting.set(key, call);
    await this.work();
  }

  private async work(): Promise<void> {
    if (this.working) return;
    for (let next = this.waiting.entries().next().value; next; next = this.waiting.entries().next().value) {
      const [key, call] = next;
      this.waiting.delete(key);
      this.working = { call };
      const was = this.looked.get(key);
      const mark = { at: Date.now(), silentSince: was?.silentSince };
      this.looked.delete(key);
      this.looked.set(key, mark);
      for (const [k, v] of this.looked) {
        if (this.looked.size <= MAX_LOOKED && Date.now() - v.at < 4 * secondLookMs()) break;
        this.looked.delete(k);
      }
      const why = await this.look(call, mark).catch((e: unknown) => `it stopped: ${e instanceof Error ? e.message : String(e)}`);
      this.working = undefined;
      console.log(`[StorageManager] Called to stand in for ${call.list.cid.slice(0, 16)}… by ${call.from.slice(0, 12)}…: ${why ?? 'taken, as a spare'}`);
    }
  }

  /** Why the file was not taken, or undefined when it was. */
  private async look(call: StandInCall, mark: { silentSince?: number }): Promise<string | undefined> {
    const { deps } = this, { cid, owner } = call.list;
    const me = await deps.me();
    if (!me) return 'this device serves no storage account now';
    const claimed = !!claimOf(await deps.store.getClaims(cid), owner);
    /** All of it: one that broke off half-way goes on, or it would say so for good. */
    const isHere = async (blocks: Iterable<string>): Promise<boolean> => {
      if (!claimed) return false;
      for (const b of [cid, ...call.parts, ...blocks]) if (!await deps.store.isCached(b)) return false;
      await deps.store.recordList(call.list);
      return true;
    };
    if (!call.list.slices && await isHere([])) return 'it is here already';
    if (!await deps.hasRoom()) return 'no room';
    const word = await deps.relayWord(cid, owner);
    if (!word) return 'a relay did not answer, so it may have been withdrawn';
    if (word.withdrawnAt !== undefined && word.withdrawnAt >= call.list.timestamp) return 'its owner withdrew it';
    if (word.list) this.heard(word.list);
    if (!await deps.isPerson(owner)) return 'its owner is not shown to be a person';

    const list = () => this.working?.newer ?? call.list;
    const gone = list(), numbers = numbersIn(gone), number = numbers?.get(me.pub), { enough, few } = wantedOf(gone);
    if (!gone.slices !== !call.list.slices || (numbers && number === undefined)) return 'its owner keeps it in another way now';
    const others = [...gone.holders, ...gone.standIns].filter(p => p !== me.pub);
    await deps.findAddresses(others);
    // What is right it must know itself. From the caller, who says it has the file.
    const nonce = bytesToHex(randomBytes(16)), blocks = [cid, ...gone.slices?.lists ?? call.missing.filter(b => b !== cid)], truth = new Map<string, string>(), lists: SliceList[] = [];
    for (const b of blocks) {
      const bytes = await deps.store.fetchBlockFromProvider(call.addr, b, 60_000).catch(() => null);
      if (!bytes || !await deps.store.verifyBlockIntegrity(b, bytes)) return 'the caller does not have it';
      truth.set(b, shelfWordOf(askOf(me.pub, nonce), b, bytes));
      const names = gone.slices && b !== cid ? tryDecodeSliceList(bytes) : undefined;
      if (names) lists.push(names);
    }
    let asked: ListedPart | undefined;
    if (gone.slices) {
      const at = Math.floor(call.part! / SLICE_LIST_PARTS), row = lists[at]?.[call.part! % SLICE_LIST_PARTS];
      if (lists.length !== gone.slices.lists.length || !row) return 'its slice lists are none, or have no such part';
      asked = partOfRow(gone.slices.lists[at]!, call.part!, row);
    }
    const own = new Map(lists.flatMap((rows, l) => rows.map((r, part) => [r.slices[number!]!.cid, { list: gone.slices!.lists[l]!, part, number: number! }] as const)));
    if (asked && await isHere(own.keys())) return 'it is here already';
    const ownAsk = (p: string): string[] => (asked ? [askAbout(asked, numbers!.get(p)!)] : []);
    const { answers, refused } = await askHolders(deps, me.pub, nonce, new Map(others.map(p => [p, [{ at: gone.timestamp, blocks: [...blocks, ...ownAsk(p)] }]])));
    if (answers.size === 0) return 'nobody else answered: that may be this device\'s own connection';
    await new Promise(r => setTimeout(r, deps.graceMs ?? LIST_GRACE_MS));
    const newest = list();
    if (!newest.standIns.includes(me.pub) || !names(newest, call.from)) return 'its owner has named others since';
    if (newest.parts !== call.list.parts) return 'the newer list names other blocks';
    if (asked && newest !== gone) return 'its owner has signed a newer list, and the numbers may be others';

    const says = new Map(others.map(p => [p, verdictOf(answers.get(p), blocks, truth, ownAsk(p)).is]));
    let right = others.filter(p => says.get(p) === 'right'), count = right.length;
    if (asked) {
      const fit = rightAtMost(new Map(right.map(p => [numbers!.get(p)!, wordBytes(answers.get(p)!.get(ownAsk(p)[0]!)!)])), [], deps.random ?? Math.random);
      right = right.filter(p => !fit.wrong.includes(numbers!.get(p)!));
      count = Math.min(right.length, fit.atMost);
    }
    if (count >= enough) { mark.silentSince = undefined; return `${count} have it`; }
    const silent = newest.holders.filter(p => says.get(p) === 'silent').length;
    const refusing = newest.holders.filter(p => refused.has(p)).length;
    if (count + silent >= enough && count + refusing > few) {
      mark.silentSince ??= Date.now();
      if (Date.now() - mark.silentSince < secondLookMs()) return `${count} have it and ${silent} are silent: it looks again later`;
    }
    const sources = [call.addr, ...right.flatMap(p => deps.addrOf(p) ?? [])];
    let slices: Map<string, TakenSlice> | undefined;
    if (numbers) {
      const at = new Map([...others.filter(p => right.includes(p) || says.get(p) === 'silent')].flatMap(p => { const addr = deps.addrOf(p); return addr ? [[numbers.get(p)!, [addr]] as const] : []; }));
      slices = new Map([...own].map(([c, ref]) => [c, { ...ref, from: { root: cid, at } }]));
    }
    if (!await deps.takeIn(newest, call.parts, [...new Set(sources)], slices)) return 'not all of it could be fetched';
    mark.silentSince = undefined;
    await deps.store.recordList(newest);
    deps.taken(cid);
    return undefined;
  }
}
