/**
 * Holding someone else's chain from its latest permanent checkpoint instead of
 * its genesis (D31 (a), ARCHITECTURE §4.6 *Starting at a checkpoint*): fetch it,
 * keep it beside the stored blocks, and put it back before a restart's replay.
 *
 * Never an account whose key is on this device: its own history is replayed in
 * full while a relay has it. A row goes on a reset, when its account becomes
 * our own, and when the ledger refuses it at a load.
 */
import { decodeBlock, encodeBlock, type Block } from '../../engine/core/block';
import type { Hex } from '../../engine/core/hash';
import type { CheckpointStart, EarlierBlock } from '../../ledger/engine/checkpoint-start';
import type { EngineLedger } from '../../ledger/engine-ledger';

/** IndexedDB row: blocks in their binary encoding. */
export interface StoredStart {
  pub: string;
  /** When this node first saw it: what a receive inside it is judged by (S42), also after a reload. */
  seenAt: number;
  genesis: Uint8Array; checkpoint: Uint8Array; parent: Uint8Array; state: string; refs: Uint8Array[];
  /** Blocks from before the start shown since, each with its proof. */
  earlier: { block: Uint8Array; closedBy: Uint8Array; proof: Hex[] }[];
}

export interface ChainStartsHost {
  ledger: EngineLedger;
  isOwn(pub: string): boolean;
  fetchStart(pub: string, accept: (s: CheckpointStart) => boolean | Promise<boolean>): Promise<CheckpointStart | null>;
  /** May a chain with this genesis be held here (interest.ts → humanShown)? */
  admits(genesis: Block): Promise<boolean>;
  /** The part of that which holds only at the moment it is asked (deviceFits). */
  fits(genesis: Block): boolean;
  fetchEarlier(hash: string, accept: (e: EarlierBlock) => boolean): Promise<EarlierBlock | null>;
  load(): Promise<StoredStart[]>;
  save(row: StoredStart): Promise<void>;
  remove(pub: string): Promise<void>;
}

/** Earlier blocks fetched for one incoming block; what is shown stays shown, so a re-broadcast goes on from there. */
export const MAX_EARLIER_PER_BLOCK = 64;

export class ChainStarts {
  /** Rows of the chains started here: O(followed). */
  private readonly rows = new Map<string, StoredStart>();
  private readonly fetching = new Map<string, Promise<Block | null>>();
  /** Counts resets: an answer asked for before one belongs to a network that is gone. */
  private era = 0;

  constructor(private readonly host: ChainStartsHost) {}

  /** Before the replay: put every stored start back, so the stored suffixes link to it. */
  async restore(): Promise<void> {
    this.rows.clear();
    for (const row of await this.host.load()) {
      let ok = false;
      try {
        ok = !this.host.isOwn(row.pub) && this.host.ledger.startFromCheckpoint({
          genesis: decodeBlock(row.genesis), checkpoint: decodeBlock(row.checkpoint), parent: decodeBlock(row.parent),
          state: row.state, refs: row.refs.map(decodeBlock),
        }, row.seenAt).success;
      } catch { /* does not decode: dropped below */ }
      if (!ok) { await this.host.remove(row.pub); continue; }
      this.rows.set(row.pub, row);
      for (const e of row.earlier) {
        try { this.host.ledger.showEarlierBlock({ block: decodeBlock(e.block), closedBy: decodeBlock(e.closedBy), proof: e.proof }); } catch { /* asked for again when needed */ }
      }
    }
  }

  /** The checkpoint `pub`'s chain now starts at, or null: ours, already held, or no relay has one to start from. */
  start(pub: string): Promise<Block | null> {
    const { ledger, isOwn } = this.host;
    if (isOwn(pub) || ledger.getAccountHead(pub)) return Promise.resolve(null);
    let run = this.fetching.get(pub);
    if (!run) {
      run = this.fetchStart(pub).catch(() => null).finally(() => this.fetching.delete(pub));
      this.fetching.set(pub, run);
    }
    return run;
  }

  private async fetchStart(pub: string): Promise<Block | null> {
    const seenAt = Date.now(), era = this.era;
    // A relay may answer with a valid start of ANOTHER account; and the key may have arrived here meanwhile.
    const s = await this.host.fetchStart(pub, async x => x.checkpoint.accountId === pub && await this.host.admits(x.genesis) && era === this.era && !this.host.isOwn(pub)
      && this.host.fits(x.genesis) && this.host.ledger.startFromCheckpoint(x, seenAt).success);
    if (!s) return null;
    const row: StoredStart = {
      pub, seenAt, genesis: encodeBlock(s.genesis), checkpoint: encodeBlock(s.checkpoint), parent: encodeBlock(s.parent),
      state: s.state, refs: s.refs.map(encodeBlock), earlier: [],
    };
    this.rows.set(pub, row);
    await this.host.save(row);
    return s.checkpoint;
  }

  /** Fetch blocks from before `pub`'s start by hash. True when every one is now held. */
  async show(pub: string, hashes: readonly string[]): Promise<boolean> {
    const row = this.rows.get(pub);
    if (!row) return false;
    const before = row.earlier.length;
    let all = hashes.length <= MAX_EARLIER_PER_BLOCK;
    for (const hash of hashes.slice(0, MAX_EARLIER_PER_BLOCK)) {
      const e = await this.host.fetchEarlier(hash, x => x.block.hash === hash && x.block.accountId === pub && this.host.ledger.showEarlierBlock(x).success)
        .catch(() => null);
      if (!e) { all = false; continue; }
      row.earlier.push({ block: encodeBlock(e.block), closedBy: encodeBlock(e.closedBy), proof: e.proof });
    }
    // Forgotten meanwhile (its key arrived here): what was shown serves this session only.
    if (row.earlier.length > before && !this.host.isOwn(pub)) await this.host.save(row);
    return all;
  }

  /** `pub`'s key arrived on this device: the next start replays its history in full. */
  forget(pub: string): Promise<void> { return this.host.remove(pub); }

  /** A reset wiped the store. */
  clear(): void { this.era++; this.rows.clear(); }
}
