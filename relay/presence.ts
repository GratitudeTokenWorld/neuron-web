/**
 * Presence beacons, held to be ASKED for (DECISIONS.md D8): an account that
 * holds content — a provider, or an uploader with its own copy — POSTs its
 * signed beacon (`engine/content/presence.ts`); anyone GETs the beacons of the
 * accounts it names. This replaces the global storage/receipts topic, which
 * carried every beacon to every node. A relay can withhold a beacon but not
 * forge one: the client re-verifies each (storage/presence-routing.ts), and
 * asks every relay it knows.
 *
 * Bounded (SCREENING.md §1): one beacon per account this relay's directory
 * holds, dropped one lease after it was signed, and capped at MAX_PRESENCE
 * besides. A directory record is self-signed (accounts.ts), so that gate costs
 * a keypair, not a human (ARCHITECTURE §13 S40). In memory: a restart empties
 * it, and holders re-post every stats period (StorageManager.refreshPresence).
 *
 * The same beacons decide which registered providers `/providers` LISTS
 * (engine-row-store.ts): one heard within DISCOVERY_LISTED_MS. Self-posted, so
 * it only narrows which candidates an asker then probes itself — selection,
 * liveness and every count stay on the asker's own observations (D7, D11).
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { verify as engineVerify } from '../src/engine/core/keys.js';
import {
  presencePayload, presenceRepostMs, MAX_REGION_HINT_LENGTH, PRESENCE_MAX_SKEW_MS, type PresenceBeacon, type SignedPresence,
} from '../src/engine/content/presence.js';
import { MAX_OFFLINE_MS } from '../src/engine/content/provider-ledger.js';
import { accountStore } from './accounts.js';
import { networkHeader, networkParam, readJsonBody } from './http-util.js';
import {
  checkAndRecordIp, getClientIp, ipPresenceGetLog, ipPresencePostLog,
  PRESENCE_IP_WINDOW_MS, PRESENCE_GET_IP_MAX, PRESENCE_POST_IP_MAX,
} from './rate-limit.js';

/**
 * Beacons held at once, all networks. ASSUMED: far above the accounts one relay
 * directory holds today. The directory gate costs only a keypair, so this cap
 * is what bounds memory (S40).
 */
export const MAX_PRESENCE = 100_000;
/** Accounts one GET may name: a discovery page is ≤ 50 providers (/providers). */
export const MAX_PRESENCE_QUERY = 64;
/**
 * How long a beacon is served: one lease at production timing. A client applies
 * its own profile's bound to what it is served (presence-routing.ts), so a
 * `fast` dev client simply ignores the older ones.
 */
export const PRESENCE_TTL_MS = MAX_OFFLINE_MS;
/**
 * How long a provider stays on discovery pages after this relay last heard a
 * newer beacon from it: three re-post periods (90 min at production timing), so
 * two lost posts do not drop it. Measured from the EARLIER of the beacon's own
 * time and its arrival, so neither a replay nor the signer's clock extends it.
 * Precision: the sweep that unlists runs every IP_LOG_SWEEP_MS.
 */
export const DISCOVERY_LISTED_MS = 3 * presenceRepostMs();
/** An engine account id and a smoke address are both far shorter. */
const MAX_FIELD_LENGTH = 128;

interface HeldPresence {
  network: string;
  env: SignedPresence;
  /** When this relay stored it — only a strictly newer beacon moves it. */
  heardAt: number;
  /** Listed for discovery; cleared by the sweep once DISCOVERY_LISTED_MS has passed. */
  listed: boolean;
}

/** `${network}:${pub}` → the account's newest beacon. Insertion order = last update, oldest first. */
export const presenceStore = new Map<string, HeldPresence>();
const keyOf = (network: string, pub: string) => `${network}:${pub}`;
const listedAt = (h: HeldPresence, now: number) => now - Math.min(h.env.beacon.ts, h.heardAt) <= DISCOVERY_LISTED_MS;

type ListingListener = (network: string, pub: string) => void;
const listingListeners: ListingListener[] = [];
/** Told whenever an account's discovery listing may have changed (engine-blocks.ts re-places it). */
export function onDiscoveryListingChange(fn: ListingListener) { listingListeners.push(fn); }
function listingChanged(h: HeldPresence) {
  for (const fn of listingListeners) fn(h.network, h.env.beacon.pub);
}

/**
 * Is `pub` listed for discovery in `network`: a beacon held and heard within
 * DISCOVERY_LISTED_MS (as of the last sweep). What the provider index asks
 * when it places a provider.
 */
export function isListedForDiscovery(network: string, pub: string): boolean {
  return presenceStore.get(keyOf(network, pub))?.listed ?? false;
}

export type PresenceResult =
  | 'stored' | 'stale' | 'malformed' | 'future' | 'expired' | 'bad-signature' | 'unknown-account';

const isShortString = (v: unknown, max = MAX_FIELD_LENGTH) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isOptionalCount = (v: unknown) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

/** Only the fields the signature covers, so nothing unsigned is stored or served. */
function wellFormed(raw: unknown): SignedPresence | null {
  const env = raw as { beacon?: Record<string, unknown>; signature?: unknown } | null;
  const b = env?.beacon;
  if (!b || typeof b !== 'object' || !isShortString(env?.signature, 512)) return null;
  if (!isShortString(b.pub) || typeof b.ts !== 'number' || !Number.isFinite(b.ts)) return null;
  if (b.smokeAddr !== undefined && !isShortString(b.smokeAddr)) return null;
  if (b.countryCode !== undefined && !isShortString(b.countryCode, MAX_REGION_HINT_LENGTH)) return null;
  if (!isOptionalCount(b.capacityGB) || !isOptionalCount(b.storedBytes)) return null;
  const beacon: PresenceBeacon = {
    pub: b.pub as string, ts: b.ts,
    smokeAddr: b.smokeAddr as string | undefined, countryCode: b.countryCode as string | undefined,
    capacityGB: b.capacityGB as number | undefined, storedBytes: b.storedBytes as number | undefined,
  };
  return { beacon, signature: env!.signature as string };
}

/** Admit a beacon (the rules above); `known` = is this account in the directory. */
export function acceptPresence(
  raw: unknown, network: string, now = Date.now(),
  known: (network: string, pub: string) => boolean = (n, p) => accountStore.has(keyOf(n, p)),
): PresenceResult {
  const env = wellFormed(raw);
  if (!env) return 'malformed';
  const { beacon } = env;
  if (beacon.ts > now + PRESENCE_MAX_SKEW_MS) return 'future';
  if (now - beacon.ts > PRESENCE_TTL_MS) return 'expired';
  let ok = false;
  try { ok = engineVerify(env.signature, presencePayload(beacon), beacon.pub); } catch { ok = false; }
  if (!ok) return 'bad-signature';
  // After the signature, so junk costs a verify only. The directory record is
  // self-signed too: this gate costs a keypair (S40). Who is LISTED for
  // discovery is bounded by the archived open instead (engine-row-store.ts).
  if (!known(network, beacon.pub)) return 'unknown-account';
  const key = keyOf(network, beacon.pub);
  const prev = presenceStore.get(key);
  if (prev && prev.env.beacon.ts >= beacon.ts) return 'stale';   // T3: orders this signer's own beacons only
  presenceStore.delete(key);                                      // re-insert: the map stays oldest-update first
  const held: HeldPresence = { network, env, heardAt: now, listed: false };
  held.listed = listedAt(held, now);   // a beacon signed long ago routes, but does not list
  presenceStore.set(key, held);
  if ((prev?.listed ?? false) !== held.listed) listingChanged(held);
  while (presenceStore.size > MAX_PRESENCE) {
    const oldest = presenceStore.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const evicted = presenceStore.get(oldest)!;
    presenceStore.delete(oldest);
    if (evicted.listed) listingChanged(evicted);
  }
  return 'stored';
}

/** The held beacons of the accounts named, still within the TTL. Bounded by MAX_PRESENCE_QUERY. */
export function lookupPresence(network: string, pubs: readonly string[], now = Date.now()): SignedPresence[] {
  const out: SignedPresence[] = [];
  for (const pub of new Set(pubs.slice(0, MAX_PRESENCE_QUERY))) {
    const held = presenceStore.get(keyOf(network, pub));
    if (held && now - held.env.beacon.ts <= PRESENCE_TTL_MS) out.push(held.env);
  }
  return out;
}

/**
 * Drop beacons past the TTL, and unlist from discovery those not heard within
 * DISCOVERY_LISTED_MS — the discovery index's remover. On a timer (server.ts),
 * never per request.
 */
export function sweepPresence(now = Date.now()): number {
  let dropped = 0;
  for (const [key, held] of [...presenceStore]) {
    const expired = now - held.env.beacon.ts > PRESENCE_TTL_MS;
    const unlist = held.listed && (expired || !listedAt(held, now));
    if (expired) { presenceStore.delete(key); dropped++; }
    else if (unlist) held.listed = false;
    if (unlist) listingChanged(held);
  }
  return dropped;
}

/** Wipe: every listing goes with its beacon. */
export function clearPresence() {
  const listed = [...presenceStore.values()].filter(h => h.listed);
  presenceStore.clear();
  for (const h of listed) listingChanged(h);
}

const REPLY: Record<PresenceResult, [number, string?]> = {
  stored: [200],
  stale: [200],                 // the holder's own older copy: not an error
  malformed: [400, 'beacon{pub, ts, smokeAddr?, countryCode?, capacityGB?, storedBytes?} and signature required'],
  future: [400, 'beacon timestamp is in the future'],
  expired: [400, 'beacon is older than one lease'],
  'bad-signature': [403, 'signature must be the account key\'s over the beacon'],
  'unknown-account': [404, 'no account record for this key here yet — retry after the account is archived'],
};

const json = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

/** POST /presence — a holder's own signed beacon (x-network header). */
export async function handlePresencePost(req: IncomingMessage, res: ServerResponse) {
  if (!checkAndRecordIp(ipPresencePostLog, getClientIp(req), PRESENCE_POST_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, json);
    res.end(JSON.stringify({ error: `Rate limit: max ${PRESENCE_POST_IP_MAX} beacons per IP per minute` })); return;
  }
  let body: unknown;
  try { body = await readJsonBody(req); } catch (e) {
    res.writeHead(400, json);
    res.end(JSON.stringify({ error: (e as Error).message })); return;
  }
  const result = acceptPresence(body, networkHeader(req));
  const [status, error] = REPLY[result];
  res.writeHead(status, json);
  res.end(JSON.stringify(error ? { error } : { ok: true, stored: result === 'stored' }));
}

/** GET /presence?network=<n>&pub=<a>&pub=<b>… — at most MAX_PRESENCE_QUERY accounts. */
export function handlePresenceGet(req: IncomingMessage, res: ServerResponse) {
  if (!checkAndRecordIp(ipPresenceGetLog, getClientIp(req), PRESENCE_GET_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, json);
    res.end(JSON.stringify({ error: `Rate limit: max ${PRESENCE_GET_IP_MAX} presence queries per IP per minute` })); return;
  }
  const q = new URL(req.url!, 'http://localhost').searchParams;
  const pubs = q.getAll('pub').filter(p => isShortString(p));
  if (pubs.length === 0 || pubs.length > MAX_PRESENCE_QUERY) {
    res.writeHead(400, json);
    res.end(JSON.stringify({ error: `name 1–${MAX_PRESENCE_QUERY} accounts as pub=…` })); return;
  }
  res.writeHead(200, json);
  res.end(JSON.stringify({ beacons: lookupPresence(networkParam(q), pubs) }));
}
