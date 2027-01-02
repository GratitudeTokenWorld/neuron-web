/**
 * Owner-signed holder lists (DECISIONS.md D32 (a); engine/content/holder-list.ts),
 * held to be asked for: `GET /files?cid=&holders=1`. No topic carries them. The
 * reader re-verifies each, so this relay can withhold a list but not forge one.
 *
 * Bounded: one list per live file record, from an account whose attested open is
 * archived here, at most MAX_HOLDER_LISTS. Removers: `sweepHolderLists` (its
 * record withdrawn, gone or announced again; the list past maxListAgeMs), the
 * cap, and the wipe.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { verify as engineVerify } from '../src/engine/core/keys.js';
import { MAX_FUTURE_SKEW_MS } from '../src/engine/core/timestamps.js';
import {
  MAX_LISTS_PER_ANSWER, holderListPayload, listExpired, listStandsOn, parseHolderList, type HolderList,
} from '../src/engine/content/holder-list.js';
import { trimFairest } from '../src/engine/net/bounded-store.js';
import { ARCHIVE_ENABLED, HOLDER_LISTS_FILE } from './config.js';
import { archivedRootOf, engineBlockStore } from './engine-blocks.js';
import { fileKey, fileStore, type StoredFileRecord } from './files.js';
import { networkHeader, readJsonBody } from './http-util.js';
import { durableSaver, readStoredList } from './persist.js';
import {
  checkAndRecordIp, getClientIp, ipHolderListPostLog, HOLDER_LIST_POST_IP_MAX, PRESENCE_IP_WINDOW_MS,
} from './rate-limit.js';
import { forgetNetwork } from './network-keys.js';

/** ASSUMED, not measured; at most about 50 MB of JSON, and 120 MB if every file were in slices. */
export const MAX_HOLDER_LISTS = 20_000;
const TRIM_HEADROOM = 500;

interface HeldList { network: string; list: HolderList }

/** The list's file-record key → the list. Insertion order = last update here. */
export const holderListStore = new Map<string, HeldList>();
const saver = durableSaver(HOLDER_LISTS_FILE, () => JSON.stringify([...holderListStore.values()]));

const keyOf = (network: string, l: HolderList) => fileKey(network, { cid: l.cid, uploaderPub: l.owner });

/** Shares are per human, never per key: a main and its sub-accounts are 17 keys. */
const humanOf = (h: HeldList) => `${h.network}:${archivedRootOf(h.network, h.list.owner)}`;

export type HolderListResult =
  | 'stored' | 'stale' | 'malformed' | 'private' | 'future' | 'expired' | 'no-live-record' | 'bad-signature' | 'no-attested-open';

/** Admit a list, the cheapest check first; `opened` = is this account's attested open archived here (S40). */
export function acceptHolderList(
  raw: unknown, network: string, now = Date.now(),
  opened: (network: string, pub: string) => boolean = (n, p) => engineBlockStore.hasOpen(n, p),
): HolderListResult {
  const list = ARCHIVE_ENABLED ? parseHolderList(raw) : null;
  if (!list) return 'malformed';
  if (list.private) return 'private';
  if (list.timestamp > now + MAX_FUTURE_SKEW_MS) return 'future';
  if (listExpired(list, now)) return 'expired';
  const key = keyOf(network, list);
  if (!listStandsOn(fileStore.get(key), list)) return 'no-live-record';
  if ((holderListStore.get(key)?.list.timestamp ?? -1) >= list.timestamp) return 'stale';   // this owner's own lists only (T3)
  let ok = false;
  try { ok = engineVerify(list.signature, holderListPayload(list, network), list.owner); } catch { ok = false; }
  if (!ok) return 'bad-signature';
  if (!opened(network, list.owner)) return 'no-attested-open';
  holderListStore.delete(key);
  holderListStore.set(key, { network, list });
  saver.mark();
  const dropped = trimFairest(holderListStore, MAX_HOLDER_LISTS, TRIM_HEADROOM, humanOf);
  if (dropped > 0) console.log(`[Archive] Holder lists at cap — dropped ${dropped}, from the humans with most`);
  return 'stored';
}

/**
 * The lists standing on these rows of ONE cid: one per human, at most
 * MAX_LISTS_PER_ANSWER, each a random choice where there are more, so no set of
 * uploaders holds the places. A withdrawn row serves none from the moment its
 * tombstone is stored.
 */
export function holderListsFor(rows: Iterable<StoredFileRecord>, now = Date.now()): HolderList[] {
  const standing: HeldList[] = [];
  for (const row of rows) {
    const held = holderListStore.get(fileKey(row.network, row));
    if (held && listStandsOn(row, held.list) && !listExpired(held.list, now)) standing.push(held);
  }
  for (let i = standing.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [standing[i], standing[j]] = [standing[j]!, standing[i]!];
  }
  const byHuman = new Map<string, HolderList>();
  for (const h of standing) if (!byHuman.has(humanOf(h))) byHuman.set(humanOf(h), h.list);
  return [...byHuman.values()].slice(0, MAX_LISTS_PER_ANSWER);
}

/** Erase lists that expired, or whose file record no longer carries them. On a timer (server.ts), after the tombstone sweep. */
export function sweepHolderLists(now = Date.now()): number {
  let dropped = 0;
  for (const [key, held] of [...holderListStore]) {
    if (listStandsOn(fileStore.get(key), held.list) && !listExpired(held.list, now)) continue;
    holderListStore.delete(key);
    dropped++;
  }
  if (dropped > 0) saver.mark();
  return dropped;
}

export function clearHolderLists(network?: string) { forgetNetwork(network, holderListStore); saver.mark(); }

/** After loadFiles: a list means nothing without its record. */
export async function loadHolderLists() {
  for (const h of await readStoredList<HeldList>(HOLDER_LISTS_FILE)) {
    const list = parseHolderList(h?.list);
    if (list && typeof h.network === 'string') holderListStore.set(keyOf(h.network, list), { network: h.network, list });
  }
  sweepHolderLists();
  console.log(`[Archive] Loaded ${holderListStore.size} holder list(s)`);
}
/** Lists that come while one write is under way share the next: at most one write at a time, however many are posted. */
export const saveHolderLists = (): Promise<void> => saver.save();

const REPLY: Record<HolderListResult, [number, string?]> = {
  stored: [200],
  stale: [200],                 // the owner's own older copy: not an error
  malformed: [400, 'cid, owner, timestamp, holders (ascending account ids), standIns (account ids; 30 in all), parts and signature required'],
  private: [400, 'the list of a private file is for its holders only'],
  future: [400, 'list timestamp is in the future'],
  expired: [400, 'list is too old to be served; sign a new one'],
  'no-live-record': [404, 'no live file record of this owner, no newer than the list, is archived here'],
  'bad-signature': [403, 'signature must be the owner key\'s over the list'],
  'no-attested-open': [404, 'no attested open archived here for this owner yet'],
};

/** POST /holders — the owner's own signed list (x-network header). */
export async function handleHolderListPost(req: IncomingMessage, res: ServerResponse) {
  const json = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
  if (!checkAndRecordIp(ipHolderListPostLog, getClientIp(req), HOLDER_LIST_POST_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, json);
    res.end(JSON.stringify({ error: `Rate limit: max ${HOLDER_LIST_POST_IP_MAX} holder lists per IP per minute` })); return;
  }
  let body: unknown;
  try { body = await readJsonBody(req); } catch (e) {
    res.writeHead(400, json);
    res.end(JSON.stringify({ error: (e as Error).message })); return;
  }
  const result = acceptHolderList(body, networkHeader(req));
  // An owner told "stored" posts an unchanged list again only a day later (holder-list-publisher.ts).
  if (result === 'stored' || result === 'stale') {
    try { await saveHolderLists(); } catch (e) {
      console.error(`[Archive] holder list NOT stored: ${(e as Error).message}`);
      res.writeHead(503, json);
      res.end(JSON.stringify({ error: 'could not be stored here now - try again later' })); return;
    }
  }
  const [status, error] = REPLY[result];
  res.writeHead(status, json);
  res.end(JSON.stringify(error ? { error, code: result } : { ok: true, stored: result === 'stored' }));
}
