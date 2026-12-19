/**
 * Account-record archive (G1 directory tier, `/resolve`).
 * `${network}:${pub}` → record. Only ENGINE-VERIFIED records (self-signed
 * `account:{pub}:{username}:{createdAt}:{faceMapHash}`), so a forgery cannot
 * evict a real one. Owns the store and its dirty bit.
 */

import { promises as fs } from 'fs';
import { verify as engineVerify } from '../src/engine/core/keys.js';
// One builder for signer and verifier (SCREENING.md §3).
import { accountRecordPayload, type AccountRecord as SignedAccountRecord } from '../src/network/account-resolver.js';
import { ACCOUNTS_FILE, ARCHIVE_ENABLED, dlog } from './config.js';
import { atomicWrite } from './persist.js';
import type { UsernameClaim } from './usernames.js';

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
let accountsDirty = false;

export async function loadAccounts() {
  try {
    for (const r of JSON.parse(await fs.readFile(ACCOUNTS_FILE, 'utf8'))) {
      if (r && r.pub && r.network) accountStore.set(`${r.network}:${r.pub}`, r);
    }
    console.log(`[Archive] Loaded ${accountStore.size} account record(s)`);
  } catch { /* none yet */ }
}
export async function saveAccounts() {
  if (!accountsDirty) return;
  accountsDirty = false;
  await atomicWrite(ACCOUNTS_FILE, JSON.stringify([...accountStore.values()]));
}

/** Wipe the directory. */
export function clearAccounts() { accountStore.clear(); accountsDirty = true; }

/** Archive an account record (verified, newest wins); true iff it was stored. */
export function archiveAccountRecord(acc: Record<string, unknown> | null | undefined, network: string): boolean {
  if (!ARCHIVE_ENABLED || !acc || !acc.pub || !acc.username) return false;
  const payload = accountRecordPayload(acc as SignedAccountRecord);
  try {
    if (!acc._sig || !engineVerify(String(acc._sig), payload, String(acc.pub))) return false;
  } catch { return false; }
  const key = `${network}:${acc.pub}`;
  const existing = accountStore.get(key);
  // Owner-only publishing + per-publisher monotonic _version ⇒ newest wins.
  if (existing && Number(acc._version ?? 0) < Number(existing._version ?? 0)) return false;
  accountStore.set(key, { ...acc, network });
  accountsDirty = true;
  dlog(`[Archive] Stored account record user=${acc.username} acct=${String(acc.pub).slice(0, 12)}…`);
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
  } else if (uname) {
    const claim = registry.get(uname);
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
