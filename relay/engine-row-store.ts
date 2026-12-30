/**
 * The engine-block archive (hash → row) and the indexes its queries read
 * (block-queries.ts), so a request costs O(its answer), never O(archive).
 *
 * The indexes are maintained inside set/delete/clear: whatever adds, replaces
 * or removes a row — archiving, loading, the wipe, a test's direct set — moves
 * its index entries with it, so an entry's remover IS its row's remover
 * (CLAUDE.md → scale invariant). Each key also keeps the sequence number of its
 * first insertion: the order a scan of the Map saw, so an indexed answer lists
 * rows exactly as the scan it replaced (block-queries.test.ts keeps that scan
 * as the oracle).
 */

import { decodeBlock } from '../src/engine/core/block.js';
import type { Block } from '../src/engine/core/block.js';
import { bytesToHex } from '../src/engine/core/hash.js';
import { selectDiscoveryBlocks, discoveryRingPosition, discoveryStart } from '../src/engine/content/provider-discovery.js';
import { MAX_OFFLINE_MS } from '../src/engine/content/provider-ledger.js';
import { MAX_FUTURE_SKEW_MS } from './files.js';

export interface EngineRow {
  hash: string; accountId: string; index: number; shard: number; network: string;
  /** The block's binary encoding (block-codec.ts): what is persisted and served, never re-encoded. */
  block: Uint8Array;
  /** Denormalized from the block when archived, so the indexes file it without decoding. */
  type?: string; recipient?: string; tokenId?: string; sourceHash?: string;
}

/** The keys filed under one index id (`${network}\0${accountId | recipient | tokenId}`). */
interface Bucket { readonly id: string; readonly keys: Set<string> }
interface AccountBucket extends Bucket {
  head: number;
  /** Rows at index 0: the archive admits one only through the open rule (engine-blocks.ts → admissibleOpen). */
  opens: number;
  /** index → its rows, first archived first: more than one is a fork. */
  at: Map<number, string[]>;
}

/**
 * Where one key is filed — recorded when filed, so removal never re-derives it
 * from a (mutable) row; buckets by reference, so a row costs no id strings.
 */
interface Filing {
  seq: number;
  account?: AccountBucket;
  inbound?: Bucket;
  claim?: Bucket;
  mint?: Bucket;
  revoke?: Bucket;
  provider?: { network: string; account: string };
}

const at = (network: string, id: string) => `${network}\u0000${id}`;
const isStr = (v: unknown): v is string => typeof v === 'string';
/**
 * A chain position the indexes can compare. Filing must be total: a throw
 * between `fileIn` and recording the filing leaves an entry nothing removes.
 */
const isIndex = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function fileIn<B extends Bucket>(index: Map<string, B>, id: string, key: string, make: (id: string) => B): B {
  let bucket = index.get(id);
  if (!bucket) index.set(id, bucket = make(id));
  bucket.keys.add(key);
  return bucket;
}
function unfileFrom(index: Map<string, Bucket>, bucket: Bucket, key: string) {
  bucket.keys.delete(key);
  if (bucket.keys.size === 0) index.delete(bucket.id);
}
const newBucket = (id: string): Bucket => ({ id, keys: new Set() });

// ── Provider discovery ──────────────────────────────────────────────────────

/** `timestamp` is the block's as a total sort key (timestampKey), never the raw JSON. */
interface StorageRow { key: string; seq: number; register: boolean; index: number; timestamp: number; usable: boolean }

interface ProviderState {
  account: string;
  /** Its place on the discovery ring (T4) — a function of the account alone, so fixed. */
  ring: string;
  rows: Map<string, StorageRow>;
  /** Newest register / deregister by chain index, first-archived on a tie (selectDiscoveryBlocks' fold). */
  reg?: StorageRow; dereg?: StorageRow;
  /** seq of the account's first register / deregister: its place in the fold's maps. */
  firstReg?: number; firstDereg?: number;
  /** `listed`: registered, usable and present — on the ring a page is cut from. */
  placed: 'listed' | 'departed' | null;
}

/**
 * Is this account present enough to be offered for discovery (relay/presence.ts
 * → isListedForDiscovery). The store asks when it places a provider and is told
 * (`relistProvider`) when the answer changes. The store adds its own condition:
 * the account's open is archived here, so every listed provider is an attested
 * human — a register and a beacon each cost only a keypair.
 */
export type DiscoveryListed = (network: string, account: string) => boolean;

/**
 * A signed block's timestamp is whatever JSON its signer chose. Its key is
 * ToNumber — what the scan's `now - ts` applied — with NaN as +Infinity, which
 * the cutoff always serves, as the scan did; a value ToNumber throws on (the
 * scan failed the whole request) is keyed the same. Left NaN, the order was not
 * total and a few junk departures hid honest ones from select's binary search.
 * A NaN register ranks first, as any huge numeric timestamp already could.
 */
function timestampKey(ts: unknown): number {
  let t: number;
  try { t = Number(ts); } catch { return Infinity; }
  return Number.isNaN(t) ? Infinity : t;
}

const gone = (st: ProviderState) => !!st.dereg && (!st.reg || st.dereg.index > st.reg.index);
/** Not subtraction: Infinity − Infinity is NaN. */
const cmp = (x: number, y: number) => (x < y ? -1 : x > y ? 1 : 0);
const cmpStr = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
const rankOrder = (a: ProviderState, b: ProviderState) =>
  cmpStr(a.ring, b.ring) || (a.firstReg! - b.firstReg!);
const departOrder = (a: ProviderState, b: ProviderState) =>
  cmp(a.dereg!.timestamp, b.dereg!.timestamp) || (a.firstDereg! - b.firstDereg!);

/** First position in sorted `arr` at which `before` turns false. */
function partitionPoint<T>(arr: readonly T[], before: (x: T) => boolean): number {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(arr[mid])) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * One network's provider-discovery state, kept in the shape selectDiscoveryBlocks
 * answers from: LISTED registrations — usable and present — in ring order (T4),
 * and departures sorted by time so the recent ones (the tombstones it serves)
 * are a binary search away. A registration whose provider has gone quiet stays
 * filed with its row (the archive keeps the block) but off the ring, so a page
 * is never spent on it and a request never walks past it.
 */
class ProviderIndex {
  constructor(private readonly ringKey: string, private readonly listed: (account: string) => boolean) {}
  readonly #accounts = new Map<string, ProviderState>();
  readonly #listed: ProviderState[] = [];
  readonly #departed: ProviderState[] = [];

  get size() { return this.#accounts.size; }
  /** Providers on the ring a page is cut from. */
  get listedCount() { return this.#listed.length; }

  /** `newest`: no row of this account was archived after it, so it folds in O(1). */
  add(account: string, row: StorageRow, newest: boolean) {
    let st = this.#accounts.get(account);
    if (!st) this.#accounts.set(account, st = { account, ring: discoveryRingPosition(account, this.ringKey), rows: new Map(), placed: null });
    this.#unplace(st);
    st.rows.set(row.key, row);
    if (newest) this.#fold(st, row); else this.#refold(st);
    this.#place(st);
  }

  remove(account: string, key: string) {
    const st = this.#accounts.get(account);
    if (!st || !st.rows.has(key)) return;
    this.#unplace(st);
    st.rows.delete(key);
    if (st.rows.size === 0) { this.#accounts.delete(account); return; }
    this.#refold(st);
    this.#place(st);
  }

  /** Its presence changed: on or off the ring. */
  relist(account: string) {
    const st = this.#accounts.get(account);
    if (!st) return;
    this.#unplace(st);
    this.#place(st);
  }

  /**
   * selectDiscoveryBlocks' answer, as keys: `limit` registrations from where
   * the asker's `salt` starts on the ring, then the recent departures — at most
   * `limit` of them, the newest, none dated past `now` + MAX_FUTURE_SKEW_MS. A
   * deregister needs no register and its signer picks its time: unbounded
   * either way, fresh keys with junk or far-future times were served forever,
   * every one verified by every client on every poll.
   */
  select(limit: number, now: number, salt: string): string[] {
    const n = Math.max(0, Math.floor(limit));
    const ring = this.#listed;
    const start = discoveryStart(salt);
    let first = partitionPoint(ring, st => st.ring < start);
    if (first >= ring.length) first = 0;
    const out: string[] = [];
    for (let k = 0; k < Math.min(n, ring.length); k++) out.push(ring[(first + k) % ring.length]!.reg!.key);
    // The scan's own test, so the served set is its own, boundary included;
    // it is monotone in the key, which is all the search needs.
    const stale = (st: ProviderState) => now - st.dereg!.timestamp > 2 * MAX_OFFLINE_MS;
    const lo = partitionPoint(this.#departed, stale);
    const hi = partitionPoint(this.#departed, st => st.dereg!.timestamp <= now + MAX_FUTURE_SKEW_MS);
    const recent = this.#departed.slice(Math.max(lo, hi - n), hi);
    recent.sort((a, b) => a.firstDereg! - b.firstDereg!);
    for (const st of recent) out.push(st.dereg!.key);
    return out;
  }

  #fold(st: ProviderState, row: StorageRow) {
    if (row.register) {
      if (st.firstReg === undefined) st.firstReg = row.seq;
      if (!st.reg || row.index > st.reg.index) st.reg = row;
    } else {
      if (st.firstDereg === undefined) st.firstDereg = row.seq;
      if (!st.dereg || row.index > st.dereg.index) st.dereg = row;
    }
  }

  #refold(st: ProviderState) {
    st.reg = st.dereg = st.firstReg = st.firstDereg = undefined;
    for (const row of [...st.rows.values()].sort((a, b) => a.seq - b.seq)) this.#fold(st, row);
  }

  #place(st: ProviderState) {
    const into = gone(st) ? this.#departed : st.reg?.usable && this.listed(st.account) ? this.#listed : null;
    st.placed = into === this.#departed ? 'departed' : into ? 'listed' : null;
    if (!into) return;
    const order = into === this.#listed ? rankOrder : departOrder;
    into.splice(partitionPoint(into, x => order(x, st) < 0), 0, st);
  }

  /** Call BEFORE changing st's fields: the binary search runs on the order it was placed by. */
  #unplace(st: ProviderState) {
    if (!st.placed) return;
    const from = st.placed === 'listed' ? this.#listed : this.#departed;
    const order = st.placed === 'listed' ? rankOrder : departOrder;
    let i = partitionPoint(from, x => order(x, st) < 0);
    // Unreachable while the order is total (timestampKey); a miss must still
    // never leave a stale entry behind.
    if (from[i] !== st) i = from.indexOf(st);
    if (i >= 0) from.splice(i, 1);
    st.placed = null;
  }
}

/** The fields discovery folds, from the block itself (what the scan decoded per request). */
function storageRow(key: string, seq: number, row: EngineRow): { account: string; row: StorageRow } | null {
  let b: Block;
  try { b = decodeBlock(row.block); } catch { return null; }
  if (b.type !== 'storage-register' && b.type !== 'storage-deregister') return null;
  // The fold compares indexes: one no number can be made of would throw mid-filing.
  if (!isIndex(b.index) || typeof b.accountId !== 'string') return null;
  const register = b.type === 'storage-register';
  let usable = false;
  // selectDiscoveryBlocks' own capacity rule, asked of this one block.
  try { usable = register && selectDiscoveryBlocks([b], 1, 0).length === 1; } catch { /* unusable */ }
  return {
    account: b.accountId,
    row: { key, seq, register, index: b.index, timestamp: timestampKey(b.timestamp), usable },
  };
}

// ── The store ───────────────────────────────────────────────────────────────

/**
 * Do not construct with entries: Map's constructor would call `set` before
 * the index fields exist.
 */
export class EngineRowStore extends Map<string, EngineRow> {
  /**
   * The discovery ring's secret (T4): fresh per process, so no registrant can
   * grind its key onto one arc of this archive's ring. The index is rebuilt at
   * load, so a restart re-keys it.
   */
  readonly discoveryRingKey: string;
  readonly #filed = new Map<string, Filing>();
  #nextSeq = 0;
  /** `${network}\0${accountId}` → its keys, and the highest index among them. */
  readonly #accounts = new Map<string, AccountBucket>();
  /** `${network}\0${recipient}` → keys of the send / nft-send rows addressed to it. */
  readonly #inbound = new Map<string, Bucket>();
  /** `${network}\0${sourceHash}` → keys of the (nft-)receive rows naming that send (the referee's claim check). */
  readonly #claims = new Map<string, Bucket>();
  /** `${network}\0${tokenId}` → keys of its nft-mint rows. */
  readonly #mints = new Map<string, Bucket>();
  /** `${network}\0${sub}` → keys of the sub-revoke rows naming that sub, by whoever signed them. */
  readonly #revokes = new Map<string, Bucket>();
  readonly #providers = new Map<string, ProviderIndex>();
  readonly #listed: DiscoveryListed;

  /** `listed`: who discovery may offer (relay/presence.ts); required, so no store lists the silent by default. */
  constructor(listed: DiscoveryListed, ringKey?: string) {
    super();
    this.#listed = listed;
    this.discoveryRingKey = ringKey ?? bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  }

  /**
   * Filed under its network and hash: only a genesis names its network, so anybody can post a stranger's later block
   * on the other network's topic, and one file for both would then refuse the real one (S87).
   */
  put(row: EngineRow): this { return this.set(`${row.network}:${row.hash}`, row); }
  byHash(network: string, hash: string): EngineRow | undefined { return super.get(`${network}:${hash}`); }

  override set(key: string, row: EngineRow): this {
    const prior = this.#filed.get(key);
    if (prior) this.#unfile(key, prior);
    super.set(key, row);
    this.#file(key, row, prior?.seq);
    return this;
  }

  override delete(key: string): boolean {
    const filing = this.#filed.get(key);
    if (filing) this.#unfile(key, filing);
    return super.delete(key);
  }

  override clear(): void {
    super.clear();
    this.#filed.clear(); this.#accounts.clear(); this.#inbound.clear(); this.#claims.clear(); this.#mints.clear(); this.#revokes.clear();
    this.#providers.clear();
  }

  /** Entries held across every index — zero whenever the store is empty (the remover test). */
  get indexEntries(): number {
    let n = this.#filed.size + this.#accounts.size + this.#inbound.size + this.#claims.size + this.#mints.size + this.#revokes.size;
    for (const b of this.#accounts.values()) n += b.at.size;
    for (const p of this.#providers.values()) n += p.size;
    return n;
  }

  // ── Queries ───────────────────────────────────────────────────────────────

  /** `accountId`'s rows in `network` in chain order; siblings at one index (a fork) in archive order. */
  chain(network: string, accountId: string): EngineRow[] {
    const bucket = this.#accounts.get(at(network, accountId));
    if (!bucket) return [];
    return [...bucket.keys]
      .map(k => ({ row: super.get(k)!, seq: this.#filed.get(k)!.seq }))
      .sort((a, b) => (a.row.index - b.row.index) || (a.seq - b.seq))
      .map(x => x.row);
  }

  /** The highest index held for `accountId` in `network`, or −1. */
  head(network: string, accountId: string): number {
    return this.#accounts.get(at(network, accountId))?.head ?? -1;
  }

  /** The last index before the first one missing in `accountId`'s chain, or −1. Asked by every device each minute: no walk unless there is a gap. */
  whole(network: string, accountId: string): number {
    const bucket = this.#accounts.get(at(network, accountId));
    if (!bucket) return -1;
    if (bucket.at.size === bucket.head + 1) return bucket.head;
    let i = 0;
    while (bucket.at.has(i)) i++;
    return i - 1;
  }

  /** The rows archived at `index` of `accountId` in `network`, first archived first; more than one is a double-spend. */
  atIndex(network: string, accountId: string, index: number): EngineRow[] {
    return (this.#accounts.get(at(network, accountId))?.at.get(index) ?? []).map(k => super.get(k)!);
  }

  /** The send / nft-send rows addressed to `recipient` in `network`, in archive order. */
  inbound(network: string, recipient: string): EngineRow[] {
    return this.#inArchiveOrder(this.#inbound.get(at(network, recipient))?.keys);
  }

  /** Is a `receive` or `nft-receive` row naming `sendHash` archived on `accountId`'s chain in `network`? O(rows naming it). */
  claimedBy(network: string, sendHash: string, accountId: string): boolean {
    for (const k of this.#claims.get(at(network, sendHash))?.keys ?? []) if (super.get(k)!.accountId === accountId) return true;
    return false;
  }

  /** The first-archived nft-mint row for `tokenId` in `network`, or null. */
  mint(network: string, tokenId: string): EngineRow | null {
    return this.#inArchiveOrder(this.#mints.get(at(network, tokenId))?.keys)[0] ?? null;
  }

  /** The rows provider discovery serves (provider-discovery.ts → selectDiscoveryBlocks), in its order. */
  providerRows(network: string, limit: number, now: number, salt = ''): EngineRow[] {
    return (this.#providers.get(network)?.select(limit, now, salt) ?? []).map(k => super.get(k)!);
  }

  /**
   * The sub-revoke rows of `sub` signed by its own main (the parent its first
   * archived genesis names), in archive order; a stranger's revoke cuts nothing. O(rows naming it).
   */
  revokesOf(network: string, sub: string): EngineRow[] {
    const rows = this.#inArchiveOrder(this.#revokes.get(at(network, sub))?.keys);
    const genesis = rows.length ? this.atIndex(network, sub, 0)[0] : undefined;
    if (genesis?.type !== 'sub-open') return [];
    let parent: string | undefined;
    try { parent = decodeBlock(genesis.block).parent; } catch { return []; }
    return rows.filter(r => r.accountId === parent);
  }

  /** Registered providers currently listed for discovery in `network` (diagnostics, tests). */
  listedProviders(network: string): number {
    return this.#providers.get(network)?.listedCount ?? 0;
  }

  /** Is `account`'s attested open archived here — the presence gate (relay/presence.ts, S40) and the listing's. O(1). */
  hasOpen(network: string, account: string): boolean {
    return this.#opened(network, account);
  }

  /** `account`'s presence listing changed (relay/presence.ts): move it on or off the ring. O(log n + ring splice). */
  relistProvider(network: string, account: string) {
    this.#providers.get(network)?.relist(account);
  }

  // ── Filing ────────────────────────────────────────────────────────────────

  #opened(network: string, account: string): boolean {
    return (this.#accounts.get(at(network, account))?.opens ?? 0) > 0;
  }

  #inArchiveOrder(keys: Set<string> | undefined): EngineRow[] {
    if (!keys) return [];
    return [...keys]
      .sort((a, b) => this.#filed.get(a)!.seq - this.#filed.get(b)!.seq)
      .map(k => super.get(k)!);
  }

  #file(key: string, row: EngineRow, seq?: number) {
    const filing: Filing = { seq: seq ?? this.#nextSeq++ };
    this.#filed.set(key, filing);
    const network = row.network;
    if (!isStr(network)) return;

    if (isStr(row.accountId) && isIndex(row.index)) {
      const bucket = fileIn(this.#accounts, at(network, row.accountId), key, id => ({ id, keys: new Set(), head: -1, opens: 0, at: new Map() }));
      const same = bucket.at.get(row.index);
      if (same) same.push(key); else bucket.at.set(row.index, [key]);
      if (row.index > bucket.head) bucket.head = row.index;
      filing.account = bucket;
      if (row.index === 0 && ++bucket.opens === 1) this.#providers.get(network)?.relist(row.accountId);
    }
    if ((row.type === 'send' || row.type === 'nft-send') && isStr(row.recipient)) {
      filing.inbound = fileIn(this.#inbound, at(network, row.recipient), key, newBucket);
    }
    if ((row.type === 'receive' || row.type === 'nft-receive') && isStr(row.sourceHash)) {
      filing.claim = fileIn(this.#claims, at(network, row.sourceHash), key, newBucket);
    }
    if (row.type === 'nft-mint' && isStr(row.tokenId)) {
      filing.mint = fileIn(this.#mints, at(network, row.tokenId), key, newBucket);
    }
    if (row.type === 'sub-revoke' && isStr(row.recipient)) {
      filing.revoke = fileIn(this.#revokes, at(network, row.recipient), key, newBucket);
      this.#providers.get(network)?.relist(row.recipient);
    }
    if (row.type === 'storage-register' || row.type === 'storage-deregister') {
      const s = storageRow(key, filing.seq, row);
      if (s) {
        filing.provider = { network, account: s.account };
        let providers = this.#providers.get(network);
        if (!providers) {
          this.#providers.set(network, providers = new ProviderIndex(
            // A device its main revoked earns nothing new, so it is offered to nobody (storage-node.md §3).
            this.discoveryRingKey, a => this.#opened(network, a) && this.#listed(network, a) && this.revokesOf(network, a).length === 0));
        }
        providers.add(s.account, s.row, seq === undefined);
      }
    }
  }

  /** Before super.set/super.delete: the row being unfiled is still readable. */
  #unfile(key: string, filing: Filing) {
    this.#filed.delete(key);
    const bucket = filing.account;
    if (bucket) {
      const { index, network, accountId } = super.get(key)!;
      unfileFrom(this.#accounts, bucket, key);
      const rest = bucket.at.get(index)?.filter(k => k !== key) ?? [];
      if (rest.length) bucket.at.set(index, rest); else bucket.at.delete(index);
      if (bucket.keys.size > 0 && !(index < bucket.head)) {
        bucket.head = -1;
        for (const k of bucket.keys) { const i = super.get(k)!.index; if (i > bucket.head) bucket.head = i; }
      }
      if (index === 0 && --bucket.opens === 0) this.#providers.get(network)?.relist(accountId);
    }
    if (filing.inbound) unfileFrom(this.#inbound, filing.inbound, key);
    if (filing.claim) unfileFrom(this.#claims, filing.claim, key);
    if (filing.mint) unfileFrom(this.#mints, filing.mint, key);
    if (filing.revoke) {
      unfileFrom(this.#revokes, filing.revoke, key);
      const { network, recipient } = super.get(key)!;
      this.#providers.get(network)?.relist(recipient!);
    }
    if (filing.provider) {
      const providers = this.#providers.get(filing.provider.network)!;
      providers.remove(filing.provider.account, key);
      if (providers.size === 0) this.#providers.delete(filing.provider.network);
    }
  }
}
