/**
 * IndexedDB persistence for one network: the schema, its upgrades, and the
 * monotonic version counters stamped on each write (so resync is a range query
 * over changes). The generation is owned by the façade and passed in.
 */

import { openDB, IDBPDatabase } from 'idb';
import type { AccountBlock } from '../../core/dag-block';
import type { Vote } from '../../core/vote';
import { writeReloadLog } from '../../core/reload-monitor';
import { encodeBlock, decodeBlock, type Block as EngineBlock } from '../../engine/core/block';
import { bytesToHex, hexToBytes } from '../../engine/core/hash';
import type { KnownRelayRecord } from './known-relays';

export interface TrackedCidRecord {
  cid: string;
  ownerPub: string;
  additionalCids: string[];
  confirmedProviders: string[];
  lastDistributed: number;
}

export interface FileIndexRecord {
  cid: string;
  sizeBytes: number;
  mimeType?: string;
  timestamp: number;
  uploaderPub: string;
}

export interface NeuronDB {
  blocks: AccountBlock & { id?: string; _blockVersion?: number };
  accounts: Record<string, unknown> & { pub: string };
  keyblobs: Record<string, unknown> & { pub: string };
  contracts: Record<string, unknown> & { id: string };
  votes: Vote & { id?: string };
  trackedCids: TrackedCidRecord;
  knownRelays: KnownRelayRecord;
  fileIndex: FileIndexRecord;
  // Engine blocks (hex-encoded, bigint-safe) keyed by content hash.
  engineblocks: { hash: string; accountId: string; index: number; blockHex: string; _engVersion?: number };
}

/** Every store a reset wipes (key-blobs too). knownRelays survives. */
export const RESET_STORES = ['blocks', 'accounts', 'votes', 'contracts', 'trackedCids', 'fileIndex', 'engineblocks', 'keyblobs'] as const;

export async function openNeuronDB(network: string): Promise<IDBPDatabase<NeuronDB>> {
  return openDB<NeuronDB>(`neuronchain-${network}`, 9, {
    // Another tab wants a newer DB version — reload so its upgrade can proceed.
    blocking() { writeReloadLog('idb blocking (another tab has newer DB version)'); location.reload(); },
    // Another tab holds an old version and blocks our upgrade — reload.
    blocked()  { writeReloadLog('idb blocked (this tab has old DB version)');        location.reload(); },
    upgrade(db, oldVersion, _newVersion, transaction) {
      if (oldVersion < 2) {
        const bs = db.createObjectStore('blocks', { keyPath: 'hash' });
        bs.createIndex('byAccount', 'accountPub');       // P9: O(1) account chain lookup
        bs.createIndex('byBlockVersion', '_blockVersion'); // A5: incremental block resync
        const as = db.createObjectStore('accounts',  { keyPath: 'pub' });
        as.createIndex('byVersion', '_version');      // P4: O(changed) incremental resync
        if (!db.objectStoreNames.contains('keyblobs'))  db.createObjectStore('keyblobs',  { keyPath: 'pub' });
        if (!db.objectStoreNames.contains('contracts')) db.createObjectStore('contracts', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('votes')) {
          const vs = db.createObjectStore('votes', { autoIncrement: true });
          vs.createIndex('byBlock', 'blockHash');
        }
      }
      // v3: trackedCids
      if (oldVersion < 3) {
        if (!db.objectStoreNames.contains('trackedCids')) {
          db.createObjectStore('trackedCids', { keyPath: 'cid' });
        }
      }
      // v4: byAccount index on blocks
      if (oldVersion >= 2 && oldVersion < 4) {
        try {
          const store = transaction.objectStore('blocks');
          if (!store.indexNames.contains('byAccount')) {
            store.createIndex('byAccount', 'accountPub');
          }
        } catch { /* store may not exist on very fresh databases */ }
      }
      // v5: byVersion index on accounts
      if (oldVersion >= 2 && oldVersion < 5) {
        try {
          const store = transaction.objectStore('accounts');
          if (!store.indexNames.contains('byVersion')) {
            store.createIndex('byVersion', '_version');
          }
        } catch { /* store may not exist on very fresh databases */ }
      }
      // v6: byBlockVersion index on blocks
      if (oldVersion >= 2 && oldVersion < 6) {
        try {
          const store = transaction.objectStore('blocks');
          if (!store.indexNames.contains('byBlockVersion')) {
            store.createIndex('byBlockVersion', '_blockVersion');
          }
        } catch { /* store may not exist on very fresh databases */ }
      }
      // v7: knownRelays
      if (oldVersion < 7) {
        if (!db.objectStoreNames.contains('knownRelays')) {
          db.createObjectStore('knownRelays', { keyPath: 'addr' });
        }
      }
      // v8: fileIndex (own files only since the file index left gossip)
      if (oldVersion < 8) {
        if (!db.objectStoreNames.contains('fileIndex')) {
          db.createObjectStore('fileIndex', { keyPath: 'cid' });
        }
      }
      // v9: engineblocks
      if (oldVersion < 9) {
        if (!db.objectStoreNames.contains('engineblocks')) {
          const es = db.createObjectStore('engineblocks', { keyPath: 'hash' });
          es.createIndex('byAccount', 'accountId');      // per-account chain lookup
          es.createIndex('byEngVersion', '_engVersion'); // incremental engine-block resync
        }
      }
    },
  });
}

/**
 * A record from an EARLIER generation describes an account a reset destroyed;
 * serving it once routed a transfer to a dead pub. Unstamped records count as current.
 */
export function isCurrentGeneration(acc: Record<string, unknown>, generation: number): boolean {
  return !(typeof acc._gen === 'number' && acc._gen < generation);
}

/** Sorted by (accountId, index) so opens precede dependents. */
export function sortEngineBlocks(blocks: EngineBlock[]): EngineBlock[] {
  return blocks.sort((a, b) => a.accountId === b.accountId ? a.index - b.index : (a.accountId < b.accountId ? -1 : 1));
}

/** A localStorage-backed integer, read once at construction. */
class LsCounter {
  value = 0;
  constructor(private readonly key: string) {
    try { this.value = parseInt(localStorage.getItem(key) || '0', 10) || 0; } catch { this.value = 0; }
  }
  save(): void { try { localStorage.setItem(this.key, String(this.value)); } catch {} }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDB = IDBPDatabase<any>;

export class NeuronStore {
  db!: IDBPDatabase<NeuronDB>;
  private accountVersion: LsCounter;
  private blockVersion: LsCounter;
  private engineBlockVersion: LsCounter;

  constructor(private readonly network: string) {
    this.accountVersion = new LsCounter(`neuronchain_acc_ver_${network}`);
    this.blockVersion = new LsCounter(`neuronchain_blk_ver_${network}`);
    this.engineBlockVersion = new LsCounter(`neuronchain_eng_blk_ver_${network}`);
  }

  async open(): Promise<void> { this.db = await openNeuronDB(this.network); }

  getAccountVersionCounter(): number { return this.accountVersion.value; }
  getBlockVersionCounter(): number { return this.blockVersion.value; }
  getEngineBlockVersionCounter(): number { return this.engineBlockVersion.value; }

  // ── Known relays ──
  async loadKnownRelays(): Promise<KnownRelayRecord[]> {
    return await (this.db as AnyDB).getAll('knownRelays') as KnownRelayRecord[];
  }
  async putKnownRelay(record: KnownRelayRecord): Promise<void> {
    await (this.db as AnyDB).put('knownRelays', record);
  }
  async deleteKnownRelay(addr: string): Promise<void> {
    await (this.db as AnyDB).delete('knownRelays', addr);
  }

  // ── Legacy blocks ──
  putBlock(block: AccountBlock): void {
    this.blockVersion.value++;
    this.blockVersion.save();
    this.db.put('blocks', { ...block, _blockVersion: this.blockVersion.value } as NeuronDB['blocks']).catch(() => {});
  }

  /** Blocks written after `sinceVersion` (exclusive), via the byBlockVersion index — O(new). */
  async loadBlocksSince(sinceVersion: number): Promise<AccountBlock[]> {
    try {
      const all = await (this.db as AnyDB).getAllFromIndex(
        'blocks', 'byBlockVersion', IDBKeyRange.lowerBound(sinceVersion, true),
      );
      return (all as AccountBlock[]);
    } catch { return []; }
  }

  async loadAccountChains(): Promise<Map<string, AccountBlock[]>> {
    const chains = new Map<string, AccountBlock[]>();
    try {
      const all = await this.db.getAll('blocks');
      for (const b of all) {
        const block = b as AccountBlock;
        const chain = chains.get(block.accountPub) ?? [];
        chain.push(block);
        chains.set(block.accountPub, chain);
      }
      for (const [pub, chain] of chains) {
        chains.set(pub, chain.sort((a, b) => a.index - b.index));
      }
    } catch { /* empty */ }
    return chains;
  }

  async loadAccountChain(accountPub: string): Promise<AccountBlock[]> {
    try {
      const all = await (this.db as AnyDB).getAllFromIndex('blocks', 'byAccount', accountPub);
      return (all as AccountBlock[]).sort((a, b) => a.index - b.index);
    } catch {
      // Full scan for databases without the v4 index.
      try {
        const all = await this.db.getAll('blocks');
        return (all as AccountBlock[]).filter(b => b.accountPub === accountPub).sort((a, b) => a.index - b.index);
      } catch { return []; }
    }
  }

  // ── Accounts ──
  async getAccount(pub: string): Promise<Record<string, unknown> | undefined> {
    return await this.db.get('accounts', pub) as Record<string, unknown> | undefined;
  }

  async putAccount(acc: Record<string, unknown>): Promise<void> {
    await this.db.put('accounts', acc as NeuronDB['accounts']);
  }

  /** Our own record: stamped with the next account version. Returns what was written. */
  putOwnAccount(clean: Record<string, unknown>, generation: number): Record<string, unknown> {
    this.accountVersion.value++;
    this.accountVersion.save();
    const data = { ...clean, _gen: generation, _version: this.accountVersion.value };
    this.db.put('accounts', data as unknown as NeuronDB['accounts']).catch(() => {});
    return data;
  }

  async loadAccount(pub: string, generation: number): Promise<Record<string, unknown> | null> {
    try {
      const result = await this.db.get('accounts', pub);
      if (!result) return null;
      const acc = result as Record<string, unknown>;
      return isCurrentGeneration(acc, generation) ? acc : null;
    } catch { return null; }
  }

  async loadAccounts(generation: number): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>();
    try {
      const all = await this.db.getAll('accounts');
      for (const acc of all) {
        // Strip any plaintext face descriptor so old IDB records never re-gossip it.
        const { faceDescriptor: _fd, ...a } = acc as Record<string, unknown> & { faceDescriptor?: unknown };
        if (a.pub && a.username && isCurrentGeneration(a, generation)) map.set(String(a.pub), a);
      }
    } catch { /* empty db is fine */ }
    return map;
  }

  /** Accounts written after `sinceVersion` (exclusive), via the byVersion index — O(changed). */
  async loadChangedAccounts(sinceVersion: number, generation: number): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>();
    try {
      const all = await (this.db as AnyDB).getAllFromIndex(
        'accounts', 'byVersion', IDBKeyRange.lowerBound(sinceVersion, true),
      );
      for (const acc of all as Record<string, unknown>[]) {
        const { faceDescriptor: _fd, ...a } = acc as Record<string, unknown> & { faceDescriptor?: unknown };
        if (a.pub && a.username && isCurrentGeneration(a, generation)) map.set(String(a.pub), a);
      }
    } catch { /* index may not exist on old databases - caller falls back to loadAccounts */ }
    return map;
  }

  // ── Contracts ──
  putContract(id: string, contract: Record<string, unknown>): void {
    this.db.put('contracts', { ...contract, id } as NeuronDB['contracts']).catch(() => {});
  }

  async loadContracts(): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>();
    try {
      const all = await this.db.getAll('contracts');
      for (const c of all) {
        const contract = c as Record<string, unknown>;
        if (contract.id) map.set(String(contract.id), contract);
      }
    } catch { /* empty */ }
    return map;
  }

  // ── Key blobs ──
  putKeyBlob(entry: Record<string, unknown>): Promise<void> {
    return this.db.put('keyblobs', entry as NeuronDB['keyblobs']).then(() => {}).catch(() => {});
  }

  async loadKeyBlob(pub: string): Promise<Record<string, unknown> | null> {
    try {
      const result = await this.db.get('keyblobs', pub);
      return result ? (result as Record<string, unknown>) : null;
    } catch { return null; }
  }

  /** The NEWEST local blob for `username` — a recreated account leaves several, and a deleted one must not shadow the current. */
  async newestKeyBlobByUsername(username: string): Promise<Record<string, unknown> | null> {
    try {
      const all = await this.db.getAll('keyblobs');
      const matches = all.filter(b => (b as Record<string, unknown>).username === username);
      if (matches.length) {
        const ts = (b: Record<string, unknown>) => Number(b.updatedAt ?? b.createdAt ?? 0);
        matches.sort((a, b) => ts(b as Record<string, unknown>) - ts(a as Record<string, unknown>));
        return matches[0] as Record<string, unknown>;
      }
    } catch { /* fall through */ }
    return null;
  }

  // ── Tracked CIDs ──
  async saveTrackedCid(record: TrackedCidRecord): Promise<void> {
    try { await this.db.put('trackedCids', record); } catch { /* ignore */ }
  }
  async loadTrackedCids(): Promise<TrackedCidRecord[]> {
    try { return await this.db.getAll('trackedCids'); } catch { return []; }
  }
  async deleteTrackedCid(cid: string): Promise<void> {
    try { await this.db.delete('trackedCids', cid); } catch { /* ignore */ }
  }

  // ── File index ──
  async saveFileIndexRecord(record: FileIndexRecord): Promise<void> {
    try { await (this.db as AnyDB).put('fileIndex', record); } catch { /* ignore */ }
  }
  async loadFileIndex(): Promise<FileIndexRecord[]> {
    try { return await (this.db as AnyDB).getAll('fileIndex'); } catch { return []; }
  }
  async deleteFileIndexRecord(cid: string): Promise<void> {
    try { await (this.db as AnyDB).delete('fileIndex', cid); } catch { /* ignore */ }
  }

  // ── Engine blocks ──
  /**
   * SOLE writer of the _engVersion watermark — bump+save here only so
   * loadEngineBlocksSince never skips a block (a second writer would create
   * version gaps).
   */
  async saveEngineBlock(block: EngineBlock): Promise<void> {
    try {
      this.engineBlockVersion.value++;
      this.engineBlockVersion.save();
      await this.db.put('engineblocks', {
        hash: block.hash, accountId: block.accountId, index: block.index,
        blockHex: bytesToHex(encodeBlock(block)), _engVersion: this.engineBlockVersion.value,
      });
    } catch { /* best-effort local persistence */ }
  }

  async loadAllEngineBlocks(): Promise<EngineBlock[]> {
    try {
      const rows = await this.db.getAll('engineblocks');
      return sortEngineBlocks(rows.map(r => decodeBlock(hexToBytes(r.blockHex))));
    } catch { return []; }
  }

  /** Engine blocks written after `sinceVersion` (exclusive) — O(new), via byEngVersion index. */
  async loadEngineBlocksSince(sinceVersion: number): Promise<EngineBlock[]> {
    try {
      const rows = await (this.db as AnyDB).getAllFromIndex(
        'engineblocks', 'byEngVersion', IDBKeyRange.lowerBound(sinceVersion, true),
      );
      return sortEngineBlocks((rows as NeuronDB['engineblocks'][]).map(r => decodeBlock(hexToBytes(r.blockHex))));
    } catch { return []; }
  }

  /** Held hex blocks of `accountId` after `haveIndex`, in index order. */
  async engineBlockHexAfter(accountId: string, haveIndex: number): Promise<string[]> {
    try {
      const rows = await (this.db as AnyDB).getAllFromIndex('engineblocks', 'byAccount', accountId) as NeuronDB['engineblocks'][];
      return rows.filter(r => r.index > haveIndex).sort((a, b) => a.index - b.index).map(r => r.blockHex);
    } catch { return []; }
  }

  /** Wipe every RESET_STORES store and the engine-block watermark. */
  async clearForReset(): Promise<void> {
    try {
      for (const store of RESET_STORES) {
        await (this.db as AnyDB).clear(store as keyof NeuronDB).catch(() => {});
      }
    } catch { /* ignore */ }
    this.engineBlockVersion.value = 0;
    this.engineBlockVersion.save();
  }
}
