/**
 * Who holds a public file, as its OWNER signed it (DECISIONS.md D32 (a),
 * ARCHITECTURE.md §8.5): the holders the owner's own probes have proven. An
 * archive can withhold a list, never forge one, and a wrong list costs a reader
 * a few bounded probes.
 *
 * It names KEYS, never addresses: an address comes from the holder's own signed
 * beacon, so an owner cannot aim readers at a party of its choosing.
 *
 * It also names the STAND-INS: who takes the file over, in that order, when
 * holders go while the owner is away (network/storage/watch.ts). The owner picks
 * them itself, so no holder can give a place to a friend. Holders keep the list
 * of a file they hold, private ones included; relays only those of public files.
 *
 * Pure; verification is injected, as in file-index.ts.
 */

import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { MAX_REPLICA_TARGET } from './custody.js';
import { SLICES_MAX } from './slices.js';
import { liveUploaders, tombstoneRetainMs, type FileRecord } from './file-index.js';

export interface HolderList {
  /** The file's root CID. It covers the chunks: a holder sends no receipt before it has them all. */
  cid: string;
  /** The owner's engine id — `FileRecord.uploaderPub`. */
  owner: string;
  /** The owner's clock; orders this owner's lists for this CID only (T3). */
  timestamp: number;
  /** Engine ids, strictly ascending. */
  holders: string[];
  /** Engine ids in the order they are called, none of them a holder. */
  standIns: string[];
  /** `partsHash` of the file's other blocks: whoever passes the file on can add none and leave none out. */
  parts: string;
  /**
   * The file is kept in slices (slices.ts): the names of its slice lists, in order, and the number of each holder, then of each
   * stand-in, as they stand above. No number twice: two people with the same slice are one copy of it. `parts` covers the lists alone.
   */
  slices?: { lists: string[]; numbers: number[] };
  /** Not a public file: for its holders only, and no relay takes it. */
  private?: true;
  signature: string;
}

/** Holders and stand-ins together. */
export const MAX_LISTED_HOLDERS = MAX_REPLICA_TARGET;
/** As JSON. A full list with the longest CID is 2,569 B. */
export const MAX_HOLDER_LIST_BYTES = 2_688;
/** Of a file in slices: seventy names with their numbers, 5,400 B. */
export const MAX_SLICED_LIST_BYTES = 6_144;
/** Slice lists one file has at most: a request names 16 GB (network/storage/payloads.ts), and a list 2 GB. */
export const MAX_SLICE_LISTS = 8;
/** Lists of different owners one archive answers for a CID; also what a reader takes from one archive. */
export const MAX_LISTS_PER_ANSWER = 5;

const CID = /^[A-Za-z0-9-]{1,128}$/;      // no '|': it separates the signed fields
const ENGINE_ID = /^0[23][0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const DIGEST = /^[0-9a-f]{64}$/;

type Verify = (payload: string, pub: string, signature: string) => Promise<boolean> | boolean;

/** The exact bytes the owner signs. The network is in them, so a testnet list is no mainnet list. */
export function holderListPayload(l: Omit<HolderList, 'signature'>, network: string): string {
  return `holders-v3|${network}|${l.cid}|${l.owner}|${l.timestamp}|${l.holders.join(',')}|${l.standIns.join(',')}|${l.parts}`
    + `|${l.private ? 'private' : 'public'}|${l.slices ? `${l.slices.lists.join(',')};${l.slices.numbers.join(',')}` : 'whole'}`;
}

/** The blocks a file has besides its root, as a set: in no order, each once. */
export function partsHash(cids: Iterable<string>): string {
  return bytesToHex(sha256(utf8ToBytes([...new Set(cids)].sort().join(','))));
}

function parseSlices(raw: unknown, named: number): HolderList['slices'] | null {
  const { lists, numbers } = (raw ?? {}) as { lists?: unknown; numbers?: unknown };
  if (!Array.isArray(lists) || lists.length === 0 || lists.length > MAX_SLICE_LISTS || new Set(lists).size !== lists.length) return null;
  if (!lists.every(c => typeof c === 'string' && CID.test(c))) return null;
  if (!Array.isArray(numbers) || numbers.length !== named || new Set(numbers).size !== named) return null;
  if (!numbers.every(n => Number.isInteger(n) && n >= 0 && n < SLICES_MAX && !Object.is(n, -0))) return null;
  return { lists: [...lists] as string[], numbers: [...numbers] as number[] };
}

/** A well-formed list holding only the signed fields, or null. No crypto. */
export function parseHolderList(raw: unknown): HolderList | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.cid !== 'string' || !CID.test(r.cid)) return null;
  if (typeof r.owner !== 'string' || !ENGINE_ID.test(r.owner)) return null;
  if (typeof r.signature !== 'string' || !SIGNATURE.test(r.signature)) return null;
  if (!Number.isSafeInteger(r.timestamp) || (r.timestamp as number) <= 0) return null;
  const most = r.slices === undefined ? MAX_LISTED_HOLDERS : SLICES_MAX;
  if (!Array.isArray(r.holders) || r.holders.length === 0 || r.holders.length > most) return null;
  const holders = r.holders as unknown[];
  for (let i = 0; i < holders.length; i++) {
    const h = holders[i];
    // Strictly ascending: no duplicate, and one encoding per set.
    if (typeof h !== 'string' || !ENGINE_ID.test(h) || (i > 0 && h <= (holders[i - 1] as string))) return null;
  }
  if (!Array.isArray(r.standIns) || holders.length + r.standIns.length > most) return null;
  const named = new Set(holders);
  for (const s of r.standIns as unknown[]) {
    if (typeof s !== 'string' || !ENGINE_ID.test(s) || named.has(s)) return null;
    named.add(s);
  }
  if (typeof r.parts !== 'string' || !DIGEST.test(r.parts) || (r.private !== undefined && r.private !== true)) return null;
  const slices = r.slices === undefined ? undefined : parseSlices(r.slices, named.size);
  if (slices === null) return null;
  const list: HolderList = {
    cid: r.cid, owner: r.owner, timestamp: r.timestamp as number, holders: [...holders] as string[],
    standIns: [...r.standIns] as string[], parts: r.parts, ...(slices ? { slices } : {}), ...(r.private ? { private: true as const } : {}), signature: r.signature,
  };
  return JSON.stringify(list).length <= (slices ? MAX_SLICED_LIST_BYTES : MAX_HOLDER_LIST_BYTES) ? list : null;
}

/** Who has which slice, by this list: the stand-ins too, for one that was called has it. Undefined: whole copies. */
export function numbersIn(list: HolderList): Map<string, number> | undefined {
  return list.slices && new Map([...list.holders, ...list.standIns].map((pub, i) => [pub, list.slices!.numbers[i]!]));
}

/** Which confirmed holders a list names: live ones first when there are more than fit. */
export function chooseHolders(confirmed: Iterable<string>, isLive: (pub: string) => boolean, most = MAX_LISTED_HOLDERS): string[] {
  const all = [...new Set(confirmed)].filter(p => ENGINE_ID.test(p)).sort();
  const live = all.filter(isLive);
  const lapsed = all.filter(p => !live.includes(p));
  return [...live, ...lapsed].slice(0, most).sort();
}

/**
 * How long a list counts, for relays, readers and stand-ins alike: a year, for as
 * long as the owner may be away and its file still be kept whole. Must stay below
 * the tombstone's life: past that, an old list would bring a withdrawn file back.
 */
export function maxListAgeMs(): number { return tombstoneRetainMs() / 2; }
export function listExpired(list: Pick<HolderList, 'timestamp'>, now: number): boolean {
  return now - list.timestamp > maxListAgeMs();
}

/** Does this record, its uploader's newest, let `list` stand? A withdrawal, or a later announcement, ends it. */
export function listStandsOn(record: Pick<FileRecord, 'timestamp' | 'removed'> | undefined, list: HolderList): boolean {
  return !!record && !record.removed && list.timestamp >= record.timestamp;
}

/**
 * The newest verified list of each uploader of `cid`. A list counts only beside
 * its owner's own verified live record; lists of different owners are never
 * ranked against each other (SCREENING.md §15).
 */
export async function verifiedHolderLists(
  lists: Iterable<unknown>, records: Iterable<FileRecord>, cid: string, network: string, verify: Verify, now = Date.now(),
): Promise<HolderList[]> {
  const uploaders = await liveUploaders(records, cid, verify);
  const newest = new Map<string, HolderList>();
  for (const raw of lists) {
    const l = parseHolderList(raw);
    if (!l || l.private || l.cid !== cid || listExpired(l, now) || !listStandsOn(uploaders.get(l.owner), l)) continue;
    if ((newest.get(l.owner)?.timestamp ?? -1) >= l.timestamp) continue;
    if (await verify(holderListPayload(l, network), l.owner, l.signature)) newest.set(l.owner, l);
  }
  return [...newest.values()];
}
