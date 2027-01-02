/**
 * The storer's side of a file others keep in slices (docs/research/2027-01-01/pieces.md §10): it names them once, in a list, and keeps none. A holder that fetches one says where it is from,
 * `/block/<name>?of=<list>.<part>.<number>`, and it is made then.
 */
import { SLICES_MAX } from '../../engine/content/slices';
import { BlockRefusedError } from './local-blocks';
import type { StreamChunk } from './manifest';
import { piecesRootOf } from './pieces';
import { encodeSliceList, SLICE_LIST_PARTS, tryDecodeSliceList, type SlicedPart } from './slice-list';
import { nameSlices, slicesOfPart, SLICES_AT_ONCE } from './slice-maker';

export interface SliceRef { list: string; part: number; number: number }
/** A slice to be taken in. `from`: nobody has the part, so it is made from ten others; who has which number.
 *  `patience`: shared by all slices of a file, and used up by one: a storer that is always busy must not cost half a minute for each of a film's parts. */
export type TakenSlice = SliceRef & { from?: { root: string; at: ReadonlyMap<number, readonly string[]> }; patience?: { left: number } };
/** How often a busy storer is asked again for one slice, and how long after. ASSUMED: half a minute, and making four takes 0.15 s, or some seconds when it has to bring the part back first. */
export const BUSY_TRIES = 15, BUSY_WAIT_MS = 2_000;
export const sliceQuery = ({ list, part, number }: SliceRef): string => `?of=${list}.${part}.${number}`;
export function parseSliceRef(of: string | null): SliceRef | undefined {
  const m = /^([A-Za-z0-9]{1,128})\.(\d{1,4})\.(\d{1,2})$/.exec(of ?? '');
  const ref = m && { list: m[1]!, part: Number(m[2]), number: Number(m[3]) };
  return ref && ref.part < SLICE_LIST_PARTS && ref.number < SLICES_MAX ? ref : undefined;
}

/** Groups of four kept for who comes next: 3.4 MB each. Holders are asked together and go through a file in the same order. ASSUMED. */
const KEPT = 4;
/** Of 8 MB each. */
const KEPT_PARTS = 2;
/** And so many being made; who comes then is told to come again. Anybody may ask, and each costs 8 MB of reading and 150 ms. ASSUMED. */
const MAKING_MAX = 8;
/** After this without a question they are let go. */
const IDLE_MS = 60_000;

export interface SliceSourceDeps {
  /** Only what bears its name: slices of a damaged part would all fit each other, and nobody would notice. */
  read: (cid: string) => Promise<Uint8Array | null>;
  /** Was this slice given to somebody who may be fetching it? Nobody else needs one from here, and each costs 8 MB of reading. */
  wanted?: (ref: SliceRef) => boolean;
  /** The part is not here any more, for others have its slices: put together again, if this slice is one its owner has just given to somebody (storage/slice-files.ts). */
  again: (ref: SliceRef) => Promise<Uint8Array | undefined>;
  store: (bytes: Uint8Array) => Promise<string>;
  notes: {
    read(dir: 'slices' | 'slice-rows', name: string): Promise<Uint8Array | undefined>;
    write(dir: 'slices' | 'slice-rows', name: string, data: Uint8Array): Promise<void>;
    drop(dir: 'slices' | 'slice-rows', name: string): Promise<void>;
  };
  /** They go with the file. */
  file: (root: string, lists: readonly string[]) => Promise<void>;
  /** False once it was deleted. */
  has: (root: string) => Promise<boolean>;
}

const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

export class SliceSource {
  private readonly groups = new Map<string, Promise<Uint8Array[] | undefined>>();
  private readonly coming = new Map<string, Promise<Uint8Array | undefined>>();
  /** Parts brought back that may not be kept here: each serves several groups, and is ten fetches. */
  private readonly parts = new Map<string, Uint8Array>();
  private making = 0;
  private idle?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: SliceSourceDeps, private readonly cut = { name: nameSlices, some: slicesOfPart }) {}

  /**
   * The lists of an own file, one for each {@link SLICE_LIST_PARTS} parts. Some three seconds of a laptop for 8 MB (MEASURED), so each part's row is written down: a film begun goes on where it was after a restart.
   * Undefined: not all of it is here.
   */
  async list(root: string, parts: readonly string[]): Promise<StreamChunk[] | undefined> {
    const { deps } = this, out: StreamChunk[] = [];
    for (let from = 0; from < parts.length; from += SLICE_LIST_PARTS) {
      const some = parts.slice(from, from + SLICE_LIST_PARTS), rows: SlicedPart[] = [];
      for (const cid of some) {
        const row = await this.row(cid);
        if (!row || !(await deps.has(root))) {
          for (const c of parts) await deps.notes.drop('slice-rows', c);
          return undefined;
        }
        rows.push(row);
      }
      const bytes = encodeSliceList(rows), cid = await deps.store(bytes);
      await deps.notes.write('slices', cid, json(some));
      out.push({ cid, size: bytes.byteLength, pieces: await piecesRootOf(bytes) });
    }
    await deps.file(root, out.map(l => l.cid));
    for (const c of parts) await deps.notes.drop('slice-rows', c);
    return out;
  }

  private async row(cid: string): Promise<SlicedPart | undefined> {
    const { notes, read } = this.deps, noted = await notes.read('slice-rows', cid), known = noted && tryDecodeSliceList(noted);
    if (known) return known[0];
    const part = await read(cid);
    if (!part) return undefined;
    this.rest();
    const row = await this.cut.name(part);
    await notes.write('slice-rows', cid, encodeSliceList([row]));
    return row;
  }

  /** Undefined: not of a file here. Whoever asked sees by the name whether it is the one it wanted. */
  async serve({ list, part, number }: SliceRef): Promise<Uint8Array | undefined> {
    if (this.deps.wanted?.({ list, part, number }) === false) return undefined;
    const first = Math.floor(number / SLICES_AT_ONCE) * SLICES_AT_ONCE, key = `${list}.${part}.${first}`;
    let group = this.groups.get(key);
    if (!group) {
      if (this.making >= MAKING_MAX) throw new BlockRefusedError(503, 'Busy');
      this.making++;
      group = this.make({ list, part, number }, Array.from({ length: Math.min(SLICES_AT_ONCE, SLICES_MAX - first) }, (_, i) => first + i)).finally(() => { this.making--; });
      const made = group;
      made.then(s => { if (!s && this.groups.get(key) === made) this.groups.delete(key); }, () => { if (this.groups.get(key) === made) this.groups.delete(key); });
    }
    this.groups.delete(key);
    this.groups.set(key, group);
    while (this.groups.size > KEPT + this.making) this.groups.delete(this.groups.keys().next().value!);
    this.rest();
    return (await group)?.[number - first];
  }

  private async make(ref: SliceRef, numbers: readonly number[]): Promise<Uint8Array[] | undefined> {
    const { list, part } = ref, noted = await this.deps.notes.read('slices', list);
    if (!noted) return undefined;
    const cid = (JSON.parse(new TextDecoder().decode(noted)) as string[])[part], bytes = cid === undefined ? null : await this.deps.read(cid) ?? this.parts.get(cid) ?? await this.again(cid, ref);
    return bytes ? this.cut.some(bytes, numbers) : undefined;
  }

  /** Once for all who wait for a slice of it. */
  private again(cid: string, ref: SliceRef): Promise<Uint8Array | undefined> {
    const coming = this.coming.get(cid) ?? this.deps.again(ref).then((bytes) => {
      if (bytes) this.parts.set(cid, bytes);
      while (this.parts.size > KEPT_PARTS) this.parts.delete(this.parts.keys().next().value!);
      return bytes;
    }).finally(() => { this.coming.delete(cid); });
    this.coming.set(cid, coming);
    return coming;
  }

  private rest(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.making > 0) { this.rest(); return; }
      this.groups.clear();
      this.parts.clear();
    }, IDLE_MS);
    (this.idle as { unref?: () => void }).unref?.();
  }
}
