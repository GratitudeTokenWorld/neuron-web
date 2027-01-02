/**
 * Account-record archive (G1 directory tier, `/resolve`).
 * `${network}:${pub}` → record. Only ENGINE-VERIFIED records (self-signed
 * `account:{pub}:{username}:{createdAt}:{faceMapHash}`), so a forgery cannot
 * evict a real one — and since S40 (c) only for an account whose ATTESTED OPEN
 * this relay has archived, so a directory entry costs a human, not a keypair.
 * A record that arrives before its open (the client publishes both at once, on
 * different topics) waits in a bounded pending set until the open lands.
 * Owns the store, the pending set and their dirty bit.
 */

import { verify as engineVerify } from '../src/engine/core/keys.js';
// One builder for signer and verifier (SCREENING.md §3).
import { accountRecordPayload, type AccountRecord as SignedAccountRecord } from '../src/network/account-resolver.js';
import { ACCOUNTS_FILE, ARCHIVE_ENABLED, dlog } from './config.js';
import { durableSaver, readStoredList } from './persist.js';
import { nameKey, usernameRegistry, type UsernameClaim } from './usernames.js';
import { parseName } from '../src/engine/core/sub-accounts.js';
import { forgetNetwork, ofNetwork } from './network-keys.js';

export type AccountRecord = Record<string, unknown>;

/**
 * `${network}:${pub}` → record, with the lowercased-username index the
 * unattested `/resolve` fallback reads (it scanned every record per request).
 * Maintained inside set/delete/clear, so whatever replaces a record (a newer
 * version under another name) or removes it (the wipe) moves or drops its
 * index entry too. Do not construct with entries: Map's constructor would call
 * `set` before the index exists.
 */
export class AccountStore extends Map<string, AccountRecord> {
  /** `${network}\0${lowercased username}` → store keys filed under it. */
  readonly #byName = new Map<string, Set<string>>();
  /** store key → the name bucket it is filed in. */
  readonly #filedAs = new Map<string, string>();

  override set(key: string, rec: AccountRecord): this {
    const bucket = typeof rec.network === 'string'
      ? `${rec.network}\u0000${String(rec.username).toLowerCase()}` : undefined;
    if (this.#filedAs.get(key) !== bucket) {
      this.#unfile(key);
      if (bucket !== undefined) {
        let keys = this.#byName.get(bucket);
        if (!keys) this.#byName.set(bucket, keys = new Set());
        keys.add(key);
        this.#filedAs.set(key, bucket);
      }
    }
    return super.set(key, rec);
  }

  override delete(key: string): boolean {
    this.#unfile(key);
    return super.delete(key);
  }

  override clear(): void {
    super.clear();
    this.#byName.clear(); this.#filedAs.clear();
  }

  /** The records in `network` whose username lowercases to `name`. */
  named(network: string, name: string): AccountRecord[] {
    return [...this.#byName.get(`${network}\u0000${name}`) ?? []].map(k => super.get(k)!);
  }

  #unfile(key: string) {
    const bucket = this.#filedAs.get(key);
    if (bucket === undefined) return;
    this.#filedAs.delete(key);
    const keys = this.#byName.get(bucket)!;
    keys.delete(key);
    if (keys.size === 0) this.#byName.delete(bucket);
  }
}

export const accountStore = new AccountStore();
const saver = durableSaver(ACCOUNTS_FILE, () => JSON.stringify([...accountStore.values()]));

/** Is `pub`'s attested open archived here (engine-blocks.ts sets it: `EngineRowStore.hasOpen`). Unset: nothing is. */
let openArchived: (network: string, pub: string) => boolean = () => false;
export function setAccountOpenGate(fn: (network: string, pub: string) => boolean) { openArchived = fn; }
let deviceOf: (network: string, pub: string) => { main: string; label: string } | undefined = () => undefined;
export function setDeviceLookup(fn: typeof deviceOf) { deviceOf = fn; }

/** Does the attested registry give this name to another account? Anybody can sign a record of their own account with it. */
function takenFrom(network: string, pub: string, name: string, registry: ReadonlyMap<string, UsernameClaim>): boolean {
  const holder = registry.get(nameKey(network, name))?.accountId;
  return !!holder && holder !== pub;
}

/** A name with a dot belongs to a device of the person it names (ARCHITECTURE §10.7), and to nobody else: `home.maria` would pass for Maria's. */
function mayBear(network: string, pub: string, username: string): boolean {
  const name = parseName(username.toLowerCase());
  if (!name) return false;
  if (!name.label) return !takenFrom(network, pub, name.root, usernameRegistry);
  const is = deviceOf(network, pub);
  return is?.label === name.label && resolveAccount(network, null, name.root, accountStore, usernameRegistry).record?.pub === is.main;
}

/** A record's JSON: 420 B (probe) to 4,790 B on the live relays (MEASURED 2026-12-20, 4 records each); 3× headroom. */
export const MAX_ACCOUNT_RECORD_BYTES = 16 * 1024;
/**
 * The pending set (records whose open is not archived here yet). Its removers: the open arriving (admitted),
 * `ttlMs` (expired — the owner republishes every 20 s, so a real account's record comes back),
 * a wipe. A full set refuses new entries and never evicts: once an open is archived its record bypasses the
 * set, so a flood can delay no honest record past its open. Memory only.
 */
export const PENDING_ACCOUNTS = {
  ttlMs: 5 * 60_000,
  /** ≤ 10,000 × 16 KB = 160 MB at the size cap; 48 MB at the largest record measured. */
  max: 10_000,
  /**
   * Per source: the originating gossip peer (a libp2p key — free to mint, so `max` is the real bound), a
   * peer relay's backfill, or boot. Records carry no client IP: browsers reach the relay through Caddy.
   */
  perSource: 32,
};

interface PendingRecord { rec: AccountRecord; at: number; source: string }
/** key → pending record; insertion order = age (a replacement is re-inserted), so expiry is a prefix. */
const pendingAccounts = new Map<string, PendingRecord>();
const pendingPerSource = new Map<string, number>();
let pendingRefused = 0;

function dropPending(key: string) {
  const p = pendingAccounts.get(key);
  if (!p) return;
  pendingAccounts.delete(key);
  const n = (pendingPerSource.get(p.source) ?? 1) - 1;
  if (n > 0) pendingPerSource.set(p.source, n); else pendingPerSource.delete(p.source);
}

/** Drop expired pending records (on every hold and on a timer, server.ts). */
export function sweepPendingAccounts(now = Date.now()) {
  for (const [key, p] of pendingAccounts) {
    if (now - p.at < PENDING_ACCOUNTS.ttlMs) break;
    dropPending(key);
  }
  if (pendingRefused > 0) {
    console.log(`[Archive] pending directory at its cap: refused ${pendingRefused} record(s) whose open is not archived here`);
    pendingRefused = 0;
  }
}

function holdPending(key: string, rec: AccountRecord, source: string, now: number) {
  sweepPendingAccounts(now);
  const prev = pendingAccounts.get(key);
  if (prev && Number(rec._version ?? 0) < Number(prev.rec._version ?? 0)) return;
  const sameSource = prev?.source === source;
  if (!sameSource && (pendingPerSource.get(source) ?? 0) >= PENDING_ACCOUNTS.perSource) { pendingRefused++; return; }
  if (!prev && pendingAccounts.size >= PENDING_ACCOUNTS.max) { pendingRefused++; return; }
  dropPending(key);
  pendingAccounts.set(key, { rec, at: now, source });
  pendingPerSource.set(source, (pendingPerSource.get(source) ?? 0) + 1);
  dlog(`[Archive] holding account record user=${String(rec.username)} acct=${String(rec.pub).slice(0, 12)}… until its open is archived`);
}

/** A record for `pub` is waiting for its open here — the presence and `/resolve` backfill triggers. */
export function hasPendingAccount(network: string, pub: string, now = Date.now()): boolean {
  const p = pendingAccounts.get(`${network}:${pub}`);
  return !!p && now - p.at < PENDING_ACCOUNTS.ttlMs;
}

/** Pending records (tests, diagnostics). */
export function pendingAccountCount(): number { return pendingAccounts.size; }

/** `pub`'s attested open was just archived: its waiting record, if any, enters the directory. */
export function admitPendingAccount(network: string, pub: string, now = Date.now()) {
  const key = `${network}:${pub}`;
  const p = pendingAccounts.get(key);
  if (!p) return;
  dropPending(key);
  if (now - p.at >= PENDING_ACCOUNTS.ttlMs) return;
  if (storeRecord(key, p.rec)) dlog(`[Archive] admitted held account record acct=${pub.slice(0, 12)}… (its open arrived)`);
}

export async function loadAccounts(now = Date.now()) {
  let held = 0;
  // Devices last: their names rest on their person's.
  const rows = (await readStoredList<AccountRecord & { network: string }>(ACCOUNTS_FILE)).filter(r => r?.pub && r.network), dotted = (r: AccountRecord) => Number(String(r.username).includes('.'));
  for (const r of rows.sort((a, b) => dotted(a) - dotted(b))) {
    // The same gate as ingest: the file is this relay's own, but it was written before the gate existed and
    // after a crash may name an open that never reached the archive. Load after the engine archive (server.ts).
    if (openArchived(r.network, String(r.pub))) storeRecord(`${r.network}:${r.pub}`, r);
    else { holdPending(`${r.network}:${r.pub}`, r, 'boot', now); held++; }
  }
  console.log(`[Archive] Loaded ${accountStore.size} account record(s)${held ? ` (${held} without an archived open held as pending)` : ''}`);
}
export const saveAccounts = (): Promise<void> => saver.save();

/** Wipe the directory and what waits for it. */
export function clearAccounts(network?: string) {
  forgetNetwork(network, accountStore); saver.mark();
  for (const k of [...pendingAccounts.keys()]) if (network === undefined || ofNetwork(k, network)) dropPending(k);
  pendingRefused = 0;
}

/**
 * Archive an account record: verified, bounded, newest wins — and stored only
 * if the account's attested open is archived here (S40 (c)); otherwise held
 * pending (`source` keys its share of the pending set). True iff it was stored.
 */
export function archiveAccountRecord(
  acc: Record<string, unknown> | null | undefined, network: string, source = 'local', now = Date.now(),
): boolean {
  if (!ARCHIVE_ENABLED || !acc || typeof acc !== 'object' || !acc.pub || !acc.username) return false;
  let size: number;
  try { size = JSON.stringify(acc).length; } catch { return false; }
  if (size > MAX_ACCOUNT_RECORD_BYTES) return false;
  const payload = accountRecordPayload(acc as SignedAccountRecord);
  try {
    if (!acc._sig || !engineVerify(String(acc._sig), payload, String(acc.pub))) return false;
  } catch { return false; }
  const key = `${network}:${acc.pub}`;
  const rec = { ...acc, network };
  if (!openArchived(network, String(acc.pub))) { holdPending(key, rec, source, now); return false; }
  return storeRecord(key, rec);
}

function storeRecord(key: string, rec: AccountRecord): boolean {
  if (!mayBear(String(rec.network), String(rec.pub), String(rec.username))) return false;
  const existing = accountStore.get(key);
  // Owner-only publishing + per-publisher monotonic _version ⇒ newest wins.
  if (existing && Number(rec._version ?? 0) < Number(existing._version ?? 0)) return false;
  // Owners tell theirs again and again: what is here already is no reason to write the whole file.
  if (existing && JSON.stringify(existing) === JSON.stringify(rec)) return true;
  accountStore.set(key, rec);
  saver.mark();
  dlog(`[Archive] Stored account record user=${String(rec.username)} acct=${String(rec.pub).slice(0, 12)}…`);
  return true;
}

/**
 * G1 directory lookup (`/resolve`): the record for `pub`, or for the
 * (lowercased) `uname`, plus the query to backfill with on a miss.
 *
 * The attested registry is first-come and AUTHORITATIVE here: when it names an
 * account, never fall through to another record for the name (SCREENING.md →
 * S15 — a gossiped self-signed record for any name costs one keypair, and the
 * scan would serve it). Not attested here: answer only if exactly ONE account
 * claims the name. Two distinct claimants is a contest this relay cannot judge,
 * so it says nothing rather than whichever row it happened to load first.
 */
export function resolveAccount(
  network: string,
  pub: string | null,
  uname: string | undefined,
  store: AccountStore,
  registry: ReadonlyMap<string, UsernameClaim>,
): { record: AccountRecord | null; missQuery: string } {
  let record: AccountRecord | null = null;
  // What to backfill on a miss: a registry claim names the account, so ask for THAT pub.
  let missQuery = pub ? `pub=${encodeURIComponent(pub)}` : `username=${encodeURIComponent(uname || '')}`;
  if (pub) {
    record = store.get(`${network}:${pub}`) || null;
    if (record && takenFrom(network, pub, String(record.username).toLowerCase(), registry)) record = null;   // stored before the name was attested to another
  } else if (uname) {
    const claim = registry.get(nameKey(network, uname));
    if (claim && claim.accountId) {
      record = store.get(`${network}:${claim.accountId}`) || null;
      if (!record) missQuery = `pub=${encodeURIComponent(claim.accountId)}`;
    } else {
      const claimants = new Map<unknown, AccountRecord>();
      for (const r of store.named(network, uname)) claimants.set(r.pub, r);
      if (claimants.size === 1) record = claimants.values().next().value ?? null;
      else if (claimants.size > 1) {
        dlog(`[Archive] /resolve "${uname}": ${claimants.size} unattested claimants — refusing to pick`);
      }
    }
  }
  return { record, missQuery };
}
