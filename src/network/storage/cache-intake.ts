/**
 * The provider side of custody: taking content in, by pull (a cache request)
 * or by push (the uploader POSTs small blocks), and publishing the
 * self-receipt that confirms it. Owns the in-flight dedup set and the claims
 * awaiting pushed bytes. Who content is held for comes only from the owner's
 * signed request — a push proves only that its sender has the bytes — and is
 * a capped set of claimants per CID (claims.ts, DECISIONS.md D18).
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Libp2pNetwork } from '../libp2p-network';
import type { CachedOwner, SmokeStore } from '../smoke-store';
import { signStorageMsg, verifyStorageMsg } from '../storage-signing';
import { STREAM_CHUNK_SIZE } from '../smoke/manifest';
import { comingPayload, type ComingWord } from './coming';
import { askedRedundancyTarget, signReceipt } from './receipts';
import { cachePayload, cacheRequestExpired, requestCids, sliceRefs } from './payloads';
import { sliceLength } from '../../engine/content/slices';
import { BUSY_TRIES, type SliceRef, type TakenSlice } from '../smoke/slice-source';
import { staleCacheRequest, type WithdrawalClock } from './withdrawal-clock';
import { attestedClaimant, claimOf, heldForSomeone, MAX_CLAIMANTS_PER_CID } from './claims';
import type { CacheRequest, StorageReceipt } from './types';

/**
 * Hand a signed custody receipt to the owner, point to point at `to` — the
 * request's reply address (DECISIONS.md D8). No address: no receipt, and the
 * owner's next request asks again.
 */
export type SendReceipt = (to: string | undefined, receipt: StorageReceipt) => void;

export interface IntakeDeps {
  ledger: Pick<EngineLedger, 'storageProviders' | 'identityPolicy' | 'network'>;
  net: Pick<Libp2pNetwork, 'running'>;
  sendReceipt: SendReceipt;
  /** Tell the owner that its file is still coming (coming.ts). */
  tell?: (to: string, word: ComingWord) => void;
  /** Tests only. */
  tellEveryMs?: number;
  store: SmokeStore;
  localKeys: Map<string, KeyPair>;
  servesFromThisDevice: (pub: string) => boolean;
  /** This node is going for good: it takes in nothing. */
  leaving?: () => boolean;
  localDeviceId: () => string;
  /**
   * Is this CID part of a file this node uploaded and tracks (primary or inner)?
   * Such a CID is never taken in for another key: claimed, that key's delete or
   * tombstone could destroy the uploader's own — possibly only — copy.
   */
  isOwnUpload: (cid: string) => boolean;
  /** Files this device's owner does not want here (refused.ts). Unset: none. */
  refuses?: (cid: string) => boolean;
  /** Is there room for a file that is not here yet (room.ts)? Unset: always. */
  hasRoom?: (bytes?: number) => Promise<boolean>;
  /** What is held that counts (room.ts); unset: all of it. */
  usedBytes?: () => Promise<number>;
  /**
   * A verified cache request is the uploader's signed publish time for its
   * CIDs; one signed at or before that uploader's withdrawal of any of them is
   * a replay (withdrawal-clock.ts).
   */
  clock: Pick<WithdrawalClock, 'note' | 'newestWithdrawal'>;
  emit: (event: string, ...args: unknown[]) => void;
}

const errStr = (err: unknown): string => {
  if (err instanceof AggregateError) return '[' + (err.errors as unknown[]).map(e => e instanceof Error ? e.message : String(e)).join('; ') + ']';
  return err instanceof Error ? err.message : (typeof err === 'string' ? err : JSON.stringify(err));
};

/**
 * Claims held at once for CIDs asked of this node and not yet here. ASSUMED,
 * not measured: ample for the requests in flight on one device (a 1 GB file is
 * ~130 CIDs). Past it the oldest claim goes, and bytes pushed for it later are
 * held for no one — the fail-closed side: no one can delete them.
 */
export const MAX_AWAITED_CLAIMS = 1_000;

/**
 * Longest request a claim remembers whole, so the push that completes it can
 * confirm custody. DERIVED: only blocks ≤ 1 MB are pushed (handoff.ts) and a
 * file past one 8 MB chunk always has a chunk that is pulled, so an honest
 * request completes by push only as a small file — [meta, content]. ASSUMED:
 * 16 leaves room for API callers bundling a few small blocks. A longer request
 * is confirmed by its pull, or by the owner's re-sent request. Bounds a
 * claim's memory: ≤ MAX_AWAITED_CLAIMS × 16 CIDs.
 */
export const MAX_PUSH_CONFIRMED_CIDS = 16;

/**
 * Bytes pushed with no verified request awaiting them, held at once. ASSUMED,
 * not measured: 64 × the 1 MB push cap — room for the small files of several
 * uploads whose request was lost. Past it the oldest unclaimed push goes.
 */
export const MAX_UNCLAIMED_BYTES = 64 * 1_048_576;

/**
 * How long a push nobody's request claimed is kept before it is deleted.
 * DERIVED: past the repair loop's 5-minute backoff cap (storage-manager.ts →
 * retryUnconfirmedDistributions), so the owner's re-sent request lands first.
 */
export const UNCLAIMED_TTL_MS = 10 * 60_000;

/** When the owner is told how much has come: first before its repair loop would ask others (25 s), then at every fourth of these if more has. */
const TELL_EVERY_MS = 15_000;

/** Who a verified request asked us to hold a CID for, and — when short — the whole request. */
interface Claim {
  owner: CachedOwner;
  /** The request's primary CID — a withdrawal of it withdraws the request. */
  primary: string;
  /** The request's [primary, ...additional], if ≤ MAX_PUSH_CONFIRMED_CIDS. */
  cids?: readonly string[];
  /** Where the receipt goes once the bytes are all here (CacheRequest.replyAddr). */
  replyAddr?: string;
}

export interface CustodyDeps {
  ledger: Pick<EngineLedger, 'storageProviders'>;
  net: Pick<Libp2pNetwork, 'running'>;
  sendReceipt: SendReceipt;
  store: Pick<SmokeStore, 'getClaims' | 'saveCacheGroup' | 'storageUsedBytes' | 'getSmokeHostname'> & Partial<Pick<SmokeStore, 'noteLease'>>;
  usedBytes?: () => Promise<number>;
}

/**
 * Confirm custody of `cids` = [primary, ...additional] for `ownerPub`: a
 * self-receipt for the primary, sent to the owner at `replyTo` only when EVERY
 * CID is held here for that owner. Custody is all-or-nothing — a receipt for part of a file lets
 * the publisher release chunks no holder has (it proves custody by the root
 * alone), and one for a copy not held for that owner makes it count a copy
 * whose claimants can delete it. Also files the rest as that owner's parts of
 * the primary; every one is gated again on delete.
 * Returns why no receipt went out, or undefined when one did — or, for a
 * `spare` (stand-in.ts), when all is held: that is told to nobody and leased to nobody.
 */
export async function confirmCustody(
  deps: CustodyDeps,
  cids: readonly string[],
  ownerPub: string,
  provider: { pub: string; keys: KeyPair | undefined },
  latencyMs: number,
  replyTo: string | undefined,
  spare = false,
): Promise<string | undefined> {
  const { store, net, ledger } = deps;
  // 'mine' | 'none' (not here, or held for no one yet) | 'full' (held for others, no room for this owner)
  const states: Array<'mine' | 'none' | 'full'> = [];
  for (const c of cids) {
    const set = await store.getClaims(c).catch(() => null);
    states.push(claimOf(set, ownerPub) ? 'mine' : heldForSomeone(set) ? 'full' : 'none');
  }
  const [primary, ...rest] = cids;
  const missing = states.filter(o => o === 'none').length;
  const full = states.filter(o => o === 'full').length;
  if (missing + full > 0) {
    return `${cids.length - missing - full}/${cids.length} CID(s) held here for ${ownerPub.slice(0, 12)}…`
      + (missing ? `, ${missing} not here or held for no one yet` : '')
      + (full ? `, ${full} held for ${MAX_CLAIMANTS_PER_CID} other claimants already, none displaceable (DECISIONS.md D18)` : '');
  }
  // Instead of what was filed: a part that stays here for another file is not this one's any more. A stand-in was not asked by the owner.
  await store.saveCacheGroup(primary, rest, ownerPub, !spare);
  if (spare) return undefined;
  // A server's space keeper must count the file as leased before a receipt claims it: else it is evictable.
  const notHeld = await store.noteLease?.(primary, cids) ?? [];
  if (notHeld.length > 0) return `${notHeld.length}/${cids.length} CID(s) claimed but not on this node's disk`;
  if (!net.running || !provider.keys) return 'the network is not running, or there is no key to sign with';
  const actualStoredBytes = await (deps.usedBytes?.() ?? store.storageUsedBytes());
  const p = ledger.storageProviders.get(provider.pub);
  if (p) p.lastActualStoredBytes = actualStoredBytes;
  const providerSmokeAddr = await store.getSmokeHostname();
  if (!replyTo) return 'the request named no address to send the receipt to';
  deps.sendReceipt(replyTo, signReceipt({
    providerPub: provider.pub, requesterPub: provider.pub, cid: primary, latencyMs, success: true,
    timestamp: Date.now(),   // once: the signed payload and the field must agree
    providerSmokeAddr,
    ownerPub,                // whom it is held for: the owner admits only a copy held for itself
  }, provider.keys, { actualStoredBytes }));
  return undefined;
}

export class CacheIntake {
  /**
   * Verified requests being taken in: uploader → primary CID → the request's
   * CIDs and publish time. Dedups concurrent downloads per uploader (another
   * key's request stuck on a dead address must not drop the owner's own), and
   * lets a withdrawal landing mid-intake be remembered for CIDs not recorded
   * yet (`takingInFor`). Removed when each request finishes.
   */
  private readonly takingIn = new Map<string, Map<string, { cids: ReadonlySet<string>; publishedAt: number; replyAddr?: string; told: string }>>();

  /**
   * CID → the claim a verified request made on it, until its bytes arrive — so
   * a block PUSHED after the pull gave up (strict NAT, the reason pushes exist)
   * still gets its owner. Removed when the bytes arrive by either path; capped.
   */
  private readonly awaitingBytes = new Map<string, Claim>();

  /**
   * Pushed CIDs no verified request has claimed: CID → when, and its size.
   * Removed when a request claims it, or — with its bytes — once past
   * UNCLAIMED_TTL_MS or evicted for the MAX_UNCLAIMED_BYTES budget.
   */
  private readonly unclaimed = new Map<string, { at: number; bytes: number }>();
  private unclaimedBytes = 0;

  constructor(private readonly deps: IntakeDeps) {}

  /** The local provider registered on THIS device, if any — fails closed. */
  private servingPub(): string | undefined {
    return Array.from(this.deps.localKeys.keys()).find(pub => this.deps.servesFromThisDevice(pub));
  }

  /**
   * May a push be stored (block-server.ts asks before writing)? Only on the
   * registered provider device; only if a request awaits it, it is held
   * already, or it is not here at all and fits the unclaimed budget — the oldest unclaimed push makes
   * room. A non-provider has no use for pushed bytes and refuses them.
   */
  async admitPush(cid: string, bytes: number): Promise<boolean> {
    if (!this.servingPub() || !this.deps.net.running) return false;
    if (this.deps.isOwnUpload(cid)) return false;          // here already, as our own
    if (this.deps.refuses?.(cid)) return false;
    if (this.awaitingBytes.has(cid) || this.unclaimed.has(cid)) return true;
    if (await this.deps.store.isCached(cid).catch(() => false)) return true;
    // Here but not a held copy (a read cache, an API write): marked cached as an
    // unclaimed push, it would be deleted once UNCLAIMED_TTL_MS passed.
    if (await this.deps.store.hasLocalBlock(cid).catch(() => true)) return false;
    if (!(bytes >= 0) || bytes > MAX_UNCLAIMED_BYTES) return false;
    await this.sweepUnclaimed(Date.now());
    for (const old of [...this.unclaimed.keys()]) {
      if (this.unclaimedBytes + bytes <= MAX_UNCLAIMED_BYTES) break;
      await this.evictUnclaimed(old);
    }
    return true;
  }

  private refusesAny(cids: readonly string[]): boolean { return cids.some(c => this.deps.refuses?.(c)); }

  /** Delete every unclaimed push older than UNCLAIMED_TTL_MS. */
  async sweepUnclaimed(now: number): Promise<void> {
    for (const [cid, e] of [...this.unclaimed]) {
      if (now - e.at >= UNCLAIMED_TTL_MS) await this.evictUnclaimed(cid);
    }
  }

  /**
   * After a restart: held CIDs that no request ever claimed (no owner recorded)
   * rejoin the unclaimed set, so they expire too. Size unknown: TTL only.
   */
  async adoptUnclaimed(now = Date.now()): Promise<void> {
    const { store } = this.deps;
    // What was being taken in when the last visit ended.
    for (const t of await store.takings()) {
      if (this.takingIn.get(t.owner)?.has(t.root)) continue;
      await store.tookIn(t.root, t.owner, t.cids, false, this.deps.isOwnUpload).catch(err => console.warn(`[StorageManager] ${t.root.slice(0, 16)}…: what had come of it is not filed: ${errStr(err)}`));
    }
    for (const cid of await store.listCached()) {
      if (this.deps.isOwnUpload(cid) || this.unclaimed.has(cid)) continue;
      if (heldForSomeone(await store.getClaims(cid).catch(() => null))) continue;
      this.unclaimed.set(cid, { at: now, bytes: 0 });
    }
  }

  get unclaimedCount(): number { return this.unclaimed.size; }

  /** The newest publish time of `owner`'s requests still taking `cid` in, if any. */
  takingInFor(cid: string, owner: string): number | undefined {
    let newest: number | undefined;
    for (const r of this.takingIn.get(owner)?.values() ?? []) {
      if (r.cids.has(cid) && (newest === undefined || r.publishedAt > newest)) newest = r.publishedAt;
    }
    return newest;
  }

  /**
   * Note `owner`'s publish of `cid` once it is held for that owner — never
   * before: noted unproven, requests naming CIDs they never deliver would push
   * real records out of the clock (MAX_WITHDRAWAL_RECORDS).
   */
  private async notePublished(cid: string, owner: CachedOwner): Promise<void> {
    if (!claimOf(await this.deps.store.getClaims(cid).catch(() => null), owner.uploaderPub)) return;
    this.deps.clock.note([cid], owner.uploaderPub, owner.publishedAt, 'publish');
  }

  private holdUnclaimed(cid: string, bytes: number): void {
    if (this.unclaimed.has(cid)) return;          // never refreshed: a re-push cannot keep it forever
    this.unclaimed.set(cid, { at: Date.now(), bytes });
    this.unclaimedBytes += bytes;
  }

  /** A request claimed it (or it is going): it is no longer the unclaimed area's. */
  private releaseUnclaimed(cid: string): void {
    const e = this.unclaimed.get(cid);
    if (!e) return;
    this.unclaimed.delete(cid);
    this.unclaimedBytes -= e.bytes;
  }

  private async evictUnclaimed(cid: string): Promise<void> {
    this.releaseUnclaimed(cid);
    const { store } = this.deps;
    // Claimed meanwhile, or ours: not the unclaimed area's to delete.
    if (this.deps.isOwnUpload(cid) || this.awaitingBytes.has(cid)) return;
    if (heldForSomeone(await store.getClaims(cid).catch(() => null))) return;
    console.log(`[StorageManager] Unclaimed push ${cid.slice(0, 16)}… — no request claimed it; deleted`);
    await store.deleteHeld(cid).catch(() => {});
  }

  /**
   * The owner withdrew (part of) a request while it was being taken in. The
   * withdrawal reached only what was held when it arrived, and nothing else
   * names what this request recorded since — so undo it: this owner's claim
   * on every CID it holds at no newer publish, unless another of its roots
   * lists it. The bytes go only with the last claim (D18).
   */
  private async abandon(cids: readonly string[], owner: CachedOwner, why: string): Promise<void> {
    const { store } = this.deps;
    for (const c of cids) {
      if (this.awaitingBytes.get(c)?.owner.uploaderPub === owner.uploaderPub) this.awaitingBytes.delete(c);
      if (this.deps.isOwnUpload(c)) continue;
      const m = claimOf(await store.getClaims(c).catch(() => null), owner.uploaderPub);
      if (!m || m.publishedAt > owner.publishedAt) continue;
      if (await store.listedByAnotherRoot(c, cids[0], owner.uploaderPub)) continue;
      if (await store.releaseClaim(c, owner.uploaderPub)) await store.deleteHeld(c);
    }
    console.warn(`[StorageManager] handleCacheRequest: ${cids[0].slice(0, 16)}… withdrawn while being taken in — `
      + `dropped what it recorded, no receipt: ${why}`);
  }

  /**
   * What this owner had here of the file besides what it asks for now: the whole of it, or slices of another number. Its line
   * is over what it asks for (line-book.ts → blocksOf), so the rest would only take room and keep the two from agreeing.
   */
  private async dropOthers(cids: readonly string[], owner: CachedOwner): Promise<void> {
    const { store } = this.deps, root = cids[0]!, asked = new Set(cids), gone: string[] = [];
    if ((claimOf(await store.getClaims(root), owner.uploaderPub)?.publishedAt ?? Infinity) > owner.publishedAt) return;   // an older request, sent again
    for (const c of await store.partsOf(root, owner.uploaderPub)) {
      if (asked.has(c) || this.deps.isOwnUpload(c) || await store.listedByAnotherRoot(c, root, owner.uploaderPub)) continue;
      const set = await store.getClaims(c);
      if (heldForSomeone(set) && !claimOf(set, owner.uploaderPub)) continue;   // another claimant's part of the same file
      if (heldForSomeone(set) && !await store.releaseClaim(c, owner.uploaderPub)) continue;   // theirs too: it stays filed for them
      gone.push(c);
      await store.deleteHeld(c);
    }
    if (gone.length > 0) await store.dropFromGroup(root, gone, owner.uploaderPub);
  }

  /**
   * A pushed block (POST from the uploader). The push path exists because
   * outbound WebRTC from a phone behind strict NAT works where the provider's
   * pull fails. Held for the owner of a request awaiting it — otherwise for no
   * one, with no receipt, so the owner keeps re-sending its signed request
   * until one lands. A receipt goes out only once the claim's whole request is
   * held for its owner (`confirmCustody`). Must stay synchronous.
   */
  onBlockPushed(cid: string, bytes = 0): void {
    const { localKeys, store, net } = this.deps;
    // Fail closed, like every write path: only the registered device may claim custody.
    const myProviderPub = this.servingPub();
    if (!myProviderPub) return;
    const keys = localKeys.get(myProviderPub);
    if (!keys || !net.running) return;
    // Marked cached, an own upload would read as a copy held for someone else
    // (the withdrawal sweep, rejoin and clearCached act on those).
    if (this.deps.isOwnUpload(cid)) {
      console.log(`[StorageManager] Push-received ${cid.slice(0, 16)}… — this node's own upload; left as it is`);
      return;
    }

    (async () => {
      try {
        let claim = this.awaitingBytes.get(cid);
        // A claim whose owner withdrew the request since signing it is none.
        const withdrawn = claim && (staleCacheRequest(this.deps.clock,
          [claim.primary, ...(claim.cids ?? [cid])], claim.owner.uploaderPub, claim.owner.publishedAt) ?? (this.refusesAny([claim.primary]) ? 'refused on this device' : undefined));
        if (claim && withdrawn) {
          this.awaitingBytes.delete(cid);
          console.log(`[StorageManager] Push-received ${cid.slice(0, 16)}… — the request awaiting it was withdrawn: ${withdrawn}`);
          claim = undefined;
        }
        if (!claim) {
          // Held for someone already (a re-push): nothing to do.
          if (heldForSomeone(await store.getClaims(cid).catch(() => null))) return;
          // Let in before it was refused.
          if (this.refusesAny([cid])) { await store.deleteHeld(cid); return; }
          await store.markCached(cid);
          this.holdUnclaimed(cid, bytes);
          console.log(`[StorageManager] Push-received ${cid.slice(0, 16)}… — no request awaits it here; `
            + `its owner's signed request records the owner and confirms custody. No receipt; `
            + `deleted unless claimed within ${UNCLAIMED_TTL_MS / 60_000} min`);
          return;
        }
        await store.markCached(cid);
        this.awaitingBytes.delete(cid);
        await store.recordOwner(cid, claim.owner);
        await this.notePublished(cid, claim.owner);
        this.releaseUnclaimed(cid);
        if (!claim.cids) {
          console.log(`[StorageManager] Push-received ${cid.slice(0, 16)}… — part of a request too long to confirm `
            + `by push; its pull (or the owner's next request) confirms custody`);
          return;
        }
        const primary = claim.cids[0];
        const why = await confirmCustody(this.deps, claim.cids, claim.owner.uploaderPub, { pub: myProviderPub, keys }, 0, claim.replyAddr);
        if (why) {
          console.log(`[StorageManager] Push-received ${cid.slice(0, 16)}… — no receipt for ${primary.slice(0, 16)}… yet: ${why}`);
          return;
        }
        console.log(`[StorageManager] Push-received ${cid.slice(0, 16)}… — ${primary.slice(0, 16)}… complete, receipt sent to its owner`);
        this.deps.emit('storage:cached', { pub: myProviderPub, cid: primary });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[StorageManager] Push-receive handler failed for ${cid.slice(0, 16)}…: ${msg}`);
      }
    })();
  }

  async handleCacheRequest(req: CacheRequest): Promise<void> {
    const { localKeys, store, ledger } = this.deps;
    // Ignore once the owner reports a full live set.
    const askedTarget = askedRedundancyTarget(req);
    if (typeof req.confirmedProviderCount === 'number' && req.confirmedProviderCount >= askedTarget) {
      console.log(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 20)}… already at ${req.confirmedProviderCount}/${askedTarget} live holders — ignoring`);
      return;
    }

    const myProviderPub = Array.from(localKeys.keys()).find(pub => req.targetProviders.includes(pub));
    console.log(`[StorageManager] handleCacheRequest: cid=${req.cid.slice(0, 20)}… targets=${req.targetProviders.length} additionalCids=${req.additionalCids?.length ?? 0} iAmTarget=${!!myProviderPub}`);
    if (!myProviderPub) {
      return;
    }

    // Every rejection below says WHY (SCREENING.md §2).
    const provider = ledger.storageProviders.get(myProviderPub);
    if (!provider || provider.capacityGB === 0) {
      console.warn(`[StorageManager] Ignoring cache request: ${myProviderPub.slice(0, 12)}… is not a registered provider here`);
      return;
    }

    if (this.deps.leaving?.()) {
      console.warn('[StorageManager] Ignoring cache request: this node is leaving');
      return;
    }

    // Only the registered device serves — two writers fork the chain, which freezes it.
    if (!this.deps.servesFromThisDevice(myProviderPub)) {
      console.warn(`[StorageManager] Ignoring cache request: ${myProviderPub.slice(0, 12)}… is registered on `
        + `device ${provider.deviceId?.slice(0, 8) || '(none)'}…, this is ${this.deps.localDeviceId().slice(0, 8)}…. `
        + `Press Serve here to take over custody.`);
      return;
    }

    const allCids = requestCids(req.cid, req.additionalCids);
    if (!allCids || !verifyStorageMsg(req.signature, cachePayload(ledger.network, req), req.uploaderPub)) {
      console.warn('[StorageManager] Rejected cache request - invalid signature');
      return;
    }
    // Under another file's root too, though that keeps the file out if it is an honest one: whoever refuses an address does not want its bytes, whoever asks.
    if (this.refusesAny(allCids)) {
      console.log(`[StorageManager] Not taking in ${req.cid.slice(0, 16)}…: refused on this device`);
      return;
    }
    const slices = sliceRefs(allCids, req.slices);
    if (!slices) {
      console.warn(`[StorageManager] Rejected cache request for ${req.cid.slice(0, 16)}…: its slices make no file`);
      return;
    }
    if (cacheRequestExpired(req.timestamp, Date.now())) {
      console.warn(`[StorageManager] Rejected cache request for ${req.cid.slice(0, 16)}…: signed too long ago — a replay`);
      return;
    }

    // A replayed OLD request must not bring back what its owner since withdrew.
    const stale = staleCacheRequest(this.deps.clock, allCids, req.uploaderPub, req.timestamp);
    if (stale) {
      console.warn(`[StorageManager] Rejected cache request for ${req.cid.slice(0, 16)}…: ${stale}`);
      return;
    }

    if (!store.isStarted()) { console.warn('[StorageManager] SmokeStore not started, cannot cache'); return; }
    // Of a file that changed its form it would fetch the old one again, which its line does not count.
    if ((claimOf(await store.getClaims(req.cid).catch(() => null), req.uploaderPub)?.publishedAt ?? -Infinity) > req.timestamp) {
      console.warn(`[StorageManager] Rejected cache request for ${req.cid.slice(0, 16)}…: its owner has asked for it anew since`);
      return;
    }

    let absent = 0;
    for (const c of allCids) if (!await store.isCached(c).catch(() => false)) absent++;
    // Every piece but the last is one full chunk, or a slice of one; the root and the slice lists are small. So this is the least it takes.
    const least = slices.size > 0 ? Math.max(0, absent - allCids.length + slices.size - 1) * sliceLength(STREAM_CHUNK_SIZE) : Math.max(0, absent - 2) * STREAM_CHUNK_SIZE;
    if (absent > 0 && await this.deps.hasRoom?.(least) === false) {
      console.warn(`[StorageManager] Not taking in ${req.cid.slice(0, 16)}…: no room left of what is offered`);
      return;
    }

    // Attested = the request carries its owner's valid open block (claims.ts):
    // only such a claim may take a full set's place from an unattested one.
    const owner: CachedOwner = {
      uploaderPub: req.uploaderPub, publishedAt: req.timestamp,
      attested: attestedClaimant(req.ownerOpen, req.uploaderPub, ledger.identityPolicy),
    };
    await this.takeIn(req, allCids, owner, myProviderPub, false, slices);
  }

  /**
   * Take a file in without its owner's request, because its owner's list names this device a stand-in (stand-in.ts, which
   * has checked it). True once all of it is here, held for the owner since the list was signed.
   */
  async takeInSpare(
    file: { cid: string; parts: readonly string[]; owner: string; listedAt: number }, sources: readonly string[], myProviderPub: string, slices?: ReadonlyMap<string, TakenSlice>,
  ): Promise<boolean> {
    const cids = [...new Set([file.cid, ...file.parts, ...slices?.keys() ?? []])];
    if (this.refusesAny(cids)) return false;
    const stale = staleCacheRequest(this.deps.clock, cids, file.owner, file.listedAt);
    if (stale) { console.warn(`[StorageManager] Not standing in for ${file.cid.slice(0, 16)}…: ${stale}`); return false; }
    return this.takeIn(
      { cid: file.cid, uploaderPub: file.owner, timestamp: file.listedAt, uploaderSmokeAddr: sources[0], confirmedProviderSmokeAddrs: sources.slice(1) },
      cids, { uploaderPub: file.owner, publishedAt: file.listedAt, attested: true }, myProviderPub, true, slices);
  }

  /** Fetch what is missing of a verified request, and confirm. True once all of it is held for `owner`. */
  private async takeIn(
    req: Pick<CacheRequest, 'cid' | 'uploaderPub' | 'timestamp' | 'uploaderSmokeAddr' | 'replyAddr' | 'confirmedProviderSmokeAddrs'>,
    allCids: string[], owner: CachedOwner, myProviderPub: string, spare = false, slices: ReadonlyMap<string, TakenSlice> = new Map(),
  ): Promise<boolean> {
    const { localKeys, store } = this.deps;
    // Before any fetch: a replayed delete arriving mid-download must already
    // meet this publish (withdrawal-clock.ts) — the rest is noted as recorded.
    for (const c of allCids) await this.notePublished(c, owner);
    // The owner's address NOW: a reloaded owner re-sends its request from a new one.
    const replyAddr = typeof req.replyAddr === 'string' ? req.replyAddr : req.uploaderSmokeAddr;
    const claim: Claim = { owner, primary: req.cid, cids: allCids.length <= MAX_PUSH_CONFIRMED_CIDS ? allCids : undefined, replyAddr };

    // Dedup: re-replication often fires before a slow download completes. The
    // duplicate's reply address wins: the receipt goes where the owner is now.
    let mine = this.takingIn.get(req.uploaderPub);
    const inFlight = mine?.get(req.cid);
    if (inFlight) {
      if (replyAddr) inFlight.replyAddr = replyAddr;
      inFlight.told = '';                                // it asks again: perhaps it started anew and knows nothing
      console.log(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 16)}… already caching for this uploader, skipping duplicate`);
      return false;
    }
    if (!mine) this.takingIn.set(req.uploaderPub, (mine = new Map()));
    const entry = { cids: new Set(allCids), publishedAt: req.timestamp, replyAddr, told: '' };
    const gone = (): string | undefined => staleCacheRequest(this.deps.clock, allCids, req.uploaderPub, req.timestamp) ?? (this.refusesAny(allCids) ? 'refused on this device' : undefined);
    mine.set(req.cid, entry);

    // Never fetch from ourselves (our address can be in the fallback list).
    const myProviderSmokeAddr = await store.getSmokeHostname();
    const providedFallbacks = (Array.isArray(req.confirmedProviderSmokeAddrs) ? req.confirmedProviderSmokeAddrs as string[] : [])
      .filter(a => a !== myProviderSmokeAddr && a !== req.uploaderSmokeAddr);
    console.log(`[StorageManager] handleCacheRequest: starting cache of ${allCids.length} CID(s) via smokeAddr=${req.uploaderSmokeAddr ?? '(none)'}${providedFallbacks.length ? ` + ${providedFallbacks.length} fallback(s)` : ''}`);

    let noted: string[] | undefined, whole = false;
    const patience = { left: BUSY_TRIES };
    const note = async (): Promise<void> => { noted ??= await store.taking(req.cid, owner.uploaderPub, allCids); };
    let have = 0, ticks = 0;
    const telling = spare ? undefined : setInterval(() => {
      const keys = localKeys.get(myProviderPub);
      const news = `${have} ${entry.replyAddr}`;
      if (ticks++ % 4 !== 0 || news === entry.told || !entry.replyAddr || !keys) return;
      entry.told = news;
      const word = { cid: req.cid, ownerPub: req.uploaderPub, providerPub: myProviderPub, have, timestamp: Date.now() };
      this.deps.tell?.(entry.replyAddr, { ...word, signature: signStorageMsg(comingPayload(this.deps.ledger.network, word), keys) });
    }, this.deps.tellEveryMs ?? TELL_EVERY_MS);
    try {
      const start = Date.now();
      // Each CID is independent and held ones are skipped, so retries converge.
      // (One failure aborting the loop once kept a 101 MB file at its manifest forever.)
      const failed: string[] = [];
      const ownUploads: string[] = [];
      for (const c of allCids) {
        if (this.deps.isOwnUpload(c)) { ownUploads.push(c); continue; }
        if (await store.isCached(c).catch(() => false)) {
          // Keep what we have, but record the owner: pushed bytes carry none,
          // and a re-publish moves the owner's persisted publish time.
          if (!claimOf(await store.getClaims(c), owner.uploaderPub)) await note();
          await store.recordOwner(c, owner);
          await this.notePublished(c, owner);
          this.releaseUnclaimed(c);
        } else if (allCids.length > 2 && await this.deps.hasRoom?.() === false) {
          // Files taken in side by side each had room at the start.
          console.warn(`[StorageManager] ${req.cid.slice(0, 16)}… stopped: the space offered is used up`);
          return false;
        } else if (await note().then(() => this.fetchFor(c, req, claim, providedFallbacks, slices.has(c) ? { ...slices.get(c)!, patience } : undefined))) {
          await this.notePublished(c, owner);
          this.releaseUnclaimed(c);
        } else {
          failed.push(c);                              // the next chunk may well succeed
        }
        if (failed.at(-1) !== c) have++;
        // A withdrawal that landed while this CID was being taken in: one
        // check before the fetch is not enough — chunks take minutes each.
        const withdrawn = gone();
        if (withdrawn) { await this.abandon(allCids, owner, withdrawn); return false; }
        // Nothing without its root: parts of a file that does not exist are found by nobody, and asking for another such file costs a signature.
        if (c === req.cid && !await this.ownBlockIsHere(c, owner)) {
          console.warn(`[StorageManager] handleCacheRequest: ${c.slice(0, 16)}… ${await store.isCached(c).catch(() => false)
            ? `is held for ${MAX_CLAIMANTS_PER_CID} other claimants already, none displaceable (DECISIONS.md D18)` : 'itself did not come'}: its parts are not fetched. No receipt; will retry`);
          return false;
        }
      }

      if (ownUploads.length > 0) {
        console.warn(`[StorageManager] handleCacheRequest: not taking in ${ownUploads.length} CID(s) of ${req.cid.slice(0, 16)}… `
          + `for ${req.uploaderPub.slice(0, 12)}… — this node's own upload. No receipt`);
        return false;
      }
      // A push may have landed after its pull failed: no claim awaited it, so
      // it is held for no one until this request records its owner.
      const missing: string[] = [];
      for (const c of failed) {
        if (!(await store.isCached(c).catch(() => false))) { missing.push(c); continue; }
        await store.recordOwner(c, owner);
        await this.notePublished(c, owner);
        this.releaseUnclaimed(c);
      }
      const withdrawn = gone();
      if (withdrawn) { await this.abandon(allCids, owner, withdrawn); return false; }
      // Custody is all-or-nothing: no receipt for a partial file, or the owner
      // would count us and stop retrying. The next round fetches only what is missing.
      if (missing.length > 0) {
        console.warn(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 16)}… incomplete — `
          + `${allCids.length - missing.length}/${allCids.length} held, ${missing.length} still missing. `
          + `No receipt sent; will retry.`);
        return false;
      }
      if (!spare) await this.dropOthers(allCids, owner);
      const latencyMs = Date.now() - start;
      const why = await confirmCustody(this.deps, allCids, req.uploaderPub,
        { pub: myProviderPub, keys: localKeys.get(myProviderPub) }, latencyMs, entry.replyAddr, spare);
      if (why) {
        console.warn(`[StorageManager] handleCacheRequest: ${req.cid.slice(0, 16)}… held, but no receipt for `
          + `${req.uploaderPub.slice(0, 12)}…: ${why}`);
        return false;
      }
      whole = true;
      console.log(`[StorageManager] Cached ${req.cid.slice(0, 16)}... in ${latencyMs}ms`);
      this.deps.emit('storage:cached', { pub: myProviderPub, cid: req.cid });
      return true;
    } catch (err) {
      console.warn(`[StorageManager] Failed to cache ${req.cid.slice(0, 16)}...: ${errStr(err)}`);
      return false;
    } finally {
      clearInterval(telling);
      await store.tookIn(req.cid, owner.uploaderPub, allCids, whole, this.deps.isOwnUpload, noted).catch(err => console.warn(`[StorageManager] ${req.cid.slice(0, 16)}…: what came of it is not filed: ${errStr(err)}`));
      mine.delete(req.cid);
      if (mine.size === 0 && this.takingIn.get(req.uploaderPub) === mine) this.takingIn.delete(req.uploaderPub);
    }
  }

  /** Is a file's own block held for `owner`? Then it is so as a file. A push may have brought it after its pull failed, for no one. */
  private async ownBlockIsHere(root: string, owner: CachedOwner): Promise<boolean> {
    const { store } = this.deps;
    if (!await store.isCached(root).catch(() => false)) return false;
    await store.recordOwner(root, { ...owner, file: true });
    await this.notePublished(root, owner);
    this.releaseUnclaimed(root);
    return !!claimOf(await store.getClaims(root).catch(() => null), owner.uploaderPub);
  }

  /**
   * Pull one CID for a verified request; true once it is here. Its claim lasts
   * only while the pull does: a claim kept after its pull failed — say, made
   * by a key that copied the CIDs off gossip and named a dead address — would
   * take the owner's later push for itself.
   */
  private async fetchFor(c: string, req: Pick<CacheRequest, 'uploaderSmokeAddr'>, claim: Claim, providedFallbacks: string[], of?: TakenSlice): Promise<boolean> {
    const { store } = this.deps;
    this.awaitBytes(c, claim);
    console.log(`[StorageManager] handleCacheRequest: caching ${c.slice(0, 20)}…`);
    try {
      try {
        // 10 min per chunk — an 8 MB chunk at relay speeds (~50 KB/s) needs it.
        await store.cache(c, 600_000, req.uploaderSmokeAddr as string | undefined, claim.owner, providedFallbacks, of);
      } catch (primaryErr) {
        // Last resort: every other known peer — one may hold it without its
        // receipt having reached anyone.
        const broadFallbacks = store.getAllPeerFallbacks().filter(
          p => p !== req.uploaderSmokeAddr && !providedFallbacks.includes(p),
        );
        if (broadFallbacks.length === 0 || of?.from) throw primaryErr;
        console.log(`[StorageManager] handleCacheRequest: primary failed (${errStr(primaryErr)}), trying ${broadFallbacks.length} broad fallback(s)`);
        await store.cache(c, 180_000, undefined, claim.owner, broadFallbacks, of);
      }
    } catch (finalErr) {
      if (this.awaitingBytes.get(c) === claim) this.awaitingBytes.delete(c);
      console.warn(`[StorageManager] handleCacheRequest: ${c.slice(0, 20)}… FAILED — ${errStr(finalErr)}`);
      return false;
    }
    this.awaitingBytes.delete(c);
    console.log(`[StorageManager] handleCacheRequest: cached ${c.slice(0, 20)}… OK`);
    return true;
  }

  /**
   * One claim per CID awaits its bytes, for as long as its pull runs: the
   * first wins; the same owner's newer request replaces its own; the oldest
   * goes past the cap. Any later claimant is recorded when its own request
   * finds the bytes here (the claimant set, SmokeStore.recordOwner).
   */
  private awaitBytes(cid: string, claim: Claim): void {
    const prev = this.awaitingBytes.get(cid);
    if (prev && prev.owner.uploaderPub !== claim.owner.uploaderPub) return;
    this.awaitingBytes.delete(cid);
    this.awaitingBytes.set(cid, prev && prev.owner.publishedAt > claim.owner.publishedAt ? prev : claim);
    for (const k of this.awaitingBytes.keys()) {
      if (this.awaitingBytes.size <= MAX_AWAITED_CLAIMS) break;
      this.awaitingBytes.delete(k);
    }
  }
}
