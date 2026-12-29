import { BlockRefusedError, type LocalBlocks } from '../network/smoke/local-blocks.js';
import { BlockStore, serveBlock, StoreUnavailableError, type RangedBackend, type ServeCounts } from './block-store.js';
import { NotAdmittedError, SpaceKeeper, SpaceRefusedError, type SpaceOptions } from './space.js';

/** The file an own upload's block is leased under, so no push evicts it; a CID never starts so. */
const OWN = 'own:';

/**
 * A server's disk behind SmokeStore (storage-node.md §6, steps 4 and 5 wired): blocks through {@link BlockStore},
 * every byte taken in through {@link SpaceKeeper}, so the space offered holds for pulls, pushes and own writes alike.
 */
export class ServedBlocks implements LocalBlocks {
  readonly counts: ServeCounts = { bytesServed: 0, unavailable: 0 };
  private keeperOrNull: SpaceKeeper | null = null;
  private listener?: (files: string[]) => void;
  private goneListener?: (cids: string[]) => void;
  /** Losses found before anyone listens (the keeper's start): handed over once someone does. */
  private pending: string[] = [];
  private pendingGone: string[] = [];

  private constructor(readonly store: BlockStore, private readonly log: (m: string) => void) {}

  /**
   * Opens the index over `backend`, after deleting the temp files of writes a crash cut short. The backend's root is
   * pinned first, so a disk gone later is an outage, never a fresh empty root.
   */
  static async open(
    backend: RangedBackend & { removeLeftovers?(): Promise<number>; pinRoot?(): Promise<void> },
    space: Omit<SpaceOptions, 'onCustodyLost' | 'onBlocksGone'>,
  ): Promise<ServedBlocks> {
    const removed = await backend.removeLeftovers?.() ?? 0;
    if (removed) space.log?.(`[ServedBlocks] removed ${removed} unfinished write(s)`);
    await backend.pinRoot?.();
    const b = new ServedBlocks(new BlockStore(backend), space.log ?? (() => {}));
    b.keeperOrNull = await SpaceKeeper.open(b.store, { ...space, onCustodyLost: f => b.lost(f), onBlocksGone: n => b.gone(n) });
    await b.store.bytesUsed();   // a backend that counts on first use walks here, at start, not on a later receipt
    return b;
  }

  get keeper(): SpaceKeeper { return this.keeperOrNull!; }

  get onCustodyLost(): ((files: string[]) => void) | undefined { return this.listener; }
  set onCustodyLost(fn: ((files: string[]) => void) | undefined) {
    this.listener = fn;
    if (fn && this.pending.length) fn(this.pending.splice(0));
  }

  get onBlocksGone(): ((cids: string[]) => void) | undefined { return this.goneListener; }
  set onBlocksGone(fn: ((cids: string[]) => void) | undefined) {
    this.goneListener = fn;
    if (fn && this.pendingGone.length) fn(this.pendingGone.splice(0));
  }

  private lost(files: string[]): void {
    const own = files.filter(f => f.startsWith(OWN));
    if (own.length) this.log(`[ServedBlocks] ${own.length} own upload block(s) went under a lowered limit`);
    const foreign = files.filter(f => !f.startsWith(OWN));
    if (!foreign.length) return;
    if (this.listener) this.listener(foreign);
    else this.pending.push(...foreign);
  }

  private gone(cids: string[]): void {
    if (this.goneListener) this.goneListener(cids);
    else this.pendingGone.push(...cids);
  }

  async open(): Promise<void> { /* opened by ServedBlocks.open */ }

  async size(cid: string): Promise<number | undefined> {
    const size = await this.store.size(cid);
    if (size === undefined) await this.missing(cid);
    return size;
  }

  /** Indexed, but not found: with the disk gone an outage, never "not held"; with it there a loss, told at once. */
  private async missing(cid: string): Promise<void> {
    if (this.keeper.classOf(cid) && !(await this.keeper.forgetLost(cid))) {
      throw new StoreUnavailableError('indexed here, but not on the disk');
    }
  }

  async has(cid: string): Promise<boolean> { return (await this.size(cid)) !== undefined; }

  async read(cid: string, start = 0, end?: number): Promise<Uint8Array | null> {
    if (end === undefined) {
      const size = await this.size(cid);
      if (size === undefined) return null;
      end = size;
    }
    const bytes = await this.store.read(cid, start, end);
    if (bytes !== undefined) return bytes;
    await this.missing(cid);
    return null;
  }

  async write(cid: string, data: Uint8Array, _place?: 'small' | 'large', own = false): Promise<void> {
    try {
      const take = () => this.keeper.intake(cid, one(data), data.byteLength, undefined, own ? OWN + cid : undefined);
      if (await take() > 0 || !own) return;
      // Held already, for someone else: pinned now; evicted in between, taken in again.
      if ((await this.keeper.lease(OWN + cid, [cid])).length && await take() === 0) throw new StoreUnavailableError('not on the disk to pin');
    } catch (e) { throw refusal(e); }
  }

  async intake(cid: string, body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, maxBytes: number,
    admit: (bytes: number) => boolean | Promise<boolean>): Promise<number> {
    try {
      const added = await this.keeper.intake(cid, body, maxBytes, admit);
      if (added > 0) return added;
      // Held already: still asked, as the browser's handler asks, so a request awaiting these bytes gets them.
      const size = await this.size(cid);
      if (size === undefined) throw new StoreUnavailableError('gone as it was taken in');
      if (!(await admit(size))) throw new NotAdmittedError('not taken in here');
      return size;
    } catch (e) { throw refusal(e); }
  }

  delete(cid: string): Promise<void> { return this.keeper.remove(cid).then(() => {}); }

  async clear(): Promise<void> {
    for (const name of await this.store.names()) await this.keeper.remove(name);
  }

  /** The backend's running count: no walk. */
  bytesUsed(): Promise<number> { return this.store.bytesUsed(); }

  serve(req: Request): Promise<Response> { return serveBlock(this, req, this.counts); }

  lease(file: string, cids: readonly string[]): Promise<string[]> { return this.keeper.lease(file, [...new Set(cids)]); }

  /** Own uploads stay pinned: only leases held for others lapse. */
  async lapseAll(): Promise<void> {
    for (const [file] of this.keeper.leases()) if (!file.startsWith(OWN)) await this.keeper.lapse(file);
  }

  lapse(file: string): Promise<void> { return this.keeper.lapse(file); }

  counted(cid: string): boolean { return this.keeper.classOf(cid) === 'leased'; }

  close(): Promise<void> { return this.keeper.close(); }
}

async function* one(data: Uint8Array): AsyncGenerator<Uint8Array> { yield data; }

/** The status the block handler answers for a push that failed here. */
function refusal(e: unknown): BlockRefusedError {
  if (e instanceof BlockRefusedError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof NotAdmittedError) return new BlockRefusedError(403, msg);
  if (e instanceof SpaceRefusedError) return new BlockRefusedError(e.tooLarge ? 413 : 507, msg);
  if (/^(not a block name|the bytes given are not block)/.test(msg)) return new BlockRefusedError(400, msg);
  return new BlockRefusedError(503, msg);   // the disk or the index could not take it now
}
