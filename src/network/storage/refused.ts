/**
 * Files that are not kept for others on this device, because its owner said so (D37.5, DECISIONS 2027-01-01). Only here: nobody else is told, the other copies stay, and to
 * the file's owner this is a holder that does not have it. By address: the same bytes published anew are another file, for what one request lists under a root may be anybody's.
 */

import { isFileAddress, MAX_REFUSED } from '../../engine/core/label';
import type { KeyValueStore } from '../kv';
import type { SmokeStore } from '../smoke-store';
import { claimOf, heldForSomeone } from './claims';

const KEY = 'neuronchain_refused_files';

export interface RefusedDeps {
  store: Pick<SmokeStore, 'isStarted' | 'partsOf' | 'takings' | 'tookIn' | 'namedBy' | 'getClaims' | 'listedByAnotherRoot' | 'releaseClaim' | 'deleteHeld'>;
  kv: () => KeyValueStore;
  /** Part of a file this node uploaded: its only copy may be here. */
  isOwnUpload: (cid: string) => boolean;
  /** These went. */
  dropped: (cid: string) => void;
}

export class RefusedFiles {
  private files?: Set<string>;
  constructor(private readonly deps: RefusedDeps) {}

  private all(): Set<string> {
    if (this.files) return this.files;
    let said: unknown;
    try { said = JSON.parse(this.deps.kv().get(KEY) ?? '[]'); } catch { said = []; }
    return this.files = new Set(Array.isArray(said) ? said.filter(isFileAddress) : []);
  }
  private save(files: Set<string>): void { this.deps.kv().set(KEY, JSON.stringify([...files])); this.files = files; }

  has(cid: string): boolean { return this.all().has(cid); }
  list(): string[] { return [...this.all()]; }

  /** Written down before anything goes, or a request of its owner in between would bring it back. Throws when it cannot be. */
  async add(cid: string): Promise<void> {
    if (!isFileAddress(cid)) throw new Error('not the address of a file');
    if (this.deps.isOwnUpload(cid)) throw new Error('this is a file of your own: delete it instead');
    const files = this.all();
    if (!files.has(cid)) {
      if (files.size >= MAX_REFUSED) throw new Error(`at most ${MAX_REFUSED} files can be refused`);
      this.save(new Set([...files, cid]));
    }
    await this.drop(cid);
  }
  /** It may be placed here again; nothing is fetched for that. */
  remove(cid: string): void { this.save(new Set(this.list().filter(c => c !== cid))); }

  /** All of them, as a server's settings name them: one that is not among them may come again. */
  async set(cids: readonly string[]): Promise<void> {
    if (JSON.stringify(cids) !== JSON.stringify(this.list())) this.save(new Set(cids));
    await this.dropAll();
  }

  /** At the start: what the last visit ended too early to delete. */
  async dropAll(): Promise<void> { for (const cid of this.list()) await this.drop(cid).catch(e => console.warn(`[StorageManager] ${cid.slice(0, 16)}… is refused, but still here:`, e)); }

  /**
   * The root whoever it is held for, its parts only for those who had the file kept here: who asked for it says what its parts are, and may have named another's file
   * among them. What is on today's shelf stays on the disk until the day is over, and is served to nobody (SmokeStore.dropBytes).
   */
  private async drop(cid: string): Promise<void> {
    const { store, isOwnUpload } = this.deps;
    if (!store.isStarted() || isOwnUpload(cid)) return;
    const taking = await store.takings(cid), opened = await store.namedBy(cid);
    const lists = [...taking];
    for (const { uploaderPub } of (await store.getClaims(cid))?.claims ?? []) lists.push({ root: cid, owner: uploaderPub, cids: await store.partsOf(cid, uploaderPub) });
    for (const { owner, cids } of lists) for (const c of cids) {
      if (c === cid || isOwnUpload(c) || !claimOf(await store.getClaims(c), owner) || await store.listedByAnotherRoot(c, cid, owner)) continue;
      if (await store.releaseClaim(c, owner)) await store.deleteHeld(c);
    }
    // Opened here and held for nobody.
    for (const c of opened) if (c !== cid && !isOwnUpload(c) && !heldForSomeone(await store.getClaims(c)) && !await store.listedByAnotherRoot(c, cid)) await store.deleteHeld(c);
    await store.deleteHeld(cid);
    for (const t of taking) await store.tookIn(cid, t.owner, t.cids, false, isOwnUpload);
    this.deps.dropped(cid);
  }
}
