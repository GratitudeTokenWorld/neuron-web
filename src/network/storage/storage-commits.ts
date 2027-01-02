/**
 * The owner side of D2 (DECISIONS.md 2026-12-19): keep the account's
 * `storage-commit` in step with what it asks the network to keep, and let
 * custody follow coverage.
 *
 * A commit is written by the device that changed the record — a publish or a
 * delete here — as a send is: a second device writing the same change would
 * fork the chain, and a forked account is frozen. A record adopted from
 * another device's announcement is that device's to commit. What grows by
 * itself (a file back from slices to copies) is written by the device that
 * wrote the last one ({@link StorageCommits.settle}).
 */

import type { KeyPair } from '../../core/crypto';
import type { EngineLedger } from '../../ledger/engine-ledger';
import type { Block } from '../../engine/core/block';
import { engineKeysFromAppPrivate } from '../../ledger/key-bridge';
import { publishCommitment, priorityOrder, type OwnedFile, type PublishCommitment } from '../../engine/content/publish-commitment';
import { coveredFiles } from '../../engine/content/storage-charge';
import { STORAGE_EPOCH_MS } from '../../engine/content/provider-ledger';
import { dayOf } from '../../engine/content/checker-draw';
import { dayFee } from '../../engine/content/escrow';
import { lockLeft, OTHERS_REFILL_DAYS, REFILL_DAYS, storageLockOf } from '../../engine/core/storage-lock';
import { gated, type OwnWriteGate } from '../node/own-writes';
import { kv } from '../kv';

/**
 * Quiet time before a changed record is committed, so an upload session of
 * several files is one block. ASSUMED: a multi-file upload announces its files
 * within seconds of each other. Until it fires, the stored bytes are charged at
 * the old figure — at most this long of the difference.
 */
export const COMMIT_DEBOUNCE_MS = 5_000;

/** A commit a server's gate refused for now is tried again after this long. ASSUMED: the node's 20 s sweep cadence. */
export const COMMIT_RETRY_MS = 20_000;

/** How often a lock is looked at for running low; it is refilled with a month left. ASSUMED. */
export const LOCK_LOOK_MS = () => STORAGE_EPOCH_MS / 4;

const WROTE = 'neuronchain_wrote_commit:', CHANGED = 'neuronchain_commit_due:', WAITS = 'neuronchain_commit_wait:';
/** A commit that was owed and could not be written is tried again. ASSUMED. */
const SETTLE_AGAIN_MS = () => STORAGE_EPOCH_MS / 24;
/** Besides {@link OTHERS_REFILL_DAYS}, drawn by each device that did not write the last commit: two that began together must not write together. ASSUMED. */
const OTHERS_SPREAD_DAYS = 5;

export interface CommitDeps {
  ledger: Pick<EngineLedger, 'getAccountHead' | 'getAccountChain' | 'createStorageCommit' | 'storageStatus' | 'freeBytesOf'>;
  localKeys: Map<string, KeyPair>;
  filesOf: (pub: string) => OwnedFile[];
  /** A server's rule for its own chain (node/own-writes.ts); none in the browser. */
  ownWriteGate?: () => OwnWriteGate | undefined;
  /** Writes the checkpoint that locks the fee for what `pub` stores, if one is due (node/checkpoints.ts); `mine`: this device wrote its last commit. An error: not now. */
  lockFee?: (pub: string, mine: boolean) => Promise<string | undefined>;
  /** Has this device all of `pub`'s own chain that the relays have? */
  caughtUp?: (pub: string) => Promise<boolean>;
  /** A commit was written: what is stored for this account changed. */
  written?: (pub: string) => void;
}

const noted = (key: string): string | null => { try { return kv().get(key); } catch { return null; } };
/** Without storage it is not remembered past this run, and the timer alone does it. */
const note = (key: string, value: string): void => { try { kv().set(key, value); } catch { /* see above */ } };

/** The latest commit on an account's chain (the record it declared), if any. */
export function latestCommit(chain: readonly Block[]): Block | undefined {
  for (let i = chain.length - 1; i >= 0; i--) if (chain[i]!.type === 'storage-commit') return chain[i];
  return undefined;
}

/** Does the chain already declare exactly this record? An empty record needs no commit. */
export function commitUpToDate(chain: readonly Block[], c: PublishCommitment): boolean {
  const last = latestCommit(chain);
  if (!last) return c.fileCount === 0;
  return last.storage?.publishRoot === c.publishRoot && (last.storedBytes ?? 0) === c.storedBytes;
}

export class StorageCommits {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Bumped by stop(): a commit under way when it ran must not arm its retry. */
  private epoch = 0;
  /** The last commit this device wrote for each account. */
  private readonly wrote = new Map<string, string>();
  private readonly locks = new Map<string, ReturnType<typeof setTimeout>>();
  /** Not looked at again before this ({@link settle}). */
  private readonly settledUntil = new Map<string, number>();

  constructor(
    private readonly deps: CommitDeps, private readonly debounceMs = COMMIT_DEBOUNCE_MS, private readonly retryMs = COMMIT_RETRY_MS,
  ) {}

  /** This device changed `pub`'s record: commit once it settles. */
  schedule(pub: string, delayMs = this.debounceMs): void {
    const t = this.timers.get(pub);
    if (t) clearTimeout(t);
    const epoch = this.epoch;
    note(CHANGED + pub, '1');
    this.timers.set(pub, setTimeout(() => {
      this.timers.delete(pub);
      void this.commitIfChanged(pub).then(r => {
        if (r.waiting && epoch === this.epoch && !this.timers.has(pub)) this.schedule(pub, this.retryMs);
        // The relays must have the commit first; its bytes have three days of grace, so this is in no hurry.
        else if (epoch === this.epoch) this.scheduleLock(pub, this.retryMs / 2);
      }, err =>
        console.warn(`[StorageManager] storage commit for ${pub.slice(0, 12)}… failed: ${err instanceof Error ? err.message : String(err)}`));
    }, delayMs));
  }

  /**
   * Once a pass: does the chain still say what others keep for `pub`? A change made here whose commit failed, or was lost with the app, is written after all. What
   * changed without anybody's doing, as a file that goes back to copies does on every device at once, is written by the device that wrote the last commit; another one
   * waits two weeks for it and some days of its own, or both would write at the same place and the account be frozen. Less than stated goes at once only when it ends the fee, else with the next refill of the lock: no block of its own.
   */
  async settle(pub: string, now = Date.now()): Promise<void> {
    if (this.timers.has(pub) || now < (this.settledUntil.get(pub) ?? 0) || !this.deps.localKeys.has(pub)) return;
    const epoch = this.epoch, by = this.owes(pub, now);
    if (!by) { if (noted(WAITS + pub)) note(WAITS + pub, ''); return; }
    if (by === 'another') {
      const until = Number(noted(WAITS + pub));
      if (!until) note(WAITS + pub, String(now + (OTHERS_REFILL_DAYS + Math.random() * OTHERS_SPREAD_DAYS) * STORAGE_EPOCH_MS));
      if (!until || now < until) return;
    }
    this.settledUntil.set(pub, now + SETTLE_AGAIN_MS());
    if (this.deps.caughtUp && !await this.deps.caughtUp(pub).catch(() => false)) return;
    // It may have come with the chain.
    const still = this.owes(pub, now);
    if (epoch === this.epoch && !this.timers.has(pub) && (still === 'this' || still === by)) this.schedule(pub);
  }

  /** Which device is to write a commit for `pub`, if one is due. */
  private owes(pub: string, now: number): 'this' | 'another' | undefined {
    const chain = this.deps.ledger.getAccountChain(pub), last = latestCommit(chain), stated = last?.storedBytes ?? 0, local = this.localStoredBytes(pub);
    if (chain.length === 0) return undefined;
    if (noted(CHANGED + pub)) {
      if (!commitUpToDate(chain, publishCommitment(this.deps.filesOf(pub)))) return 'this';
      note(CHANGED + pub, '');
    }
    const mine = this.wroteLast(pub);
    if (local > stated) return mine ? 'this' : 'another';
    // The same files, kept in less room. With fewer of them it is a deletion, and that device says so, or this one has not read its record yet.
    if (!mine || local === stated || last!.storage?.fileCount !== this.deps.filesOf(pub).length) return undefined;
    const lock = storageLockOf(chain)?.lock, free = this.deps.ledger.freeBytesOf(pub);
    return (local <= free && stated > free) || (lock && lock.bytes > 0 && lockLeft(lock, dayOf(now)) < BigInt(REFILL_DAYS + 1) * dayFee(lock.bytes)) ? 'this' : undefined;
  }

  /**
   * Look at `pub`'s lock after `delayMs`, and from then on now and then: it is refilled long before it runs dry, by the device that wrote the last
   * commit; another one of the account only when that has not for two weeks (storage-lock.ts), or both would write and fork the chain.
   */
  scheduleLock(pub: string, delayMs = LOCK_LOOK_MS()): void {
    if (!this.deps.lockFee || !this.deps.localKeys.has(pub)) return;
    clearTimeout(this.locks.get(pub));
    this.locks.set(pub, setTimeout(() => {
      this.locks.delete(pub);
      const epoch = this.epoch;
      void this.deps.lockFee!(pub, this.wroteLast(pub)).catch((e: unknown) => String(e)).then(err => {
        if (err) console.log(`[StorageManager] storage fee of ${pub.slice(0, 12)}… not locked yet: ${err}`);
        if (epoch === this.epoch && !this.locks.has(pub)) this.scheduleLock(pub, err ? Math.min(LOCK_LOOK_MS(), 60 * this.retryMs) : undefined);
      });
    }, delayMs * (1 + Math.random() / 2)));
  }

  private wroteLast(pub: string): boolean {
    const last = latestCommit(this.deps.ledger.getAccountChain(pub));
    try { return !!last && kv().get(WROTE + pub) === last.hash; } catch { return this.wrote.get(pub) === last?.hash; }
  }
  private noteWrote(pub: string, hash: string): void {
    this.wrote.set(pub, hash);
    try { kv().set(WROTE + pub, hash); } catch { /* no storage: known for this run */ }
  }

  /**
   * Write a commit if the chain does not already declare this record. Returns the block, or why not; `waiting`:
   * a server's last block is not on its relays yet.
   */
  async commitIfChanged(pub: string): Promise<{ block?: Block; skipped?: string; error?: string; waiting?: true }> {
    const keys = this.deps.localKeys.get(pub);
    if (!keys) return { skipped: 'no local key' };
    if (!this.deps.ledger.getAccountHead(pub)) return { skipped: 'account not opened here' };
    const written = await gated(this.deps.ownWriteGate?.(), pub, async () => {
      const c = publishCommitment(this.deps.filesOf(pub));
      if (commitUpToDate(this.deps.ledger.getAccountChain(pub), c)) return { c, skipped: 'the chain already declares this record' };
      return { c, ...await this.deps.ledger.createStorageCommit(pub, engineKeysFromAppPrivate(keys.priv), c) };
    });
    if (!written) return { skipped: 'waiting for the relays', waiting: true };
    const { c, ...res } = written;
    if ('skipped' in res) return { skipped: res.skipped };
    if (res.error) {
      console.warn(`[StorageManager] storage commit for ${pub.slice(0, 12)}… refused: ${res.error}`);
      return { error: res.error };
    }
    console.log(`[StorageManager] Storage committed for ${pub.slice(0, 12)}…: ${c.fileCount} file(s), ${c.storedBytes} B`);
    if (res.block) note(CHANGED + pub, '');
    if (res.block) { this.noteWrote(pub, res.block.hash); this.deps.written?.(pub); }
    return { block: res.block };
  }

  /**
   * Custody follows coverage: may the owner's repair loop keep `cid` at its
   * full replica target? Yes while its account's balance pays for what it
   * committed; once lapsed, only for the oldest files, as far as what is free and what its lock still pays for go.
   * An uncovered file is not deleted — holders keep it as an uncounted spare —
   * it is just no longer repaired. Unknown accounts and CIDs outside the record
   * are covered only while the account is not lapsed.
   */
  isCovered(ownerPub: string, cid: string, now = Date.now()): boolean {
    const status = this.deps.ledger.storageStatus(ownerPub, now);
    if (!status?.lapsed) return true;
    return coveredFiles(priorityOrder(this.deps.filesOf(ownerPub)), true, status.stillKeptBytes).has(cid);
  }

  /** Bytes others keep of what is in `pub`'s local record (what its next commit declares). */
  localStoredBytes(pub: string): number {
    return this.deps.filesOf(pub).reduce((s, f) => s + Math.max(0, Math.floor(f.sizeBytes)), 0);
  }

  stop(): void {
    this.epoch++;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const t of this.locks.values()) clearTimeout(t);
    this.locks.clear();
  }
}
