/**
 * The owner's own files that others keep in slices (docs/research/2027-01-01/pieces.md §10): which ones, what each holder has of them, and who gets what next. The rule is engine/content/slice-plan.ts.
 *
 * ⚠ Off ({@link SliceFilesDeps.on}) until the storage fee counts what is really kept: today such a file would be charged as ten copies.
 */
import { STEADY_PEOPLE } from '../../engine/content/intake';
import type { PieceBlock } from '../../engine/content/line-names';
import { countSlices, giveNumbers, planSlices, type SlicePlan } from '../../engine/content/slice-plan';
import { sliceLength, SLICES_AIM, SLICES_MAX, SLICES_REPAIR_AT } from '../../engine/content/slices';
import type { TrackedCidRecord } from '../node-records';
import type { StreamChunk } from '../smoke/manifest';
import { SLICE_LIST_PARTS, slicesOfNumber, tryDecodeSliceList, type SliceList } from '../smoke/slice-list';
import type { SmokeStore } from '../smoke-store';
import type { DrawnPart } from './slice-checks';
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

export interface SliceFilesDeps {
  store: Pick<SmokeStore, 'getBlock' | 'blockSize'> & { slices: Pick<SmokeStore['slices'], 'list'> };
  on: () => boolean;
  steadyPeople: () => number;
}

export class SliceFiles {
  private readonly open = new Map<string, Promise<SliceList | undefined>>();
  private readonly naming = new Map<string, Promise<StreamChunk[] | undefined>>();

  constructor(private readonly deps: SliceFilesDeps) {}

  /** Should a new file with these parts be kept in slices? */
  async wants(parts: readonly string[]): Promise<boolean> {
    if (!this.deps.on() || parts.length === 0 || this.deps.steadyPeople() < STEADY_PEOPLE) return false;
    return (await this.deps.store.blockSize(parts[0]!).catch(() => undefined) ?? 0) >= SLICED_FROM_BYTES;
  }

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
    const left = t.additionalCids.map((_, i) => i), out: DrawnPart[] = [];
    for (let n = Math.ceil(left.length / of); n > 0; n--) {
      const [part] = left.splice(Math.floor(random() * left.length), 1), name = t.slices.lists[Math.floor(part! / SLICE_LIST_PARTS)]?.cid, row = name && (await this.read(name))?.[part! % SLICE_LIST_PARTS];
      if (row) out.push({ tag: `${name.slice(-12)}${part! % SLICE_LIST_PARTS}`, cid: t.additionalCids[part!]!, bytes: sliceLength(row.size), nameOf: number => row.slices[number]!.cid });
    }
    return out;
  }

  private async read(cid: string): Promise<SliceList | undefined> {
    const known = this.open.get(cid) ?? this.deps.store.getBlock(cid).then(b => b ? tryDecodeSliceList(b) : undefined, () => undefined);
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

  /** Asked before, and not shown to have it yet: they may still be fetching. Nobody is waited for after {@link PATIENT_ROUNDS}. */
  pending(t: TrackedCid & { slices: SlicedFile }, rounds: number): string[] {
    return rounds >= PATIENT_ROUNDS ? [] : [...t.slices.numbers.keys()].filter(p => !t.confirmedProviders.has(p)).reverse();
  }

  plan(t: TrackedCid & { slices: SlicedFile }, candidates: readonly string[], isLive: (pub: string) => boolean, domainOf: (pub: string) => string | undefined): SlicePlan {
    return planSlices({ holders: t.confirmedProviders, numbers: t.slices.numbers, isLive, candidates, domainOf, placed: !!t.slices.placed });
  }
  give(s: SlicedFile, add: SlicePlan['add']): void { giveNumbers(s.numbers, add); }
}

export const isSliced = (t: TrackedCid): t is TrackedCid & { slices: SlicedFile } => t.slices !== undefined;
/** Holders remembered for one file, as MAX_CONFIRMED_PER_CID is for whole copies. */
export const MAX_SLICE_HOLDERS = 2 * SLICES_MAX;
