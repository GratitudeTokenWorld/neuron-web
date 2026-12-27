import { computeContentHash, decodeBlock, encodeBlock, type Block as EngineBlock } from '../engine/core/block.js';
import {
  isCurrentGeneration, sortEngineBlocks, type EngineBlockMeta, type FileIndexRecord, type NodeRecords, type TrackedCidRecord,
} from '../network/node-records.js';
import type { KnownRelayRecord } from '../network/p2p/known-relays.js';
import type { StoredStart } from '../network/node/chain-starts.js';
import { Journal, type JournalOptions } from './journal.js';

/**
 * A server node's records (what the browser keeps in IndexedDB, p2p/store.ts), in a {@link Journal}: every write is
 * durable before it resolves, and every record read back is checked, an engine block against its content hash, so a damaged
 * file stops the start instead of loading as less (S61). Wired to nothing yet (storage-node.md §6 step 6).
 * It also keeps the network's generation (`meta`), which qualifies these records: in one file they share one fate, so
 * losing or restoring one cannot make a start reset the other.
 */

interface EngineRow { hash: string; accountId: string; index: number; block: Uint8Array; _engVersion: number; seenAt?: number; claimShown?: true }

/** Each table and the field that keys it, as in the IndexedDB schema. */
const KEYED: Record<string, string> = {
  accounts: 'pub', keyblobs: 'pub', trackedCids: 'cid', knownRelays: 'addr', fileIndex: 'cid', chainstarts: 'pub', engineblocks: 'hash',
};
/** What a reset wipes: everything but the known relays, as RESET_STORES. */
const RESET = ['accounts', 'keyblobs', 'trackedCids', 'fileIndex', 'engineblocks', 'chainstarts'] as const;
const NETWORK = /^[a-z0-9-]{1,32}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);

function validEngineRow(key: string, r: Record<string, unknown>): boolean {
  if (!(r.block instanceof Uint8Array) || !Number.isSafeInteger(r._engVersion) || (r.seenAt !== undefined && typeof r.seenAt !== 'number')
    || (r.claimShown !== undefined && r.claimShown !== true)) return false;
  try {
    const b = decodeBlock(r.block);
    return b.hash === key && computeContentHash(b) === key && b.accountId === r.accountId && b.index === r.index;
  } catch { return false; }
}

function validate(table: string, key: string, value: unknown): boolean {
  if (table === 'meta') return typeof value === 'string';
  const field = KEYED[table];
  if (!field || !isObject(value) || value[field] !== key) return false;
  return table !== 'engineblocks' || validEngineRow(key, value);
}

export class FileRecords implements NodeRecords {
  readonly saveBeforeGossip = true;
  private j: Journal | null = null;
  private accountVersion = 0;
  private engineVersion = 0;
  /** accountId → its held block hashes, for serving a chain without a scan. Rebuilt at open, emptied by a reset. */
  private byAccount = new Map<string, Set<string>>();

  constructor(private readonly dir: string, private readonly network: string, private readonly opts: JournalOptions = {}) {
    if (!NETWORK.test(network)) throw new Error(`FileRecords: bad network name ${network.slice(0, 40)}`);
  }

  async open(): Promise<void> { this.openNow(); }

  /** Read before the node starts (the generation), so it opens the file itself. */
  getMeta(key: string): string | null { this.openNow(); return (this.db.get('meta', key) as string | undefined) ?? null; }
  setMeta(key: string, value: string): void { this.openNow(); this.db.putNow('meta', key, value); }

  private openNow(): void {
    if (this.j) return;
    const j = Journal.open(this.dir, `records-${this.network}`, validate, this.opts);
    for (const r of j.values('engineblocks') as IterableIterator<EngineRow>) {
      this.engineVersion = Math.max(this.engineVersion, r._engVersion);
      this.index(r);
    }
    for (const a of j.values('accounts') as IterableIterator<Record<string, unknown>>) {
      if (typeof a._version === 'number') this.accountVersion = Math.max(this.accountVersion, a._version);
    }
    this.j = j;
  }

  close(): void { this.j?.close(); this.j = null; }

  private get db(): Journal {
    if (!this.j) throw new Error('FileRecords: not open');
    return this.j;
  }

  private all<T>(table: string): T[] { return [...this.db.values(table)] as T[]; }
  // Copies in and out, as IndexedDB gives: a caller changing its object must not change what a later snapshot writes.
  private copies<T>(table: string): T[] { return structuredClone(this.all<T>(table)); }
  private copy<T>(table: string, key: string): T | undefined { return structuredClone(this.db.get(table, key)) as T | undefined; }
  private async save(table: string, key: string, value: object): Promise<void> { await this.db.put(table, key, structuredClone(value)); }
  private index(r: EngineRow): void {
    let s = this.byAccount.get(r.accountId);
    if (!s) this.byAccount.set(r.accountId, s = new Set());
    s.add(r.hash);
  }

  getAccountVersionCounter(): number { return this.accountVersion; }
  getEngineBlockVersionCounter(): number { return this.engineVersion; }

  async loadKnownRelays(): Promise<KnownRelayRecord[]> { return this.copies('knownRelays'); }
  putKnownRelay(record: KnownRelayRecord): Promise<void> { return this.save('knownRelays', record.addr, record); }
  deleteKnownRelay(addr: string): Promise<void> { return this.db.put('knownRelays', addr, undefined); }

  async getAccount(pub: string): Promise<Record<string, unknown> | undefined> { return this.copy('accounts', pub); }
  putAccount(acc: Record<string, unknown>): Promise<void> { return this.save('accounts', String(acc.pub), acc); }
  putOwnAccount(clean: Record<string, unknown>, generation: number): Record<string, unknown> {
    const data = { ...clean, _gen: generation, _version: ++this.accountVersion };
    // Fire and forget, as in the browser; a failed write breaks the journal, so the next awaited one refuses.
    this.save('accounts', String(clean.pub), data).catch(() => {});
    return data;
  }
  async loadAccount(pub: string, generation: number): Promise<Record<string, unknown> | null> {
    const acc = await this.getAccount(pub);
    return acc && isCurrentGeneration(acc, generation) ? acc : null;
  }
  async loadAccounts(generation: number): Promise<Map<string, Record<string, unknown>>> { return this.accountsWhere(generation, () => true); }
  async loadChangedAccounts(since: number, generation: number): Promise<Map<string, Record<string, unknown>>> {
    return this.accountsWhere(generation, a => typeof a._version === 'number' && a._version > since);
  }
  private accountsWhere(generation: number, keep: (a: Record<string, unknown>) => boolean): Map<string, Record<string, unknown>> {
    const map = new Map<string, Record<string, unknown>>();
    for (const acc of this.copies<Record<string, unknown>>('accounts')) {
      const { faceDescriptor: _fd, ...a } = acc;
      if (a.pub && a.username && isCurrentGeneration(a, generation) && keep(a)) map.set(String(a.pub), a);
    }
    return map;
  }

  putKeyBlob(entry: Record<string, unknown>): Promise<void> { return this.save('keyblobs', String(entry.pub), entry); }
  async loadKeyBlob(pub: string): Promise<Record<string, unknown> | null> { return this.copy<Record<string, unknown>>('keyblobs', pub) ?? null; }
  async newestKeyBlobByUsername(username: string): Promise<Record<string, unknown> | null> {
    const ts = (b: Record<string, unknown>) => Number(b.updatedAt ?? b.createdAt ?? 0);
    const matches = this.all<Record<string, unknown>>('keyblobs').filter(b => b.username === username).sort((a, b) => ts(b) - ts(a));
    return structuredClone(matches[0]) ?? null;
  }

  saveTrackedCid(record: TrackedCidRecord): Promise<void> { return this.save('trackedCids', record.cid, record); }
  async loadTrackedCids(): Promise<TrackedCidRecord[]> { return this.copies('trackedCids'); }
  deleteTrackedCid(cid: string): Promise<void> { return this.db.put('trackedCids', cid, undefined); }

  saveFileIndexRecord(record: FileIndexRecord): Promise<void> { return this.save('fileIndex', record.cid, record); }
  async loadFileIndex(): Promise<FileIndexRecord[]> { return this.copies('fileIndex'); }
  deleteFileIndexRecord(cid: string): Promise<void> { return this.db.put('fileIndex', cid, undefined); }

  saveEngineBlock(block: EngineBlock, seenAt = Date.now()): Promise<void> {
    // S42: a receive keeps its FIRST sight and any claim evidence across re-saves.
    const prior = block.type === 'receive' ? this.db.get('engineblocks', block.hash) as EngineRow | undefined : undefined;
    const row: EngineRow = {
      hash: block.hash, accountId: block.accountId, index: block.index, block: encodeBlock(block), _engVersion: this.engineVersion + 1,
      ...(block.type === 'receive' ? { seenAt: prior?.seenAt ?? seenAt } : {}),
      ...(prior?.claimShown ? { claimShown: true as const } : {}),
    };
    const done = this.db.put('engineblocks', block.hash, row);
    if (this.db.get('engineblocks', block.hash) !== row) return done;
    this.engineVersion++;
    // Served to peers only once durable: a block they hold that a restart loses forks our chain (storage-node.md §3).
    return done.then(() => { if (this.j?.get('engineblocks', block.hash) === row) this.index(row); });
  }
  async markEngineClaimShown(receiveHash: string): Promise<void> {
    const row = this.db.get('engineblocks', receiveHash) as EngineRow | undefined;
    if (row && !row.claimShown) await this.db.put('engineblocks', receiveHash, { ...row, claimShown: true });
  }
  async loadEngineBlockMeta(): Promise<Map<string, EngineBlockMeta>> {
    const out = new Map<string, EngineBlockMeta>();
    for (const r of this.all<EngineRow>('engineblocks')) {
      if (r.seenAt !== undefined || r.claimShown) out.set(r.hash, { seenAt: r.seenAt, claimShown: r.claimShown });
    }
    return out;
  }
  async loadAllEngineBlocks(): Promise<EngineBlock[]> { return sortEngineBlocks(this.all<EngineRow>('engineblocks').map(r => decodeBlock(r.block))); }
  async loadEngineBlocksSince(since: number): Promise<EngineBlock[]> {
    return sortEngineBlocks(this.all<EngineRow>('engineblocks').filter(r => r._engVersion > since).map(r => decodeBlock(r.block)));
  }
  async engineBlockBytesAfter(accountId: string, haveIndex: number): Promise<Uint8Array[]> {
    const rows: EngineRow[] = [];
    for (const h of this.byAccount.get(accountId) ?? []) {
      const r = this.db.get('engineblocks', h) as EngineRow | undefined;
      if (r && r.index > haveIndex) rows.push(r);
    }
    return rows.sort((a, b) => a.index - b.index).map(r => r.block);
  }

  async loadChainStarts(): Promise<StoredStart[]> { return this.copies('chainstarts'); }
  saveChainStart(row: StoredStart): Promise<void> { return this.save('chainstarts', row.pub, row); }
  deleteChainStart(pub: string): Promise<void> { return this.db.put('chainstarts', pub, undefined); }

  async clearForReset(): Promise<void> {
    this.db.clear(RESET);
    this.byAccount.clear();
    this.engineVersion = 0;
  }
}
