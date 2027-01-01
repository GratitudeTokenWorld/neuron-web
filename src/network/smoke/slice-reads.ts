/**
 * Reading a file that others keep in slices (docs/research/2027-01-01/pieces.md §10): which of its parts is made of what, and that what comes out is the part. Whom to ask, and when to ask another: slice-reader.ts.
 *
 * Nothing here is believed. The owner's list says who has which number, and the slice list how the slices are called; a slice is held against its name, and the part put together against the name the manifest has for it.
 */
import { sliceLength, SLICES_NEEDED } from '../../engine/content/slices';
import { gatherSlices, type SliceFetch } from './slice-reader';
import type { SliceRef } from './slice-source';
import { SLICE_LIST_PARTS, tryDecodeSliceList, type SliceList } from './slice-list';

/** One owner's word on a file: its slice lists in order, and where each number can be had. */
export interface SlicedAt { lists: readonly string[]; at: ReadonlyMap<number, readonly string[]> }
export interface SliceServed { addr: string; cid: string; bytes: number }

export interface SliceReadsDeps {
  /** A slice list, here or from anybody who has the file. */
  list: (root: string, cid: string) => Promise<Uint8Array>;
  fetch: SliceFetch;
  make: (have: ReadonlyMap<number, Uint8Array>, size: number) => Promise<Uint8Array>;
  others: (have: ReadonlyMap<number, Uint8Array>, size: number, numbers: readonly number[]) => Promise<Uint8Array[]>;
  isPart: (cid: string, bytes: Uint8Array) => Promise<boolean>;
  failed: (root: string, addr: string) => void;
}

/** Lists kept read: 2 GB of a file each, some megabytes of memory. */
const LISTS_OPEN = 2;

export class SliceReads {
  private readonly open = new Map<string, Promise<SliceList | undefined>>();
  constructor(private readonly deps: SliceReadsDeps) {}

  /** The `index`-th part of this file from ten of those who have a slice of it. Undefined: not by these lists; whoever has the whole of it may. */
  async part(root: string, cid: string, index: number, files: readonly SlicedAt[], timeoutMs: number): Promise<{ data: Uint8Array; from: SliceServed[] } | undefined> {
    const { deps } = this, until = Date.now() + timeoutMs;
    for (const [i, { lists, at }] of files.entries()) {
      const name = lists[Math.floor(index / SLICE_LIST_PARTS)];
      if (!name || at.size < SLICES_NEEDED) continue;
      try {
        const row = (await this.read(root, name))?.[index % SLICE_LIST_PARTS];
        if (!row) throw new Error('its slice list cannot be read');
        const from: SliceServed[] = [];
        const have = await gatherSlices(row, sliceLength(row.size), at, async (addr, slice, size, signal) => {
          const bytes = await deps.fetch(addr, slice, size, signal);
          from.push({ addr, cid: slice, bytes: size });
          return bytes;
        }, { failed: addr => deps.failed(root, addr), timeoutMs: Math.max(1, (until - Date.now()) / (files.length - i)) });   // one whose holders only trickle does not take the others' time
        const data = await deps.make(have, row.size);
        // Ten right slices of a wrong list: its owner named something else than the file.
        if (!await deps.isPart(cid, data)) throw new Error('its slices make another part');
        return { data, from };
      } catch (e) { console.warn(`[SmokeStore] part ${index} of ${root.slice(0, 16)}… not from slices: ${e instanceof Error ? e.message : String(e)}`); }
    }
    return undefined;
  }

  /** A lost slice made again from ten others; nobody needs to have the part. Rejects when it cannot be. */
  async slice(root: string, cid: string, { list, part, number }: SliceRef, at: SlicedAt['at'], timeoutMs: number): Promise<Uint8Array> {
    const row = (await this.read(root, list))?.[part];
    if (!row) throw new Error('its slice list cannot be read');
    const have = await gatherSlices(row, sliceLength(row.size), at, this.deps.fetch, { failed: addr => this.deps.failed(root, addr), timeoutMs });
    const [made] = await this.deps.others(have, row.size, [number]);
    if (!made || !await this.deps.isPart(cid, made)) throw new Error('ten slices make another one than the list names');
    return made;
  }

  private async read(root: string, cid: string): Promise<SliceList | undefined> {
    const known = this.open.get(cid) ?? this.deps.list(root, cid).then(tryDecodeSliceList);
    this.open.delete(cid);
    this.open.set(cid, known);
    while (this.open.size > LISTS_OPEN) this.open.delete(this.open.keys().next().value!);
    try {
      const list = await known;
      if (!list) this.open.delete(cid);
      return list;
    } catch (e) { this.open.delete(cid); throw e; }
  }
}
