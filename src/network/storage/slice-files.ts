/**
 * The owner's own files that others keep in slices (docs/research/2027-01-01/pieces.md §10): which ones, what each holder has of them, and who gets what next. The rule is engine/content/slice-plan.ts.
 */
import { STEADY_PEOPLE } from '../../engine/content/intake';
import type { PieceBlock } from '../../engine/content/line-names';
import { countSlices, giveNumbers, planSlices, type SlicePlan } from '../../engine/content/slice-plan';
import { SLICES_AIM, SLICES_MAX, SLICES_REPAIR_AT } from '../../engine/content/slices';
import type { TrackedCidRecord } from '../node-records';
import type { StreamChunk } from '../smoke/manifest';
import { piecesRootOf } from '../smoke/pieces';
import { SLICE_LIST_PARTS, slicesOfNumber, tryDecodeSliceList, type SliceList } from '../smoke/slice-list';
import type { SmokeStore } from '../smoke-store';
import { partOfRow, type DrawnPart, type ListedPart } from './slice-checks';
import type { TrackedCid } from './types';

/** `numbers`: who was given which, the latest last, also those that are gone. `placed`: fifty were there once. */
export interface SlicedFile { lists: StreamChunk[]; numbers: Map<string, number>; placed?: boolean }
type SlicedRecord = NonNullable<TrackedCidRecord['slices']>;
export const slicedRecord = (s: SlicedFile | undefined): SlicedRecord | undefined => s && { ...s, numbers: [...s.numbers] };
export const slicedFromRecord = (r: SlicedRecord | undefined): SlicedFile | undefined => r && { ...r, numbers: new Map(r.numbers) };

/** Smaller files stay whole: fifty people, fifty requests and a list of seventy names cost more than the room they save. ASSUMED. */
export const SLICED_FROM_BYTES = 1024 * 1024;
/** Lists kept read: 2 GB of a file each, some megabytes of memory. */
const LISTS_OPEN = 4;
/** Repair rounds in which those who were asked and have not got it all yet are asked again before others get a number in their place. ASSUMED. */
const PATIENT_ROUNDS = 6;
/** So long after a holder was given a number, the storer makes that slice for it even when it has no copy any more. ASSUMED: a film at a slow line. */
export const GIVING_MS = 6 * 3_600_000;

export interface SliceFilesDeps {
  store: Pick<SmokeStore, 'getBlock' | 'blockSize'> & { slices: Pick<SmokeStore['slices'], 'list'> };
  /** A list of an own file that is not here any more: its holders have it. */
  fetchList?: (cid: string) => Promise<Uint8Array | undefined>;
  steadyPeople: () => number;
}

/** What the holder with this number has besides the root, by lists that are not this device's own. Undefined: one cannot be read now. */
export async function blocksByLists(lists: readonly string[], number: number, read: (cid: string) => Promise<Uint8Array | undefined>): Promise<PieceBlock[] | undefined> {
  const out: PieceBlock[] = [];
  for (const cid of lists) {
    const bytes = await read(cid), list = bytes && tryDecodeSliceList(bytes);
    if (!list) return undefined;
    out.push({ cid, size: bytes.byteLength, pieces: await piecesRootOf(bytes) }, ...slicesOfNumber(list, number));
  }
  return out;
}

export class SliceFiles {
  private readonly open = new Map<string, Promise<SliceList | undefined>>();
  private readonly naming = new Map<string, Promise<StreamChunk[] | undefined>>();

  /** `first list, number` → when it was given to somebody, who may be fetching it. In memory: after a start they are asked again. */
  private readonly giving = new Map<string, number>();

  constructor(private readonly deps: SliceFilesDeps) {}

  /** Should a file with these parts be kept in slices? `fileBytes`: for one that is not here. */
  async wants(parts: readonly string[], fileBytes = 0): Promise<boolean> {
    if (parts.length === 0 || !this.wantsSize(Infinity)) return false;
    return (await this.deps.store.blockSize(parts[0]!).catch(() => undefined) ?? fileBytes) >= SLICED_FROM_BYTES;
  }

  /** The same for a new file, before it is stored. */
  wantsSize(fileBytes: number): boolean { return this.deps.steadyPeople() >= STEADY_PEOPLE && fileBytes >= SLICED_FROM_BYTES; }

  /** Names the slices of a file that is here whole: seconds for each part. Once at a time for a file. False: not all of it is here. */
  async name(cid: string, t: TrackedCid): Promise<boolean> {
    if (t.slices) return true;
    const running = this.naming.get(cid) ?? this.deps.store.slices.list(cid, t.additionalCids);
    this.naming.set(cid, running);
    try {
      const lists = await running;
      if (lists) t.slices ??= { lists, numbers: new Map() };
      return !!lists;
    } finally { this.naming.delete(cid); }
  }
  isNaming(cid: string): boolean { return this.naming.has(cid); }

  /** The blocks one holder has besides the root: every list, and its slice of each part. Undefined: not a holder with a number, or a list cannot be read now. */
  async blocksAt(s: SlicedFile, pub: string): Promise<PieceBlock[] | undefined> {
    const number = s.numbers.get(pub);
    return number === undefined ? undefined : this.blocksOf(s, number);
  }
  async blocksOf(s: SlicedFile, number: number): Promise<PieceBlock[] | undefined> {
    const out: PieceBlock[] = s.lists.map(({ cid, pieces, size }) => ({ cid, pieces, size }));
    for (const { cid } of s.lists) {
      const list = await this.read(cid);
      if (!list) return undefined;
      out.push(...slicesOfNumber(list, number));
    }
    return out;
  }

  /** One part in so many of a large file, drawn anew each time, to ask its holders about. None: a list cannot be read now. */
  async draw(t: TrackedCid & { slices: SlicedFile }, of: number, random: () => number): Promise<DrawnPart[]> {
    return (await this.drawFrom(t.slices.lists.map(l => l.cid), of, random) ?? []).flatMap(p => { const cid = t.additionalCids[p.index]; return cid ? [{ ...p, cid }] : []; });
  }
  /** The same of anybody's file, by its lists. Undefined: one of them cannot be read here now. */
  async drawFrom(lists: readonly string[], of: number, random: () => number): Promise<ListedPart[] | undefined> {
    const last = await this.read(lists[lists.length - 1]!);
    if (!last) return undefined;
    const left = Array.from({ length: (lists.length - 1) * SLICE_LIST_PARTS + last.length }, (_, i) => i), out: ListedPart[] = [];
    for (let n = Math.ceil(left.length / of); n > 0; n--) {
      const index = left.splice(Math.floor(random() * left.length), 1)[0]!, name = lists[Math.floor(index / SLICE_LIST_PARTS)]!, row = (await this.read(name))?.[index % SLICE_LIST_PARTS];
      if (!row) return undefined;
      out.push(partOfRow(name, index, row));
    }
    return out;
  }

  private async read(cid: string): Promise<SliceList | undefined> {
    const known = this.open.get(cid) ?? this.deps.store.getBlock(cid).then(async b => b ?? await this.deps.fetchList?.(cid)).then(b => b ? tryDecodeSliceList(b) : undefined, () => undefined);
    this.open.delete(cid);
    this.open.set(cid, known);
    while (this.open.size > LISTS_OPEN) this.open.delete(this.open.keys().next().value!);
    const list = await known;
    if (!list && this.open.get(cid) === known) this.open.delete(cid);
    return list;
  }

  /** Slices that count now: no number and no person twice. */
  live(t: TrackedCid & { slices: SlicedFile }, isLive: (pub: string) => boolean, domainOf: (pub: string) => string | undefined): number {
    return countSlices([...t.confirmedProviders].filter(isLive), p => t.slices.numbers.get(p), domainOf).size;
  }
  /** Is it time to give more of them out? */
  isShort(s: SlicedFile, live: number): boolean { return live < (s.placed ? SLICES_REPAIR_AT + 1 : SLICES_AIM); }

  /** Asked before, and not shown to have it yet: they may still be fetching. After {@link PATIENT_ROUNDS} only those are waited for who are getting on with it (coming.ts).
   *  These come first in any case: the stand-ins get their numbers later, with the list (holder-list-publisher.ts), and would else be asked for slices that others are fetching. */
  pending(t: TrackedCid & { slices: SlicedFile }, rounds: number, coming: readonly string[]): string[] {
    const open = [...t.slices.numbers.keys()].filter(p => !t.confirmedProviders.has(p)).reverse(), at = open.filter(p => coming.includes(p));
    return rounds < PATIENT_ROUNDS ? [...at, ...open.filter(p => !at.includes(p))] : at;
  }

  plan(t: TrackedCid & { slices: SlicedFile }, candidates: readonly string[], isLive: (pub: string) => boolean, domainOf: (pub: string) => string | undefined): SlicePlan {
    return planSlices({ holders: t.confirmedProviders, numbers: t.slices.numbers, isLive, candidates, domainOf, placed: !!t.slices.placed });
  }
  give(s: SlicedFile, add: SlicePlan['add'], now: number): void {
    giveNumbers(s.numbers, add);
    for (const [k, at] of this.giving) if (now - at >= GIVING_MS) this.giving.delete(k);
    for (const { number } of add) this.giving.set(`${s.lists[0]!.cid} ${number}`, now);
  }
  /**
   * Somebody was given a slice just now, this number or any, and has not shown it yet. Only then does a storer without a copy put the part together for it: anybody may ask for a slice, and each part is ten fetches.
   * It keeps the part until they have theirs ({@link mayLetGo}), so it is fetched once.
   */
  isWaiting(t: TrackedCid & { slices: SlicedFile }, now: number, which?: number): boolean {
    const list = t.slices.lists[0]!.cid;
    for (const [p, n] of t.slices.numbers) if (t.confirmedProviders.has(p)) this.giving.delete(`${list} ${n}`);
    return [...t.slices.numbers.values()].some(n => (which ?? n) === n && now - (this.giving.get(`${list} ${n}`) ?? -Infinity) < GIVING_MS);
  }
  /** Enough people have shown their slices, and nobody is fetching: the storer needs no copy of its own. */
  mayLetGo(t: TrackedCid & { slices: SlicedFile }, shown: readonly string[], domainOf: (pub: string) => string | undefined, now: number): boolean {
    const { numbers, placed } = t.slices;
    return !!placed && !this.isWaiting(t, now) && countSlices(shown.filter(p => t.confirmedProviders.has(p)), p => numbers.get(p), domainOf).size > SLICES_REPAIR_AT;
  }
}

export const isSliced = (t: TrackedCid): t is TrackedCid & { slices: SlicedFile } => t.slices !== undefined;
/** Holders remembered for one file, as MAX_CONFIRMED_PER_CID is for whole copies. */
export const MAX_SLICE_HOLDERS = 2 * SLICES_MAX;
