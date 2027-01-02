/**
 * Smoke-based content store — the façade over smoke/ that owns the I/O and state.
 *
 * Small files (≤ 8 MB): stored as single blocks in the smoke virtual FS (IndexedDB-backed).
 * Large files  (> 8 MB): split into 8 MB chunks, each encrypted independently with
 *   AES-256-GCM (IV embedded in cipher-text), stored in OPFS (Origin Private File System).
 *   A small JSON manifest listing the chunk CIDs is stored in the smoke FS.
 *
 * Peer-to-peer block transfer uses smoke Http (HTTP-over-WebRTC). The smoke HTTP server
 * serves both smoke-FS blocks and OPFS chunks transparently (smoke/block-server.ts).
 *
 * Private content is encrypted with the uploader's content key (AES-256-GCM, key derived
 * from the account's ECDH private key). Public content is stored as raw bytes.
 */

import { Network, FileSystem } from '@sinclair/smoke';

import { KeyPair, deriveContentKey, encryptBytes, decryptBytes } from '../core/crypto';
import { computeCID, verifyCID, concatBytes, isDiskFull, smokeErrStr } from './smoke/cid';
import { decodeFileManifest, encodeFileManifest, tryDecodeFileManifest } from './smoke/manifest-codec';
import {
  ContentMeta, StreamChunk, FullMeta, STREAM_CHUNK_SIZE,
  isChunked, splitChunks, chunksForRange, sliceChunk, manifestSubCids,
} from './smoke/manifest';
import { GossipSubAdapter, GossipSubHub, RelayHub } from './smoke/hubs';
import { readBody } from './smoke/read-body';
import { withStorageChannel, storageSignal, type SignalHub } from './smoke/storage-channel';
import { PeerFallbacks, planFetch, fetchInStages, PROBE_BYTES, type BlockSource } from './smoke/peer-fetch';
import { DialHealth, isDialTimeout } from './smoke/dial-health';
import { PathWrites } from './smoke/path-writes';
import { OpfsBlocks } from './smoke/opfs';
import { BrowserBlocks } from './smoke/browser-blocks';
import { BlockRefusedError, type LocalBlocks, type RecordFs } from './smoke/local-blocks';
import { SMOKE_BLOCK_PORT, createBlockHandler, type BlockPushHandler } from './smoke/block-server';
import { piecesRootOf } from './smoke/pieces';
import { partOfSlices, slicesOfSlices } from './smoke/slice-maker';
import { SliceReads, type SlicedAt } from './smoke/slice-reads';
import { BUSY_TRIES, BUSY_WAIT_MS, sliceQuery, SliceSource, type SliceRef, type TakenSlice } from './smoke/slice-source';
import { ReadCache } from './smoke/read-cache';
import { LINE_BODY_MAX } from './storage/line-book';
import type { FillerFiles } from './storage/filler-files';
import { OpfsFiller } from './storage/filler-opfs';
import { localShelfWord, shelfAnswerer, SHELF_WAIT_MS, SHELF_WORD, shelfWords, type ShelfQuestion } from './smoke/shelf';
import { bytesToHex, randomBytes } from '@noble/hashes/utils';
import { MAX_WALK_BYTES } from '../engine/content/day-check';
import { answerTimed, isTimedId, parseReady, TIMED_PIECE, TIMED_STEPS, TIMED_WORK_MS, TimedHolder, type TimedQuestion, type TimedShelf, type Walk } from './smoke/timed';
import { admitClaim, withdrawClaim, withList, claimOf, coveredBy, MAX_CLAIMANTS_PER_CID, parseClaimSet, type AdmitOutcome, type ClaimSet } from './storage/claims';
import type { ShelfPass } from './storage/shelf-gate';
import type { HolderList } from '../engine/content/holder-list';
import { MAX_REQUEST_CIDS } from './storage/payloads';

export type { ContentMeta, StreamChunk, GossipSubAdapter, LocalBlocks, RecordFs };

/** What a node off the browser gives: none is guessed there. The browser's defaults stay its own. */
export interface SmokeStoreOptions {
  /** The relay's `/smoke-hub`; needed only when `start()` is given no gossip adapter. */
  hubUrl?: string;
  /** Block bytes; default the browser's smoke FS + OPFS. */
  blocks?: LocalBlocks;
  /** The record files; default the browser's IndexedDB. Given, `blocks` must be too. */
  records?: RecordFs;
  /** Where filler goes (storage/filler-files.ts). Left out with `blocks` given: nowhere. */
  filler?: FillerFiles;
}
export { STREAM_CHUNK_SIZE };
export { stunServersFromBootstrap, setTurnCredentialBases } from './smoke/ice';

/**
 * One claimant a held CID is held FOR (`/cached-meta/` keeps the capped set,
 * storage/claims.ts): from its owner's signed cache or replace request, never
 * from a push — anyone holding the bytes can push them. `publishedAt` is the
 * newest publish time that owner signed for it here, the persisted half of the
 * delete-replay guard (storage/withdrawal-clock.ts).
 */
export interface CachedOwner { uploaderPub: string; publishedAt: number; attested?: boolean; file?: boolean }

/**
 * One block of an app read. `root` is the file's manifest CID — what custody
 * tracks and repair re-places; `cid` is the block served, which is what earns.
 */
export interface BlockRead {
  root: string;
  cid: string;
  bytes: number;
  latencyMs: number;
  /** The peer that served THIS block (per read, never a shared field); undefined = our own disk. */
  servedBy?: string;
}

/**
 * Where every app read reports, so reading a file does what the read economy
 * needs — credit and a receipt per served block, demand per file read, repair
 * when every source fails (PROPOSALS D10). Set by StorageManager: the store
 * has no ledger and must not grow one.
 */
export interface ReadObserver {
  /** Holders known for this file, asked before the general fallbacks. */
  sourcesFor(root: string, cid: string): string[];
  /**
   * Holders this file's owner listed (D32 (a)) and the peer that served its last
   * block; and word that a listed one could not serve a block, or who did.
   */
  listedFor?(root: string): ListedSources;
  listedFailed?(root: string, addr: string): void;
  listedServed?(root: string, addr: string): void;
  /** Who has which slice of a file in slices; and word that one did not give its own. */
  slicesOf?(root: string): readonly SlicedAt[];
  sliceFailed?(root: string, addr: string): void;
  blockRead(read: BlockRead): void;
  /** One read of the file (not a probe, not a seek): demand, its service time and its size. */
  fileRead(root: string, serviceMs: number, bytes: number): void;
  /** Every source of a block of `root` failed — the bytes hashed wrong or never came. */
  readFailed(root: string): void;
}

/** Peers a holder list led to for one file, and the one that served its previous block. */
export interface ListedSources { addrs: readonly string[]; served?: string }

/** Which file a block read belongs to, and which of its parts the block is. */
interface ReadCtx { root: string; part?: number }
/** A holder of a slice that sends nothing for this long is not waited for. Two dial windows. ASSUMED. */
const SLICE_SILENT_MS = 15_000;
/** ASSUMED: longer than an upload takes from its first part to being sent out. */
const STORED_LATELY_MS = 3_600_000;

/** A Range to the end: every server then states the length (Content-Range), so readBody ends at the last byte. */
const WHOLE_RANGE = { Range: `bytes=0-${Number.MAX_SAFE_INTEGER}` };

// A 0-byte block has no byte 0: every server answers a Range for it 416 with Content-Range "bytes */0".
const isEmptyBlock = (r: Response) => r.status === 416 && r.headers.get('content-range') === 'bytes */0';

/** An answer whose body nobody reads: ends its channel now, or the peer keeps it open for a second. */
const unread = (r: Response): void => { r.body?.cancel().catch(() => {}); };

/** `read`, given up after `ms`: its signal then cuts the peer off, or the answer would go on filling memory. */
async function within<T>(ms: number, what: string, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new Error(`${what} timeout after ${ms}ms`)); ctl.abort(); }, ms);
  });
  try { return await Promise.race([read(ctl.signal), timeout]); } finally { clearTimeout(timer); }
}

/** Run an observer callback: a fault in the economy never fails the read it reports. */
function observe(fn: () => void): void {
  try { fn(); } catch (err) {
    console.warn('[SmokeStore] read observer failed:', err instanceof Error ? err.message : String(err));
  }
}

// ── SmokeStore ────────────────────────────────────────────────────────────────

const NOTE_DIRS = ['pieces', 'day-shelf', 'going', 'agreed', 'own-pieces', 'unlisted', 'reads', 'filler', 'slices', 'slice-rows', 'taking'] as const;
type NoteDir = typeof NOTE_DIRS[number];

/** What a holder answered in a timed check (smoke/timed.ts), not judged yet. */
export interface TimedAnswer { shelf: TimedShelf; nonce: string; hash: Uint8Array; pieces: Uint8Array; ms: number; pingMs: number }

/** "Not found" from a peer that is there. Not a 503: a server says that when it cannot read its disk now, which is no loss. */
export class PeerRefusal extends Error {}
/** The peer replied, and will not answer this question, or not now: it is there. */
export class PeerBusy extends Error {}

export class SmokeStore {
  private network!: Network;
  /** The signalling hub smoke uses, with the storage channel split off it. */
  private hub?: SignalHub;
  private fs!: RecordFs;
  private hubUrl: string | undefined;
  private readonly records?: RecordFs;
  private started = false;
  /** Set by StorageManager; every app read path reports through `readBlock`. */
  readObserver?: ReadObserver;
  /** {@link SliceSourceDeps.again}, wired by the storage manager. */
  partAgain?: (ref: SliceRef) => Promise<Uint8Array | undefined>;
  /** {@link SliceSourceDeps.wanted}. */
  sliceWanted?: (ref: SliceRef) => boolean;

  /** Set by StorageManager: prove which provider accounts run here (storage/provider-proof.ts). */
  onProviderProof?: (nonce: string) => Promise<unknown>;

  /** Set by StorageManager: may this asker be answered, and about what (storage/shelf-gate.ts)? None set: nobody is. */
  mayAskShelf?: (q: ShelfQuestion) => Promise<ShelfPass | undefined>;

  /** Set by StorageManager: an owner asks which of its files are here, to sign for them (storage/day-shelf.ts). */
  onLineAsk?: (raw: unknown) => Promise<Uint8Array | undefined>;

  /** Set by StorageManager: may this asker time this device, and over which blocks (storage/shelf-gate.ts)? None set: nobody may. */
  mayAskTimed?: (q: TimedQuestion) => Promise<ShelfPass | undefined>;
  /** For work of this device's own that a timed check must not wait behind. */
  besideChecks: Pick<TimedHolder, 'quiet' | 'alone'> = { quiet: async () => {}, alone: async run => run() };
  /** A drawn person asks to check this device (storage/day-shelf.ts). */
  onDayAsk?: (raw: unknown) => Promise<{ who: string; tell: unknown; walk: Walk } | undefined>;

  /** Set by StorageManager: storage messages sent to this node (smoke/storage-channel.ts). */
  onStorageMessage?: (kind: string, msg: unknown) => void;

  /** Every smoke-FS write, one per path at a time: a push and a pull of one block land together (smoke/path-writes.ts). */
  private writes = new PathWrites({ write: (p, d) => this.fs.write(p, d) });

  /** Which peers' WebRTC connections never opened (smoke/dial-health.ts). */
  private dials = new DialHealth();

  /** Bounded LRU of peers that might hold a block (smoke/peer-fetch.ts). */
  private peerFallbacks = new PeerFallbacks();

  /**
   * Is this smoke address a REGISTERED PROVIDER (vs a reader serving its cache)?
   * Injected by `StorageManager` — the store has no ledger and must not grow
   * one. Undefined ⇒ single-stage fetch; unknown never refuses a read.
   */
  private isProviderAddr?: (addr: string) => boolean;

  /** Let the storage manager classify peers for the two-stage fetch. */
  setProviderClassifier(fn: (addr: string) => boolean): void {
    this.isProviderAddr = fn;
  }

  /** Large blocks; every call is a miss when OPFS is unavailable. */
  private opfs = new OpfsBlocks();

  /** Every block's bytes: the browser's two stores, or a server's disk. */
  private readonly blocks: LocalBlocks;
  /** Undefined: this node has no place for filler. */
  readonly filler?: FillerFiles;

  /** Set by StorageManager: files this node lost custody of on its own (a server's eviction or lost disk). */
  get onCustodyLost(): ((files: string[]) => void) | undefined { return this.lostListener; }
  set onCustodyLost(fn: ((files: string[]) => void) | undefined) {
    this.lostListener = fn;
    if (fn && this.pendingLost.length) fn(this.pendingLost.splice(0));
  }
  private lostListener?: (files: string[]) => void;
  /** Losses found before StorageManager listens: handed over once it does. */
  private pendingLost: string[] = [];
  /** Blocks a server's disk lost before `start()` opened the records that say which files they belong to. */
  private goneBeforeStart: string[] = [];

  /** A block somebody was given from here (storage/room.ts). */
  onServed?: (cid: string) => void;

  /** Set by StorageManager: is this one of the account's own files here, or a part of one? */
  isOwnBlock?: (cid: string) => boolean;
  /** The browser refused a write because there is no more room for this app. A server has its own limit (`blocks`). */
  onDiskFull?: () => void;
  /** Set by StorageManager: the disk is full and a file needs room. True: some filler went (storage/filler-keeper.ts). */
  giveWay?: () => Promise<boolean>;
  /** What is here only because it was opened (smoke/read-cache.ts). A server's disk orders its own spares. */
  private readonly reads = new ReadCache({
    notes: { list: d => this.notes.list(d), read: (d, c) => this.notes.read(d, c), write: (d, c, b) => this.notes.write(d, c, b), drop: (d, c) => this.notes.drop(d, c) },
    needed: async cid => !!this.isOwnBlock?.(cid) || await this.fs.exists(`/cached/${cid}`) || (await this.listingRoots(cid)).length > 0,
    remove: cid => this.blocks.delete(cid),
  });
  private get keepsReads(): boolean { return !this.blocks.lease; }

  /** Writes a block that counts for somebody. A full browser gives up what was only read first. */
  private async put(cid: string, data: Uint8Array, place?: 'small' | 'large', own?: boolean): Promise<void> {
    if (this.keepsReads) await this.reads.forget(cid);
    try { await this.blocks.write(cid, data, place, own); } catch (e) {
      if (!this.keepsReads || e instanceof BlockRefusedError) throw e;
      let why = e;
      if ((isDiskFull(e) && await this.giveWay?.()) || await this.reads.free(data.byteLength)) try { await this.blocks.write(cid, data, place, own); return; } catch (again) { why = again; }
      if (isDiskFull(why)) this.onDiskFull?.();
      throw why;
    }
  }

  /** Called when a block arrives via push (POST); StorageManager issues a receipt. */
  private blockPushHandler?: BlockPushHandler;

  constructor(options?: string | SmokeStoreOptions) {
    const o = typeof options === 'string' ? { hubUrl: options } : options ?? {};
    if (o.records && !o.blocks) throw new Error('SmokeStore: records given without blocks');
    this.hubUrl = o.hubUrl ?? SmokeStore.defaultHubUrl();
    this.records = o.records;
    this.filler = o.filler ?? (o.blocks ? undefined : new OpfsFiller());
    this.blocks = o.blocks ?? new BrowserBlocks({
      fs: () => this.fs as FileSystem.FileSystem, opfs: () => this.opfs, write: (p, d) => this.writes.write(p, d),
    });
    if (o.blocks) {
      o.blocks.onCustodyLost = (files) => this.reportLost(files);
      o.blocks.onBlocksGone = (cids) => {
        if (this.started) void this.lostWithBlocks(cids);
        else this.goneBeforeStart.push(...cids);
      };
    }
  }

  private reportLost(files: string[]): void {
    if (!files.length) return;
    if (this.lostListener) this.lostListener(files);
    else this.pendingLost.push(...files);
  }

  /**
   * A block gone takes with it every file this node lists as cached that reaches it: itself, and each root listing it.
   * Spares included: a lapsed file's records stay, so its bytes going must be told or the node keeps claiming them.
   */
  private async lostWithBlocks(cids: string[]): Promise<void> {
    try {
      const files = new Set<string>();
      for (const c of cids) {
        for (const r of [c, ...await this.listingRoots(c)]) if (await this.fs.exists(`/cached/${r}`)) files.add(r);
      }
      this.reportLost([...files]);
    } catch (e) {
      console.warn(`[SmokeStore] could not tell which files ${cids.length} lost block(s) belonged to: ${smokeErrStr(e)}`);
    }
  }

  /** A server's start: a CID filed as cached whose bytes are not here was lost before the loss was handled (a kill). */
  private async reportMissingCached(): Promise<void> {
    const missing: string[] = [];
    try {
      for (const c of await this.fs.readdir('/cached')) if (!(await this.blocks.has(c))) missing.push(c);
    } catch (e) {
      // An outage is not a loss: nothing is reported, the next start asks again.
      console.warn(`[SmokeStore] cached files not checked against the disk: ${smokeErrStr(e)}`);
      return;
    }
    if (missing.length) await this.lostWithBlocks(missing);
  }

  /** The page's own relay; off a page there is none to guess. */
  private static defaultHubUrl(): string | undefined {
    if (typeof window === 'undefined') return undefined;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/smoke-hub`;
  }

  async start(gsAdapter?: GossipSubAdapter): Promise<void> {
    if (this.started) return;
    if (!gsAdapter && !this.hubUrl) throw new Error('SmokeStore: no signalling hub given');

    const raw = gsAdapter ? new GossipSubHub(gsAdapter) : new RelayHub(this.hubUrl!);
    this.hub = withStorageChannel(raw as unknown as SignalHub, () => this.onStorageMessage);
    this.network = new Network({ hub: this.hub as never });
    this.fs = this.records ?? await FileSystem.open('neuronchain-smoke-blocks');
    await this.fs.mkdir('/blocks');
    await this.fs.mkdir('/cached');
    await this.fs.mkdir('/cached-meta');
    await this.fs.mkdir('/chunk-index');
    await this.fs.mkdir('/cache-groups');
    await this.fs.mkdir('/listed-by');
    for (const dir of NOTE_DIRS) await this.fs.mkdir(`/${dir}`);

    for (const cid of await this.fs.readdir('/going')) this.going.add(cid);

    await this.blocks.open();

    const timed = this.besideChecks = new TimedHolder(this.blocks), answerShelf = shelfAnswerer(this.blocks, Date.now, () => timed.quiet());
    const handle = createBlockHandler({
      fs: this.fs,
      opfs: this.opfs,
      blocks: this.blocks,
      shelf: async (q) => {
        const pass = await this.mayAskShelf?.(q);
        return pass && answerShelf(q, pass.human, pass.mine);
      },
      timed: (step, body) => answerTimed(step, body, timed, async q => this.mayAskTimed?.(q), async (raw) => {
        const asked = await this.onDayAsk?.(raw);
        return asked && timed.take(asked.who, async () => asked);
      }),
      line: async (raw) => this.onLineAsk?.(raw),
      slice: ref => this.slices.serve(ref),
      gone: (cid) => this.going.has(cid),
      onProviderProof: () => this.onProviderProof,
      onBlockPush: () => this.blockPushHandler,
      write: (p, d) => this.writes.write(p, d),
      failed: e => { if (this.keepsReads && isDiskFull(e)) this.onDiskFull?.(); },
    });
    this.network.Http.listen({ port: SMOKE_BLOCK_PORT }, async (req: Request) => {
      const res = await handle(req), path = new URL(req.url).pathname;
      if (res.ok && req.method === 'GET' && path.startsWith('/block/')) this.onServed?.(path.slice('/block/'.length));
      return res;
    });

    if (this.blocks.lease) await this.reportMissingCached();
    this.started = true;
    const early = this.goneBeforeStart.splice(0);
    if (early.length) await this.lostWithBlocks(early);
    console.log('[SmokeStore] Started, hub:', gsAdapter ? 'GossipSub' : this.hubUrl);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.network.dispose();
    this.fs.dispose();
    this.started = false;
  }

  isStarted(): boolean { return this.started; }

  async getSmokeHostname(): Promise<string | undefined> {
    try { return await this.network.Hub.address(); } catch { return undefined; }
  }

  /**
   * Every HTTP-over-WebRTC request to `peer`. A dial that keeps timing out
   * means smoke is holding a connection that will never open; drop it so the
   * next dial negotiates afresh (smoke/dial-health.ts).
   */
  private async peerFetch(peer: string, url: string, init?: RequestInit): Promise<Response> {
    const startedAt = Date.now();
    try {
      const res = await this.network.Http.fetch(url, init);
      this.dials.opened(peer);
      return res;
    } catch (e) {
      if (!isDialTimeout(e)) this.dials.opened(peer);   // it failed on an open channel
      else if (this.dials.timedOut(peer, startedAt, Date.now())) {
        console.warn(`[SmokeStore] no channel to ${peer.slice(0, 12)} opened in two dial windows — `
          + 'dropping that connection so the next dial negotiates afresh');
        this.network.WebRtc.terminate(peer).catch(() => { /* already gone */ });
      }
      throw e;
    }
  }

  /** Ask `peer` which provider accounts run there. Untrusted: ProvenProviders verifies it. */
  async askProviderProof(peer: string, nonce: string, timeoutMs = 8_000): Promise<unknown> {
    const ask = async (): Promise<unknown> => {
      const res = await this.peerFetch(peer, `http://${peer}:${SMOKE_BLOCK_PORT}/provider/${nonce}`);
      if (!res.ok || Number(res.headers.get('content-length') ?? 0) > 4096) { unread(res); return undefined; }
      const text = await res.text();
      return text.length > 4096 ? undefined : JSON.parse(text) as unknown;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([ask(), new Promise<undefined>(r => { timer = setTimeout(() => r(undefined), timeoutMs); })]);
    } finally { clearTimeout(timer); }
  }

  /**
   * Hand a storage message to the one peer it concerns, on the signalling
   * channel (smoke/storage-channel.ts, DECISIONS.md D8). True once handed to
   * the channel — not that it arrived: the sender's own loops (repair, the
   * receipt it waits for) are the retry, as they were for the gossip it replaced.
   */
  async sendStorageMessage(peer: string, kind: string, msg: unknown): Promise<boolean> {
    if (!this.started || !this.hub) return false;
    const data = storageSignal(kind, msg);
    if (!data) { console.warn(`[SmokeStore] ${kind} message past the size cap — not sent`); return false; }
    this.hub.send({ to: peer, data });
    return true;
  }

  addPeerFallback(addr: string): void {
    this.peerFallbacks.add(addr);
  }

  getAllPeerFallbacks(): string[] {
    return this.peerFallbacks.all();
  }

  /** Persist the list of chunk CIDs for a manifest so deleteBlock can clean up OPFS. */
  private async saveChunkIndex(metaCid: string, chunkCids: string[]): Promise<void> {
    const before = await this.reachedBy(metaCid);
    await this.writes.write(`/chunk-index/${metaCid}`,
      new TextEncoder().encode(JSON.stringify(chunkCids)));
    await this.relist(metaCid, before);
  }

  private async loadChunkIndex(metaCid: string): Promise<string[] | null> {
    try {
      if (!(await this.fs.exists(`/chunk-index/${metaCid}`))) return null;
      const bytes = await this.fs.read(`/chunk-index/${metaCid}`);
      return JSON.parse(new TextDecoder().decode(bytes)) as string[];
    } catch { return null; }
  }

  /**
   * Save the sub-CIDs that belong to a cached root CID (written by caching nodes
   * at cache time) — only CIDs held for `owner`, and filed under its name: what
   * one claimant lists is neither what another's line covers, nor may it take
   * the room of another's parts (D18). A delete of the root reaches them
   * (storage/cache-intake.ts → confirmCustody).
   */
  saveCacheGroup(rootCid: string, subCids: readonly string[], owner = '', instead = false): Promise<void> {
    return this.changeGroups(rootCid, g => { g.set(owner, [...new Set([...(instead ? [] : g.get(owner) ?? []), ...subCids])].slice(0, MAX_REQUEST_CIDS)); });
  }

  /** These are no longer part of what is held of `root` for `owner`: a holder in slices was given another number (storage/cache-intake.ts). */
  dropFromGroup(root: string, members: readonly string[], owner = ''): Promise<void> {
    const out = new Set(members);
    return this.changeGroups(root, g => { g.set(owner, (g.get(owner) ?? []).filter(c => !out.has(c))); });
  }

  private changeGroups(root: string, change: (groups: Map<string, string[]>) => void): Promise<void> {
    return this.changingClaims(`group-${root}`, async () => {
      const groups = await this.loadCacheGroups(root), before = await this.reachedBy(root), was = JSON.stringify([...groups]);
      change(groups);
      for (const [o, cids] of groups) if (cids.length === 0) groups.delete(o);
      // Of a claimant that was displaced it stays, or a delete of the root would not find those parts; not of any number of them.
      if (groups.size > MAX_CLAIMANTS_PER_CID + 1) {
        const set = await this.readClaims(root);
        for (const o of groups.keys()) if (groups.size > MAX_CLAIMANTS_PER_CID + 1 && o && !claimOf(set, o)) groups.delete(o);
      }
      if (JSON.stringify([...groups]) === was) return;
      if (groups.size === 0) await this.fs.delete(`/cache-groups/${root}`);
      else await this.writes.write(`/cache-groups/${root}`, new TextEncoder().encode(JSON.stringify(Object.fromEntries(groups))));
      await this.relist(root, before);
    });
  }

  // ── /listed-by: the reverse of cache groups and chunk indexes ─────────────
  // One file of identical bytes (same content and chunk CIDs) published twice
  // is two roots listing the same members; deleting one root must not reach a
  // member the other still lists. Each entry is removed with its root
  // (deleteHeld) or its member, so it is O(what the indexes list).

  /** What deleting this root would reach: its cache groups (of one claimant, if named) and chunk index, as filed. */
  private async reachedBy(root: string, owner?: string): Promise<string[]> {
    const groups = await this.loadCacheGroups(root), of = owner === undefined ? [...groups.values()] : [groups.get(owner) ?? [], groups.get('') ?? []];
    return [...new Set([...of.flat(), ...(await this.loadChunkIndex(root) ?? [])])];
  }

  private async listingRoots(member: string): Promise<string[]> {
    try {
      if (!(await this.fs.exists(`/listed-by/${member}`))) return [];
      const parsed = JSON.parse(new TextDecoder().decode(await this.fs.read(`/listed-by/${member}`))) as unknown;
      return Array.isArray(parsed) ? parsed.filter((r): r is string => typeof r === 'string') : [];
    } catch { return []; }
  }

  private async writeListingRoots(member: string, roots: string[]): Promise<void> {
    if (roots.length === 0) { try { await this.fs.delete(`/listed-by/${member}`); } catch { /* none */ } return; }
    await this.writes.write(`/listed-by/${member}`, new TextEncoder().encode(JSON.stringify(roots)));
  }

  /** After `root`'s indexes changed from `before`: file it under each member it now lists, and only those. */
  private async relist(root: string, before: readonly string[]): Promise<void> {
    const after = await this.reachedBy(root);
    const now = new Set(after);
    for (const m of before) {
      if (!now.has(m)) await this.writeListingRoots(m, (await this.listingRoots(m)).filter(r => r !== root));
    }
    for (const m of after) {
      const roots = await this.listingRoots(m);
      if (!roots.includes(root)) await this.writeListingRoots(m, [...roots, root]);
    }
  }

  /**
   * Does a root other than `root` still list `member` — another file of the
   * same bytes? Given `owner`, only a root that owner claims (or one held for
   * no recorded claimant — an own upload's chunk index) counts: another
   * claimant's file must not keep this owner's withdrawal from its own claim
   * on the member (D18). A member that was asked for as a file is one of its own.
   */
  async listedByAnotherRoot(member: string, root: string, owner?: string): Promise<boolean> {
    if (member !== root && (await this.getClaims(member))?.claims.some(c => c.file && (owner === undefined || c.uploaderPub === owner))) return true;
    for (const r of await this.listingRoots(member)) {
      if (r === root) continue;
      const set = owner === undefined ? undefined : await this.getClaims(r);
      if (set && !claimOf(set, owner!)) continue;
      if ((await this.reachedBy(r, set ? owner : undefined)).includes(member)) return true;
    }
    return false;
  }

  /** What is filed under a root, by claimant. */
  private async loadCacheGroups(rootCid: string): Promise<Map<string, string[]>> {
    try {
      if (!(await this.fs.exists(`/cache-groups/${rootCid}`))) return new Map();
      const raw = JSON.parse(new TextDecoder().decode(await this.fs.read(`/cache-groups/${rootCid}`))) as Record<string, string[]>;
      return new Map(Object.entries(raw).filter(([, cids]) => Array.isArray(cids)));
    } catch { return new Map(); }
  }

  /** Store raw bytes in the smoke FS. Returns the CID. */
  async store(data: Uint8Array): Promise<string> {
    this.assertStarted();
    const mb = (data.byteLength / 1_048_576).toFixed(2);
    console.log(`[SmokeStore] store: computing CID for ${mb} MB`);
    const t0 = performance.now();
    const cid = await computeCID(data);
    console.log(`[SmokeStore] store: CID=${cid.slice(0, 20)}… writing to IDB (${mb} MB)`);
    try {
      await this.put(cid, data, 'small', true);
      console.log(`[SmokeStore] store: IDB write done in ${(performance.now() - t0).toFixed(0)} ms`);
    } catch (err) {
      console.error(`[SmokeStore] store: IDB write FAILED for ${mb} MB block`, err);
      throw err;
    }
    await this.stays(cid);
    const now = Date.now();
    for (const [c, at] of this.stored) { if (now - at < STORED_LATELY_MS) break; this.stored.delete(c); }
    this.stored.delete(cid);
    this.stored.set(cid, now);
    return cid;
  }
  private readonly stored = new Map<string, number>();
  /** Stored by this app within the last hour: it may belong to a file that is not sent out yet. */
  storedLately(cid: string, now = Date.now()): boolean { return now - (this.stored.get(cid) ?? -Infinity) < STORED_LATELY_MS; }

  /**
   * Retrieve raw bytes by CID: smoke FS → OPFS → peer fetch (cache mesh, then
   * providers). Fetched blocks ≥ OPFS_WRITE_THRESHOLD go to OPFS. A read of
   * one object, reported to the read economy like any file read.
   */
  async retrieve(cidStr: string, timeoutMs = 600_000): Promise<Uint8Array> {
    const t0 = Date.now();
    const data = await this.readBlock(cidStr, { root: cidStr }, timeoutMs);
    this.noteFileRead(cidStr, t0, data.byteLength);
    return data;
  }

  /**
   * THE app read of one block: fetched with the file's known holders first, and
   * reported — served block, or failure — to the read observer. Every app read
   * path goes through here, so none can skip the economy (PROPOSALS D10).
   */
  private async readBlock(cid: string, ctx: ReadCtx, timeoutMs = 600_000): Promise<Uint8Array> {
    this.assertStarted();
    const obs = this.readObserver;
    const t0 = Date.now();
    const slices = ctx.part === undefined ? undefined : obs?.slicesOf?.(ctx.root);
    if (slices?.length && !await this.blocks.has(cid).catch(() => false)) {
      const made = await this.sliceReads.part(ctx.root, cid, ctx.part!, slices, timeoutMs);
      if (made) {
        await this.keepRead(cid, made.data);
        for (const s of made.from) observe(() => obs?.blockRead({ root: ctx.root, cid: s.cid, bytes: s.bytes, latencyMs: Date.now() - t0, servedBy: s.addr }));
        return made.data;
      }
    }
    let read: { data: Uint8Array; servedBy?: string };
    try {
      read = await this.retrieveWithSource(cid, timeoutMs, obs?.sourcesFor(ctx.root, cid), {
        ...(obs?.listedFor?.(ctx.root) ?? { addrs: [] }),
        failed: (addr) => observe(() => obs?.listedFailed?.(ctx.root, addr)),
      });
      const { servedBy } = read;
      if (servedBy) observe(() => obs?.listedServed?.(ctx.root, servedBy));
    } catch (err) {
      observe(() => obs?.readFailed(ctx.root));
      throw err;
    }
    observe(() => obs?.blockRead({
      root: ctx.root, cid, bytes: read.data.byteLength, latencyMs: Date.now() - t0, servedBy: read.servedBy,
    }));
    return read.data;
  }

  private readonly sliceReads = new SliceReads({
    list: (root, cid) => this.readBlock(cid, { root }, 60_000),
    fetch: async (addr, cid, size, signal) => {
      const ctl = new AbortController(), stop = () => ctl.abort();
      let timer = setTimeout(stop, SLICE_SILENT_MS);
      const more = () => { clearTimeout(timer); timer = setTimeout(stop, SLICE_SILENT_MS); };
      signal.addEventListener('abort', stop, { once: true });
      const silent = new Promise<never>((_, no) => { ctl.signal.addEventListener('abort', () => no(new Error(`peer ${addr.slice(0, 8)} is silent, or not wanted any more`)), { once: true }); });
      try {
        return await Promise.race([silent, (async () => {
          const resp = await this.peerFetch(addr, `http://${addr}:${SMOKE_BLOCK_PORT}/block/${cid}`, { headers: WHOLE_RANGE });
          if (!resp.ok || ctl.signal.aborted) { unread(resp); throw new Error(`peer ${addr.slice(0, 8)} returned ${resp.status}`); }
          const data = await readBody(resp, more, { signal: ctl.signal, max: size });
          if (data.byteLength !== size || !await verifyCID(cid, data)) throw new Error(`peer ${addr.slice(0, 8)} sent bytes that are not the slice`);
          return data;
        })()]);
      } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); }
    },
    make: partOfSlices, others: slicesOfSlices, isPart: verifyCID,
    failed: (root, addr) => observe(() => this.readObserver?.sliceFailed?.(root, addr)),
  });

  /** One read of a file — once per read, never per block, chunk or seek (demand counts reads). */
  private noteFileRead(root: string, startedAt: number, bytes: number): void {
    observe(() => this.readObserver?.fileRead(root, Date.now() - startedAt, bytes));
  }

  /**
   * The raw fetch, also returning which peer served THIS read (undefined = our
   * own disk) — per read, because concurrent reads would swap a shared field.
   * Reports nothing: app reads go through `readBlock`.
   */
  async retrieveWithSource(
    cidStr: string, timeoutMs = 600_000, priorityPeers?: string[],
    listed: ListedSources & { failed: (addr: string) => void } = { addrs: [], failed: () => {} },
  ): Promise<{ data: Uint8Array; servedBy?: string }> {
    this.assertStarted();
    const shortCid = cidStr.slice(0, 20);

    const t0Local = performance.now();
    const local = await this.localBlock(cidStr);
    if (local) {
      console.log(`[SmokeStore] retrieve: local hit for ${shortCid}…, ${(local.byteLength / 1_048_576).toFixed(2)} MB in ${(performance.now() - t0Local).toFixed(0)} ms`);
      return { data: local };   // served from our own disk — nobody to credit
    }

    const plan = planFetch(
      priorityPeers, this.peerFallbacks.all(), this.isProviderAddr, undefined, listed.addrs, listed.served);
    const { candidates, custody } = plan;
    console.log(`[SmokeStore] retrieve: ${shortCid}… not local — trying ${candidates.length} peer(s)`);
    if (candidates.length === 0) throw new Error(`Block not found locally and no peer fallbacks: ${shortCid}`);

    // Who actually served, for crediting: the FIRST verified response — the
    // one Promise.any resolves with; a later responder must not overwrite it.
    let servedBy: string | undefined;
    const t0 = performance.now();
    const source = this.blockSource(cidStr, 'retrieve', async (peer, data) => {
      this.peerFallbacks.touch(peer);
      servedBy ??= peer;
      const mb = (data.byteLength / 1_048_576).toFixed(2);
      console.log(`[SmokeStore] retrieve: received ${mb} MB from ${peer.slice(0, 12)} in ${(performance.now() - t0).toFixed(0)} ms`);
      await this.keepRead(cidStr, data);
    });

    const isListed = new Set([...listed.addrs, ...(listed.served ? [listed.served] : [])]);
    const reporting = <T>(peer: string, asked: Promise<T>): Promise<T> => {
      if (isListed.has(peer)) asked.catch(() => listed.failed(peer));
      return asked;
    };
    const data = await fetchInStages(plan, {
      probe: (peer) => reporting(peer, source.probe(peer)),
      whole: (peer, progress) => reporting(peer, source.whole(peer, progress)),
      tooSlow: (peer) => { if (isListed.has(peer)) listed.failed(peer); },
    }, timeoutMs, () =>
      console.log(`[SmokeStore] retrieve: ${shortCid}… mesh miss — falling back to ${custody.length} provider(s)`));
    return { data, servedBy };
  }

  /**
   * One block as fetchInStages reads it: a probe of the first bytes, then the
   * whole block. Content addressing is the only integrity check a peer cannot
   * fake: bytes that do not hash to the CID never reach `accept`.
   */
  private blockSource(
    cid: string, what: string, accept: (peer: string, data: Uint8Array) => Promise<void> = async () => {}, of?: SliceRef,
    /** Who makes it, and how often it may be asked again when busy; `over` once the read is. */
    storer?: { addr: string; patience: { left: number }; over: boolean },
  ): BlockSource<Uint8Array> {
    const short = `${cid.slice(0, 20)}…`;
    const checked = async (peer: string, data: Uint8Array): Promise<Uint8Array> => {
      if (!await verifyCID(cid, data)) {
        console.warn(`[SmokeStore] ${what}: ${peer.slice(0, 12)} sent bytes that do not match ${short}`);
        throw new Error(`peer ${peer.slice(0, 8)} sent bytes that do not match the CID`);
      }
      await accept(peer, data);
      return data;
    };
    const ask = async (peer: string, init?: RequestInit): Promise<Response> => {
      let resp: Response;
      try { resp = await this.peerFetch(peer, `http://${peer}:${SMOKE_BLOCK_PORT}/block/${cid}${of ? sliceQuery(of) : ''}`, init); }
      catch (e) { throw new Error(`peer ${peer.slice(0, 8)}: ${smokeErrStr(e)}`); }
      // A storer makes slices for so many at a time (slice-source.ts): without asking again, the rest of fifty would wait for its next round, minutes later.
      if (resp.status === 503 && storer?.addr === peer && !storer.over && storer.patience.left > 0) {
        storer.patience.left--;
        unread(resp);
        await new Promise(r => setTimeout(r, BUSY_WAIT_MS * (0.5 + Math.random())));
        if (storer.over) throw new Error(`peer ${peer.slice(0, 8)}: not wanted any more`);
        return ask(peer, init);
      }
      if (!resp.ok && !isEmptyBlock(resp)) { unread(resp); throw new Error(`peer ${peer.slice(0, 8)} returned ${resp.status}`); }
      return resp;
    };
    return {
      probe: async (peer) => {
        const resp = await ask(peer, { headers: { Range: `bytes=0-${PROBE_BYTES - 1}` } });
        if (isEmptyBlock(resp)) { unread(resp); return checked(peer, new Uint8Array(0)); }
        const total = Number(/\/(\d+)$/.exec(resp.headers.get('content-range') ?? '')?.[1] ?? NaN);
        // Drained even when the block is larger: an unread body stays queued on the shared channel.
        const head = await readBody(resp);
        // 200 = Range not honoured: that was the whole block.
        return resp.status === 200 || total <= head.byteLength ? checked(peer, head) : undefined;
      },
      whole: async (peer, progress) => {
        console.log(`[SmokeStore] ${what}: fetching ${short} from ${peer.slice(0, 12)}`);
        const resp = await ask(peer, { headers: WHOLE_RANGE });
        if (isEmptyBlock(resp)) { unread(resp); return checked(peer, new Uint8Array(0)); }
        if (!resp.body) throw new Error(`peer ${peer.slice(0, 8)} sent no body`);
        return checked(peer, await readBody(resp, progress));
      },
    };
  }

  /**
   * Keeps bytes a read fetched. A disk that has no room for them is logged: the verified bytes are still the answer,
   * and the peer that served them did nothing wrong. Only `cache()`, which takes custody, must fail.
   */
  private async keepRead(cid: string, data: Uint8Array): Promise<void> {
    try {
      // An own file read back is no mere copy: its holders may be going.
      if (!this.keepsReads || this.isOwnBlock?.(cid)) { await this.blocks.write(cid, data); return; }
      if (await this.blocks.has(cid) || !await this.reads.keep(cid, data.byteLength)) return;
      try { await this.blocks.write(cid, data); } catch (e) {
        await this.reads.forget(cid);
        if (!await this.reads.free(data.byteLength) || !await this.reads.keep(cid, data.byteLength)) throw e;
        await this.blocks.write(cid, data);
      }
    } catch (e) {
      if (this.keepsReads) await this.reads.forget(cid).catch(() => {});
      console.warn(`[SmokeStore] ${cid.slice(0, 20)}… read, but not kept here: ${smokeErrStr(e)}`);
    }
  }

  async verifyBlockIntegrity(cidStr: string, data: Uint8Array): Promise<boolean> {
    return verifyCID(cidStr, data);
  }

  async storeEncrypted(data: Uint8Array, keys: KeyPair): Promise<string> {
    const mb = (data.byteLength / 1_048_576).toFixed(2);
    console.log(`[SmokeStore] storeEncrypted: encrypting ${mb} MB`);
    const t0 = performance.now();
    const aesKey = await deriveContentKey(keys);
    const encrypted = await encryptBytes(data, aesKey);
    console.log(`[SmokeStore] storeEncrypted: AES-256-GCM done in ${(performance.now() - t0).toFixed(0)} ms`);
    return this.store(encrypted);
  }

  async retrieveDecrypted(cidStr: string, keys: KeyPair, timeoutMs: number = 600_000): Promise<Uint8Array | undefined> {
    const t0 = Date.now();
    const data = await this.readDecrypted(cidStr, keys, timeoutMs, { root: cidStr });
    if (data) this.noteFileRead(cidStr, t0, data.byteLength);
    return data;
  }

  private async readDecrypted(cid: string, keys: KeyPair, timeoutMs: number, ctx: ReadCtx): Promise<Uint8Array | undefined> {
    try {
      const encrypted = await this.readBlock(cid, ctx, timeoutMs);
      const aesKey = await deriveContentKey(keys);
      return decryptBytes(encrypted, aesKey);
    } catch { return undefined; }
  }

  async storeText(text: string, keys: KeyPair): Promise<string> {
    return this.storeEncrypted(new TextEncoder().encode(text), keys);
  }

  async retrieveText(cidStr: string, keys: KeyPair, timeoutMs?: number): Promise<string | undefined> {
    const bytes = await this.retrieveDecrypted(cidStr, keys, timeoutMs);
    return bytes ? new TextDecoder().decode(bytes) : undefined;
  }

  async storeJSON(data: unknown, keys: KeyPair): Promise<string> {
    return this.storeText(JSON.stringify(data), keys);
  }

  async retrieveJSON<T>(cidStr: string, keys: KeyPair, timeoutMs?: number): Promise<T | undefined> {
    const text = await this.retrieveText(cidStr, keys, timeoutMs);
    if (!text) return undefined;
    try { return JSON.parse(text) as T; } catch { return undefined; }
  }

  /**
   * A file's manifest: encrypted under `keys` first, then plain JSON. Its blocks
   * report as reads of the file; the caller decides whether the whole was one.
   */
  private async readManifest(metaCid: string, keys: KeyPair | undefined, timeoutMs = 600_000): Promise<FullMeta | undefined> {
    let bytes: Uint8Array;
    try { bytes = await this.readBlock(metaCid, { root: metaCid }, timeoutMs); } catch { return undefined; }
    const plain = keys ? await decryptBytes(bytes, await deriveContentKey(keys)) : undefined;
    return tryDecodeFileManifest(plain ?? bytes);
  }

  /** The one content block of a small private file. */
  private async storePrivate(data: Uint8Array, keys: KeyPair): Promise<{ cid: string; pieces: string }> {
    const stored = await encryptBytes(data, await deriveContentKey(keys));
    return { cid: await this.store(stored), pieces: await piecesRootOf(stored) };
  }

  /**
   * Split data into STREAM_CHUNK_SIZE chunks, optionally encrypt each, store to OPFS.
   * Returns the StreamChunk list for inclusion in the manifest.
   */
  private async storeChunks(
    data: Uint8Array,
    aesKey?: CryptoKey,
  ): Promise<StreamChunk[]> {
    const chunks: StreamChunk[] = [];
    const slices = splitChunks(data);
    for (let idx = 0; idx < slices.length; idx++) {
      const slice = slices[idx];
      const stored = aesKey ? await encryptBytes(slice, aesKey) : slice;
      const cid = await computeCID(stored);
      await this.put(cid, stored, 'large', true);
      await this.stays(cid);
      chunks.push({ cid, size: stored.byteLength, pieces: await piecesRootOf(stored) });
      console.log(`[SmokeStore] storeChunks: chunk ${idx} CID=${cid.slice(0, 16)}… (${(stored.byteLength / 1_048_576).toFixed(2)} MB)`);
    }
    return chunks;
  }

  async storeWithMeta(
    data: Uint8Array,
    meta: Omit<ContentMeta, 'size' | 'encrypted' | 'timestamp'>,
    keys: KeyPair,
  ): Promise<{ cid: string; meta: FullMeta }> {
    const mb = (data.byteLength / 1_048_576).toFixed(2);
    console.log(`[SmokeStore] storeWithMeta: "${meta.name ?? 'unnamed'}" ${mb} MB (${meta.mimeType}) — private`);
    const t0 = performance.now();

    if (isChunked(data.byteLength)) {
      console.log(`[SmokeStore] storeWithMeta: large file — using OPFS chunked path`);
      const aesKey = await deriveContentKey(keys);
      const chunks = await this.storeChunks(data, aesKey);
      const fullMeta: ContentMeta & { streamChunks: StreamChunk[] } = {
        ...meta, size: data.byteLength, encrypted: true, timestamp: Date.now(), streamChunks: chunks,
      };
      // Manifest encrypted; the chunk index for deleteBlock is not (CIDs aren't sensitive).
      const metaCid = await this.storeEncrypted(encodeFileManifest(fullMeta), keys);
      await this.saveChunkIndex(metaCid, chunks.map(c => c.cid));
      console.log(`[SmokeStore] storeWithMeta: done in ${(performance.now() - t0).toFixed(0)} ms — ${chunks.length} chunks, metaCid=${metaCid.slice(0, 20)}…`);
      return { cid: metaCid, meta: fullMeta };
    }

    const { cid: contentCid, pieces: contentPieces } = await this.storePrivate(data, keys);
    const fullMeta: FullMeta = {
      ...meta, size: data.byteLength, encrypted: true, timestamp: Date.now(), contentCid, contentPieces,
    };
    const metaCid = await this.storeEncrypted(encodeFileManifest(fullMeta), keys);
    console.log(`[SmokeStore] storeWithMeta: done in ${(performance.now() - t0).toFixed(0)} ms — metaCid=${metaCid.slice(0, 20)}… contentCid=${contentCid.slice(0, 20)}…`);
    return { cid: metaCid, meta: fullMeta };
  }

  async retrieveWithMeta(
    metaCid: string,
    keys: KeyPair,
  ): Promise<{ data: Uint8Array; meta: FullMeta } | undefined> {
    const t0 = Date.now();
    const ctx = { root: metaCid };
    const plainMeta = await this.readDecrypted(metaCid, keys, 600_000, ctx);
    let meta: FullMeta | undefined;
    try { meta = plainMeta ? decodeFileManifest(plainMeta) : undefined; } catch { return undefined; }
    if (!meta) return undefined;

    if (meta.streamChunks?.length) {
      // Assembles in RAM — use retrieveStream for true streaming.
      const aesKey = await deriveContentKey(keys);
      const parts: Uint8Array[] = [];
      for (const [part, chunk] of meta.streamChunks.entries()) {
        const raw = await this.localBlock(chunk.cid) ?? await this.readBlock(chunk.cid, { ...ctx, part });
        const plain = await decryptBytes(raw, aesKey);
        if (!plain) return undefined;
        parts.push(plain);
      }
      const data = concatBytes(parts);
      this.noteFileRead(metaCid, t0, data.byteLength);
      return { data, meta };
    }

    if (!meta.contentCid) return undefined;
    const data = await this.readDecrypted(meta.contentCid, keys, 600_000, { ...ctx, part: 0 });
    if (!data) return undefined;
    this.noteFileRead(metaCid, t0, data.byteLength);
    return { data, meta };
  }

  async storeWithMetaPublic(
    data: Uint8Array,
    meta: Omit<ContentMeta, 'size' | 'encrypted' | 'timestamp'>,
  ): Promise<{ cid: string; meta: FullMeta }> {
    const mb = (data.byteLength / 1_048_576).toFixed(2);
    console.log(`[SmokeStore] storeWithMetaPublic: "${meta.name ?? 'unnamed'}" ${mb} MB (${meta.mimeType}) — public`);
    const t0 = performance.now();

    if (isChunked(data.byteLength)) {
      console.log(`[SmokeStore] storeWithMetaPublic: large file — using OPFS chunked path`);
      const chunks = await this.storeChunks(data);
      const fullMeta: ContentMeta & { streamChunks: StreamChunk[] } = {
        ...meta, size: data.byteLength, encrypted: false, timestamp: Date.now(), streamChunks: chunks,
      };
      const metaCid = await this.store(encodeFileManifest(fullMeta));
      await this.saveChunkIndex(metaCid, chunks.map(c => c.cid));
      console.log(`[SmokeStore] storeWithMetaPublic: done in ${(performance.now() - t0).toFixed(0)} ms — ${chunks.length} chunks, metaCid=${metaCid.slice(0, 20)}…`);
      return { cid: metaCid, meta: fullMeta };
    }

    const contentCid = await this.store(data);
    const fullMeta: FullMeta = {
      ...meta, size: data.byteLength, encrypted: false, timestamp: Date.now(), contentCid, contentPieces: await piecesRootOf(data),
    };
    const metaCid = await this.store(encodeFileManifest(fullMeta));
    console.log(`[SmokeStore] storeWithMetaPublic: done in ${(performance.now() - t0).toFixed(0)} ms — metaCid=${metaCid.slice(0, 20)}… contentCid=${contentCid.slice(0, 20)}…`);
    return { cid: metaCid, meta: fullMeta };
  }

  async retrieveWithMetaPublic(
    metaCid: string,
  ): Promise<{ data: Uint8Array; meta: FullMeta } | undefined> {
    const t0 = Date.now();
    const ctx = { root: metaCid };
    try {
      const metaBytes = await this.readBlock(metaCid, ctx);
      const meta = decodeFileManifest(metaBytes);

      if (meta.streamChunks?.length) {
        const parts: Uint8Array[] = [];
        for (const [part, chunk] of meta.streamChunks.entries()) {
          parts.push(await this.localBlock(chunk.cid) ?? await this.readBlock(chunk.cid, { ...ctx, part }));
        }
        const data = concatBytes(parts);
        this.noteFileRead(metaCid, t0, data.byteLength);
        return { data, meta };
      }

      if (!meta.contentCid) return undefined;
      const data = await this.readBlock(meta.contentCid, { ...ctx, part: 0 }, 600_000);
      this.noteFileRead(metaCid, t0, data.byteLength);
      return { data, meta };
    } catch { return undefined; }
  }

  async retrieveAuto(
    metaCid: string,
    keys?: KeyPair,
  ): Promise<{ data: Uint8Array; meta: FullMeta; wasEncrypted: boolean } | undefined> {
    if (keys) {
      const encrypted = await this.retrieveWithMeta(metaCid, keys);
      if (encrypted) return { ...encrypted, wasEncrypted: true };
    }
    const pub = await this.retrieveWithMetaPublic(metaCid);
    if (pub) return { ...pub, wasEncrypted: false };
    return undefined;
  }

  /**
   * Fetch the manifest, then report whether the content (first chunk, for a
   * stream) is held LOCALLY. `isStream` ⇔ the OPFS chunked path.
   *
   * `timeoutMs` is 20 s, not `retrieve`'s 10 min: this is the UI's pre-download
   * check, and repair is triggered by its failure, so an unbounded wait also
   * stalled re-placement of missing content.
   */
  async checkAvailability(
    metaCid: string,
    keys?: KeyPair,
    timeoutMs = 20_000,
  ): Promise<{
    available: boolean;
    isStream: boolean;
    meta?: FullMeta;
  }> {
    this.assertStarted();
    // A probe, not a read: its manifest bytes earn and its failure repairs, but
    // it is no demand — the read that follows is.
    const meta = await this.readManifest(metaCid, keys, timeoutMs);
    if (!meta) return { available: false, isStream: false };

    const isStream = Array.isArray(meta.streamChunks) && meta.streamChunks.length > 0;

    if (isStream) {
      const firstCid = meta.streamChunks![0].cid;
      const available = await this.blocks.has(firstCid);
      return { available, isStream: true, meta };
    }

    const contentCid = meta.contentCid;
    if (!contentCid) return { available: false, isStream: false, meta };
    const available = await this.blocks.has(contentCid);
    return { available, isStream: false, meta };
  }

  /**
   * A pull-based stream of decrypted (or raw) chunks, each read from OPFS or a
   * peer on demand so the file is never fully in RAM, plus its manifest.
   * Undefined if the manifest cannot be read.
   */
  async retrieveStream(
    metaCid: string,
    keys?: KeyPair,
  ): Promise<{
    stream: ReadableStream<Uint8Array>;
    meta: FullMeta;
  } | undefined> {
    this.assertStarted();
    const t0 = Date.now();
    const meta = await this.readManifest(metaCid, keys);
    if (!meta) return undefined;
    const ctx = { root: metaCid };
    // Demand once per stream, when its first content arrives — not per chunk
    // pulled; its size is the bytes that service time covered.
    let noted = false;
    const noteOnce = (bytes: number) => { if (!noted) { noted = true; this.noteFileRead(metaCid, t0, bytes); } };

    if (!meta.streamChunks?.length) {
      // Small file — a single-chunk stream, for a uniform API.
      const smallMeta = meta;
      const store = this;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            let data: Uint8Array | undefined;
            if (smallMeta.encrypted && keys) {
              data = await store.readDecrypted(smallMeta.contentCid!, keys, 600_000, { ...ctx, part: 0 });
            } else if (smallMeta.contentCid) {
              data = await store.readBlock(smallMeta.contentCid, { ...ctx, part: 0 });
            }
            if (!data) throw new Error('The content could not be read');   // an empty stream would pass for an empty file
            noteOnce(data.byteLength);
            controller.enqueue(data);
            controller.close();
          } catch (e) { controller.error(e); }
        },
      });
      return { stream, meta };
    }

    const chunks = meta.streamChunks;
    const aesKey = keys && meta.encrypted ? await deriveContentKey(keys) : undefined;
    let chunkIdx = 0;
    const store = this;

    // Pull-based: one chunk in memory at a time, each reported as it is read.
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (chunkIdx >= chunks.length) { controller.close(); return; }
        const part = chunkIdx++, chunk = chunks[part];
        try {
          const raw = await store.localBlock(chunk.cid) ?? await store.readBlock(chunk.cid, { ...ctx, part });
          if (aesKey) {
            const plain = await decryptBytes(raw, aesKey);
            if (!plain) { controller.error(new Error(`Chunk ${chunkIdx} decryption failed`)); return; }
            noteOnce(plain.byteLength);
            controller.enqueue(plain);
          } else {
            noteOnce(raw.byteLength);
            controller.enqueue(raw);
          }
        } catch (e) { controller.error(e); }
      },
    });

    return { stream, meta };
  }

  /**
   * Plaintext bytes [start, end] (inclusive) of a large file, for the streaming
   * Service Worker's Range requests — only the overlapping chunk(s) are read.
   */
  async getChunkBytes(
    metaCid: string,
    start: number,
    end: number,
    keys?: KeyPair,
  ): Promise<Uint8Array | undefined> {
    this.assertStarted();
    const t0 = Date.now();
    const meta = await this.readManifest(metaCid, keys);
    if (!meta?.streamChunks?.length) return undefined;
    const ctx = { root: metaCid };

    const chunks = meta.streamChunks;
    const aesKey = keys && meta.encrypted ? await deriveContentKey(keys) : undefined;
    const parts: Uint8Array[] = [];

    for (const { index, plainOffset } of chunksForRange(meta.size, chunks.length, start, end)) {
      const chunk = chunks[index];
      const raw = await this.localBlock(chunk.cid) ?? await this.readBlock(chunk.cid, { ...ctx, part: index });
      const plain = aesKey ? await decryptBytes(raw, aesKey) : raw;
      if (!plain) throw new Error(`Decryption failed for chunk ${chunk.cid}`);
      parts.push(sliceChunk(plain, plainOffset, start, end));
    }

    // A player asks for byte 0 once per playback; every later range is a seek
    // within the same read, so only the first counts as demand.
    const out = parts.length === 1 ? parts[0] : concatBytes(parts);
    if (start === 0) this.noteFileRead(metaCid, t0, out.byteLength);
    return out;
  }

  /** `of`: where a slice is from, for a storer that makes it when it is fetched (slice-source.ts), or for this device to make it of others. */
  async cache(cidStr: string, timeoutMs = 600_000, peerHostname?: string, owner?: CachedOwner, extraFallbacks?: string[], of?: TakenSlice): Promise<void> {
    this.assertStarted();

    if (this.keepsReads) await this.reads.forget(cidStr);   // before the look: it may be on its way out
    if (!(await this.blocks.has(cidStr))) {
      // Only the uploader address and confirmed-provider fallbacks — the untargeted
      // peerFallbacks set mostly 404s or times out for any given CID.
      const extra = (extraFallbacks ?? []).filter(p => p !== peerHostname);
      const candidates = peerHostname
        ? [peerHostname, ...extra]
        : extra;

      if (candidates.length === 0 && !of?.from) {
        throw new Error(`Block not found locally and no peer address available: ${cidStr.slice(0, 16)}`);
      }

      const storer = of && peerHostname ? { addr: peerHostname, patience: of.patience ?? { left: BUSY_TRIES }, over: false } : undefined;
      let data: Uint8Array;
      try {
        data = of?.from ? await this.sliceReads.slice(of.from.root, cidStr, of, of.from.at, timeoutMs)
          : await fetchInStages({ mesh: [], custody: candidates }, this.blockSource(cidStr, 'cache', undefined, of, storer), timeoutMs, () => {});
      } finally { if (storer) storer.over = true; }
      if (storer && storer.patience.left > 0) storer.patience.left = BUSY_TRIES;
      await this.put(cidStr, data);
    }

    await this.markCached(cidStr);
    if (owner) await this.recordOwner(cidStr, owner);
  }

  /** Who a held CID is held for — its claimant set (storage/claims.ts), or null when none was recorded. */
  async getClaims(cidStr: string): Promise<ClaimSet | null> {
    this.assertStarted();
    return this.readClaims(cidStr).catch(() => null);
  }

  /** The same, but a store that does not answer throws: it is not "held for nobody". */
  async readClaims(cidStr: string): Promise<ClaimSet | null> {
    if (!(await this.fs.exists(`/cached-meta/${cidStr}`))) return null;
    return parseClaimSet(JSON.parse(new TextDecoder().decode(await this.fs.read(`/cached-meta/${cidStr}`))));
  }

  /**
   * Add `owner` to the CID's claimant set (claims.ts → admitClaim: capped; the
   * same owner's newer publish raises its time). Returns how it went — 'full'
   * means the copy is not held for this owner.
   */
  recordOwner(cid: string, owner: CachedOwner): Promise<AdmitOutcome> {
    this.assertStarted();
    return this.changingClaims(cid, () => this.admitOwner(cid, owner));
  }

  /** One change to a CID's claims at a time: each reads the set and writes it back. */
  private readonly claimChanges = new Map<string, Promise<unknown>>();
  private async changingClaims<T>(cid: string, change: () => Promise<T>): Promise<T> {
    const mine = (this.claimChanges.get(cid) ?? Promise.resolve()).then(change, change);
    this.claimChanges.set(cid, mine);
    try { return await mine; } finally { if (this.claimChanges.get(cid) === mine) this.claimChanges.delete(cid); }
  }

  private async admitOwner(cid: string, owner: CachedOwner): Promise<AdmitOutcome> {
    const r = admitClaim(await this.getClaims(cid), owner);
    if (r.outcome === 'kept' || r.outcome === 'full') return r.outcome;
    await this.writes.write(`/cached-meta/${cid}`, new TextEncoder().encode(JSON.stringify(r.set)));
    if (r.displaced) {
      console.warn(`[SmokeStore] ${cid.slice(0, 16)}…: claimant set full — attested ${owner.uploaderPub.slice(0, 12)}… `
        + `displaced unattested ${r.displaced.slice(0, 12)}…; the copy is pinned (no withdrawal deletes it) (DECISIONS.md D18)`);
    }
    return r.outcome;
  }

  /** Keep `list` as its owner's newest for the file (claims.ts → withList); false when it is not. The caller has verified it. */
  recordList(list: HolderList): Promise<boolean> {
    this.assertStarted();
    return this.changingClaims(list.cid, async () => {
      const set = withList(await this.readClaims(list.cid), list);
      if (set) await this.writes.write(`/cached-meta/${list.cid}`, new TextEncoder().encode(JSON.stringify(set)));
      return !!set;
    });
  }

  /**
   * What is being taken in of a file for an owner, written down before it comes: a file that never came whole has no group, and its parts would be found by nobody who wants
   * them gone. Not what is held for the owner already: that may be a file of its own. Returns what it wrote; throws on a name no file can have. Ends with {@link tookIn}.
   */
  async taking(root: string, owner: string, cids: readonly string[]): Promise<string[]> {
    if (![root, ...cids].every(c => /^[a-zA-Z0-9]{1,128}$/.test(c))) throw new Error('names what is no address of a file');
    const named = new Set(await this.takenFor(root, owner));
    for (const c of cids) if (c !== root && !claimOf(await this.getClaims(c), owner)) named.add(c);
    if (named.size > 0) await this.noteTaken(root, owner, [...named]);
    return [...named];
  }
  private noteTaken(root: string, owner: string, cids: readonly string[]): Promise<void> {
    return this.notes.write('taking', `${root}-${owner}`, new TextEncoder().encode(JSON.stringify(cids)));
  }
  private async takenFor(root: string, owner: string): Promise<string[]> {
    try {
      const cids: unknown = JSON.parse(new TextDecoder().decode(await this.notes.read('taking', `${root}-${owner}`)));
      return Array.isArray(cids) ? cids.filter((c): c is string => typeof c === 'string') : [];
    } catch { return []; }
  }
  /**
   * It is over. Whole, its parts are filed (storage/cache-intake.ts → confirmCustody). Short, what came stays written down until the rest comes, for what is filed is what the
   * owner's line covers (line-book.ts). Everything else goes, so no note outlives its root. `noted`: what {@link taking} wrote, for a withdrawal or a refusal in between took the note away.
   */
  async tookIn(root: string, owner: string, cids: readonly string[], whole: boolean, keep: (cid: string) => boolean, noted: readonly string[] = []): Promise<void> {
    const here: string[] = [], waits: string[] = [], asked = new Set(cids);
    for (const c of new Set([...noted, ...await this.takenFor(root, owner)])) if (claimOf(await this.getClaims(c), owner) && !await this.listedByAnotherRoot(c, root, owner)) here.push(c);
    // A withdrawal may have come while it was being filed: a group without a root would protect its members from every other one.
    const mine = !!claimOf(await this.readClaims(root), owner), filed = new Set((await this.loadCacheGroups(root)).get(owner));
    if (!mine && filed.size > 0) await this.dropFromGroup(root, [...filed], owner);
    for (const c of here) {
      if (keep(c) || (mine && (filed.has(c) || (whole && asked.has(c))))) continue;
      if (mine && asked.has(c)) waits.push(c);
      else if (await this.releaseClaim(c, owner)) await this.deleteHeld(c);
    }
    if (waits.length > 0) await this.noteTaken(root, owner, waits); else await this.notes.drop('taking', `${root}-${owner}`);
  }
  /** What is written down so: of one file, or all there is. */
  async takings(of?: string): Promise<Array<{ root: string; owner: string; cids: string[] }>> {
    const out: Array<{ root: string; owner: string; cids: string[] }> = [];
    for (const name of await this.notes.list('taking')) {
      const [root = '', owner = ''] = name.split('-');
      if (of === undefined || root === of) out.push({ root, owner, cids: await this.takenFor(root, owner) });
    }
    return out;
  }
  /** The blocks a public file's own description names, when that is here; a file that was only opened is filed nowhere else. */
  async namedBy(root: string): Promise<string[]> {
    const raw = await this.blocks.read(root).catch(() => null), parsed = raw && tryDecodeFileManifest(raw);
    return parsed ? manifestSubCids(parsed as unknown as Record<string, unknown>) : [];
  }

  /** The other blocks filed under this root here: a copy's groups, or what one claimant has of it; or an own file's chunks. */
  partsOf(root: string, owner?: string): Promise<string[]> {
    this.assertStarted();
    return this.reachedBy(root, owner);
  }

  /**
   * A verified withdrawal by `owner`: remove only its claim. True when that
   * empties the set (and it was never pinned) — the bytes are the caller's to
   * delete then, and only then. The record goes here, or a list arriving before
   * the bytes went would write the withdrawn claim back.
   */
  releaseClaim(cid: string, owner: string): Promise<boolean> {
    this.assertStarted();
    return this.changingClaims(cid, async () => {
      const r = withdrawClaim(await this.getClaims(cid), owner);
      if (r.removed && !r.bytesGo) await this.writes.write(`/cached-meta/${cid}`, new TextEncoder().encode(JSON.stringify(r.set)));
      if (r.bytesGo) await this.fs.delete(`/cached-meta/${cid}`).catch(() => { /* already gone */ });
      if (r.removed) {
        await this.notes.drop('taking', `${cid}-${owner}`);
        const filed = (await this.loadCacheGroups(cid)).get(owner);
        if (filed) await this.dropFromGroup(cid, filed, owner);
      }
      // The same bytes in a file this app is just sending out: its only copy.
      return r.bytesGo && !this.storedLately(cid);
    });
  }

  /** Register who admits, and is told of, blocks pushed (POST). With none, pushes are refused. */
  setBlockPushHandler(handler: BlockPushHandler): void {
    this.blockPushHandler = handler;
  }

  /** Write the /cached/ marker after a push-receive, without fetching. Records no owner (see CachedOwner). */
  async markCached(cid: string): Promise<void> {
    this.assertStarted();
    await this.writes.write(`/cached/${cid}`, new Uint8Array(0));
    if (this.keepsReads) await this.reads.forget(cid);
    await this.stays(cid);
  }

  /** Are a block's bytes here (smoke FS or OPFS)? Reads none of them. Not one that was deleted and only waits for the day's end. */
  async hasLocalBlock(cid: string): Promise<boolean> {
    this.assertStarted();
    return !this.going.has(cid) && this.blocks.has(cid);
  }

  /** For a read that can go to the network instead: a local store that fails is a miss. */
  private localBlock(cid: string): Promise<Uint8Array | null> {
    if (this.keepsReads) this.reads.used(cid);
    return this.blocks.read(cid).catch((e) => {
      console.warn(`[SmokeStore] ${cid.slice(0, 16)}… could not be read here: ${smokeErrStr(e)}`);
      return null;
    });
  }

  /** Read a block from local storage only (smoke FS + OPFS); null if absent, throws when that cannot be said. */
  async getBlock(cid: string): Promise<Uint8Array | null> {
    this.assertStarted();
    return this.blocks.read(cid);
  }

  /** Push a block to a peer's smoke HTTP server over outbound WebRTC. */
  async pushBlock(peerSmokeAddr: string, cid: string, data: Uint8Array, timeoutMs = 60_000): Promise<void> {
    this.assertStarted();
    const url = `http://${peerSmokeAddr}:${SMOKE_BLOCK_PORT}/block/${cid}`;
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`push timeout after ${timeoutMs}ms`)), timeoutMs));
    const push = async (): Promise<void> => {
      let resp: Response;
      try {
        // A Uint8Array: smoke's fetch sends string, Uint8Array or stream bodies
        // and throws "Unknown body type" on an ArrayBuffer — after the headers,
        // so the peer waited for a body that never came and every push timed out.
        resp = await this.peerFetch(peerSmokeAddr, url, { method: 'POST', body: new Uint8Array(data) });
      } catch (e) {
        throw new Error(`push ${peerSmokeAddr.slice(0, 8)}: ${smokeErrStr(e)}`);
      }
      unread(resp);
      if (!resp.ok) throw new Error(`push ${peerSmokeAddr.slice(0, 8)} returned ${resp.status}`);
    };
    await Promise.race([push(), timeout]);
  }

  async fetchBlockFromProvider(smokeAddr: string, cidStr: string, timeoutMs = 8_000): Promise<Uint8Array> {
    this.assertStarted();
    const url = `http://${smokeAddr}:${SMOKE_BLOCK_PORT}/block/${cidStr}`;
    return within(timeoutMs, 'spot-check', async (signal) => {
      let resp: Response;
      try { resp = await this.peerFetch(smokeAddr, url, { headers: WHOLE_RANGE }); }
      catch (e) { throw new Error(`spot-check peer ${smokeAddr.slice(0, 8)}: ${smokeErrStr(e)}`); }
      if (isEmptyBlock(resp)) { unread(resp); return new Uint8Array(0); }
      if (!resp.ok) { unread(resp); throw new (resp.status === 404 ? PeerRefusal : Error)(`spot-check peer ${smokeAddr.slice(0, 8)} returned ${resp.status}`); }
      return readBody(resp, undefined, { signal });
    });
  }

  /** One question about up to SHELF_LINES blocks (smoke/shelf.ts): a word for each. Throws on no answer, "busy", or one of another length. */
  async askShelf(smokeAddr: string, q: ShelfQuestion, timeoutMs = SHELF_WAIT_MS): Promise<string[]> {
    this.assertStarted();
    return within(timeoutMs, 'shelf question', async (signal) => {
      const resp = await this.peerFetch(smokeAddr, `http://${smokeAddr}:${SMOKE_BLOCK_PORT}/shelf`,
        { method: 'POST', body: new TextEncoder().encode(JSON.stringify(q)) });
      if (!resp.ok) { unread(resp); throw new PeerBusy(`peer ${smokeAddr.slice(0, 8)} returned ${resp.status}`); }
      const words = shelfWords(await readBody(resp, undefined, { signal, max: q.blocks.length * SHELF_WORD }), q.blocks.length);
      if (!words) throw new Error(`peer ${smokeAddr.slice(0, 8)} did not answer for every block`);
      return words;
    });
  }

  /** Which of an owner's files a holder has, to make a line of (storage/owner-lines.ts): a bit for each; asked about none, the list it keeps. Throws on no answer. */
  async askLine(smokeAddr: string, ask: unknown, files: number, timeoutMs = 120_000): Promise<Uint8Array> {
    this.assertStarted();
    return within(timeoutMs, 'line question', async (signal) => {
      const resp = await this.peerFetch(smokeAddr, `http://${smokeAddr}:${SMOKE_BLOCK_PORT}/line`,
        { method: 'POST', body: new TextEncoder().encode(JSON.stringify(ask)) });
      if (!resp.ok) { unread(resp); throw new PeerBusy(`peer ${smokeAddr.slice(0, 8)} returned ${resp.status}`); }
      const bits = await readBody(resp, undefined, { signal, max: files > 0 ? Math.ceil(files / 8) : LINE_BODY_MAX });
      if (files > 0 && bits.byteLength !== Math.ceil(files / 8)) throw new Error(`peer ${smokeAddr.slice(0, 8)} did not answer for every file`);
      return bits;
    });
  }

  /** Time one holder (smoke/timed.ts). Throws PeerBusy when it is worth asking again soon, another error otherwise. */
  async askTimed(smokeAddr: string, q: TimedQuestion): Promise<TimedAnswer> {
    const ready = parseReady(JSON.parse(new TextDecoder().decode(await this.timedStep(smokeAddr, 'ready', q, TIMED_WORK_MS + 10_000, 32 * 1024))), q.blocks);
    if (!ready) throw new Error(`peer ${smokeAddr.slice(0, 8)} did not state a size for every block`);
    const { id, shelf } = ready, pingMs = await this.pingTimed(smokeAddr, id), nonce = bytesToHex(randomBytes(16)), from = performance.now();
    const hash = await this.timedStep(smokeAddr, 'go', { id, nonce }, TIMED_WORK_MS + 5_000, 32), ms = performance.now() - from;
    return { shelf, nonce, hash, pieces: await this.timedStep(smokeAddr, 'proof', { id }, 30_000, TIMED_STEPS * TIMED_PIECE), ms, pingMs };
  }

  private timedStep(smokeAddr: string, name: string, body: unknown, ms: number, max: number): Promise<Uint8Array> {
    this.assertStarted();
    return within(ms, `timed check, ${name},`, async (signal) => {
      const resp = await this.peerFetch(smokeAddr, `http://${smokeAddr}:${SMOKE_BLOCK_PORT}/timed/${name}`,
        { method: 'POST', body: new TextEncoder().encode(JSON.stringify(body)) });
      if (!resp.ok) { unread(resp); throw new (resp.status === 503 && (name === 'ready' || name === 'day') ? PeerBusy : Error)(`peer ${smokeAddr.slice(0, 8)} returned ${resp.status}`); }
      return readBody(resp, undefined, { signal, max });
    });
  }

  /** The line alone: the shortest of three trips. */
  private async pingTimed(smokeAddr: string, id: string): Promise<number> {
    let ms = Infinity;
    for (let i = 0; i < 3; i++) {
      const from = performance.now();
      await this.timedStep(smokeAddr, 'ping', { id }, 3_000, 16);
      ms = Math.min(ms, performance.now() - from);
    }
    return ms;
  }

  /**
   * A drawn person's check of one holder (storage/day-checks.ts). `number`: from what the holder says of its shelf, the number that starts the walk; a throw
   * calls it off. Throws while no number is given; after that whatever did not come is left out.
   */
  async askWalk(smokeAddr: string, ask: unknown, number: (shelf: unknown) => string): Promise<{ answer?: Uint8Array; proof?: Uint8Array; ms: number; pingMs: number }> {
    const ready = JSON.parse(new TextDecoder().decode(await this.timedStep(smokeAddr, 'day', ask, 30_000, 4 * 1024))) as { id?: unknown; tell?: unknown } | null;
    if (!isTimedId(ready?.id)) throw new Error(`peer ${smokeAddr.slice(0, 8)} is not ready for a check`);
    const id = ready!.id as string, pingMs = await this.pingTimed(smokeAddr, id), nonce = number(ready!.tell), from = performance.now();
    const answer = await this.timedStep(smokeAddr, 'go', { id, nonce }, TIMED_WORK_MS + 5_000, 96).catch(() => undefined), ms = performance.now() - from;
    const proof = answer && await this.timedStep(smokeAddr, 'proof', { id }, 60_000, MAX_WALK_BYTES).catch(() => undefined);
    return { answer, proof, ms, pingMs };
  }

  /** Small records kept beside the blocks (storage/day-shelf.ts). */
  readonly notes = {
    list: async (dir: NoteDir): Promise<string[]> => { this.assertStarted(); return this.fs.readdir(`/${dir}`).catch(() => []); },
    read: async (dir: NoteDir, name: string): Promise<Uint8Array | undefined> => {
      this.assertStarted();
      return await this.fs.exists(`/${dir}/${name}`) ? this.fs.read(`/${dir}/${name}`) : undefined;
    },
    write: (dir: NoteDir, name: string, data: Uint8Array): Promise<void> => { this.assertStarted(); return this.writes.write(`/${dir}/${name}`, data); },
    drop: async (dir: NoteDir, name: string): Promise<void> => { this.assertStarted(); await this.fs.delete(`/${dir}/${name}`).catch(() => {}); },
  };

  /** What others keep of an own file in slices; it goes with the file. */
  readonly slices = new SliceSource({
    read: async cid => { const b = await this.getBlock(cid); return b && await verifyCID(cid, b) ? b : null; },
    store: bytes => this.store(bytes),
    wanted: ref => this.sliceWanted?.(ref) ?? true,
    again: async ref => this.partAgain?.(ref),
    notes: this.notes,
    file: async (root, lists) => this.saveChunkIndex(root, [...new Set([...await this.loadChunkIndex(root) ?? [], ...lists])]),
    has: root => this.hasLocalBlock(root),
  });

  /** A part of an own file, or its root (no `index`), that only others have, whole or in slices: read, and kept here as before if there is room. Undefined: not to be had now. */
  async bringBack(root: string, cid: string, index: number | undefined, timeoutMs: number): Promise<Uint8Array | undefined> {
    return this.readBlock(cid, { root, part: index }, timeoutMs).catch(() => undefined);
  }

  /**
   * The same, also when it is here and damaged. The damaged one stays if nobody has a better one: of a film it is still most.
   * `toKeep` false: the bytes are wanted even if there is no room here for them, as on a full disk.
   */
  async mended(root: string, cid: string, index: number | undefined, timeoutMs: number, toKeep = true): Promise<Uint8Array | undefined> {
    const here = await this.getBlock(cid).catch(() => null);
    if (here && await verifyCID(cid, here)) return here;
    if (here) await this.blocks.delete(cid);
    const data = await this.bringBack(root, cid, index, timeoutMs);
    const kept = !!data && await this.hasLocalBlock(cid);
    if (here && !kept) await this.blocks.write(cid, here);
    return kept || !toKeep ? data : undefined;
  }

  /** Bytes of a block held here; undefined when it is not. */
  blockSize(cid: string): Promise<number | undefined> {
    this.assertStarted();
    return this.blocks.size(cid);
  }

  /** Bytes [start, end) of a block held here; null when it is not. */
  localRange(cid: string, start: number, end: number): Promise<Uint8Array | null> {
    this.assertStarted();
    return this.blocks.read(cid, start, end);
  }

  /** What this device itself would answer for a block. */
  localShelfWord(ask: string, cid: string): Promise<string> {
    this.assertStarted();
    return localShelfWord(this.blocks, ask, cid);
  }

  /** Bytes [start, end) of a block at one provider, as it sent them: the caller compares them (storage/data-checks.ts). */
  async fetchRangeFromProvider(smokeAddr: string, cidStr: string, start: number, end: number, timeoutMs = 8_000): Promise<Uint8Array> {
    this.assertStarted();
    return within(timeoutMs, 'range', async (signal) => {
      const resp = await this.peerFetch(smokeAddr, `http://${smokeAddr}:${SMOKE_BLOCK_PORT}/block/${cidStr}`,
        { headers: { Range: `bytes=${start}-${end - 1}` } });
      if (!resp.ok) { unread(resp); throw new (resp.status === 404 ? PeerRefusal : Error)(`peer ${smokeAddr.slice(0, 8)} returned ${resp.status}`); }
      if (resp.status !== 200) return readBody(resp, undefined, { signal, max: end - start });
      return (await readBody(resp, undefined, { signal })).slice(start, end);   // Range not honoured: the whole block
    });
  }

  /** Puts verified bytes in the place of a damaged local copy of one of this device's own blocks. */
  async replaceBlock(cidStr: string, data: Uint8Array): Promise<void> {
    this.assertStarted();
    // The browser reads its small store first, so a damaged copy there would hide the new one. A server's write repairs in place.
    if (!this.blocks.serve) await this.blocks.delete(cidStr);
    await this.put(cidStr, data, 'large', true);
  }

  /**
   * A calibration throughput sample (D11 large-file half): the first `bytes`
   * of a block at one provider, timed from the response's headers — the first
   * thing back, after the dial, the request and the provider's lookup — to the
   * last byte read. Never more than `bytes` is read, Range honoured or not.
   * NOT an app read: nothing reaches the read observer (no receipt, no credit,
   * no demand, no repair) and nothing is stored. `total` is the block's size
   * when the provider said (Content-Range).
   */
  async fetchRangeTimed(
    smokeAddr: string, cidStr: string, bytes: number, timeoutMs = 20_000,
  ): Promise<{ bytes: number; total?: number; bodyMs: number }> {
    this.assertStarted();
    const url = `http://${smokeAddr}:${SMOKE_BLOCK_PORT}/block/${cidStr}`;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reader?.cancel().catch(() => {});
        reject(new Error(`throughput sample timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const sample = async () => {
      let resp: Response;
      try { resp = await this.peerFetch(smokeAddr, url, { headers: { Range: `bytes=0-${bytes - 1}` } }); }
      catch (e) { throw new Error(`throughput peer ${smokeAddr.slice(0, 8)}: ${smokeErrStr(e)}`); }
      const t0 = performance.now();
      if (!resp.ok || !resp.body) { unread(resp); throw new Error(`throughput peer ${smokeAddr.slice(0, 8)} returned ${resp.status}`); }
      const range = /\/(\d+)$/.exec(resp.headers.get('content-range') ?? '');
      reader = resp.body.getReader();
      let got = 0;
      while (got < bytes) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.byteLength;
      }
      const bodyMs = performance.now() - t0;
      if (got >= bytes) await reader.cancel().catch(() => {});
      return { bytes: Math.min(got, bytes), total: range ? Number(range[1]) : undefined, bodyMs };
    };
    try { return await Promise.race([sample(), timeout]); }
    finally { clearTimeout(timer); }
  }

  /**
   * Delete a block from all local storage (smoke FS + OPFS + cache markers),
   * cascading to the CIDs its chunk index and cache group list. ⚠ Not for a
   * withdrawal by request: that must gate every member it reaches
   * (`cascadeOf` + `deleteHeld`, storage/ownership.ts → applyDelete).
   */
  async deleteBlock(cidStr: string): Promise<void> {
    this.assertStarted();
    // Uploader's node: cascade to OPFS chunks via chunk-index — not a chunk
    // another own file of the same bytes still lists.
    const chunkCids = await this.loadChunkIndex(cidStr);
    if (chunkCids) {
      for (const cid of chunkCids) {
        if (await this.listedByAnotherRoot(cid, cidStr)) continue;
        await this.dropBytes(cid);
      }
    }
    // Caching node: cascade to sub-CIDs via cache-group index — only those
    // held for no one but the root's own claimants (claims.ts → coveredBy).
    // Owning the root proves nothing about another owner's copy listed beside
    // it, nor about a member a claimant published again after the root.
    const groupCids = [...(await this.loadCacheGroups(cidStr)).values()].flat();
    if (groupCids.length > 0) {
      const root = await this.getClaims(cidStr);
      for (const cid of groupCids) {
        if (!coveredBy(await this.getClaims(cid), root)) continue;
        if (await this.listedByAnotherRoot(cid, cidStr)) continue;
        await this.deleteHeld(cid);
      }
    }
    await this.deleteHeld(cidStr);
  }

  /**
   * Delete ONE CID's bytes and records (block, OPFS entry, cache marker, owner
   * record, and its own group / chunk index files) — never what those indexes list.
   */
  async deleteHeld(cidStr: string): Promise<void> {
    this.assertStarted();
    for (const { uploaderPub } of (await this.getClaims(cidStr))?.claims ?? []) await this.notes.drop('taking', `${cidStr}-${uploaderPub}`);
    await this.dropBytes(cidStr);
    // Its indexes go below: it no longer lists what they named.
    for (const m of await this.reachedBy(cidStr)) {
      await this.writeListingRoots(m, (await this.listingRoots(m)).filter(r => r !== cidStr));
    }
    for (const dir of ['/cached', '/cached-meta', '/cache-groups', '/chunk-index', '/listed-by']) {
      try { await this.fs.delete(`${dir}/${cidStr}`); } catch { /* already gone */ }
    }
  }

  // ── Deleted, but on the shelf signed for today ────────────────────────────
  // A drawn person may ask for any piece of it until the day is over: without its bytes the holder would lose a day's pay for all it keeps
  // each time one owner deletes a file. Nobody is served such a block, and it counts for nobody.

  /** Set by StorageManager (storage/day-shelf.ts). */
  onTodaysShelf?: (cid: string) => boolean;
  private readonly going = new Set<string>();

  private async dropBytes(cid: string): Promise<void> {
    for (const dir of ['slices', 'slice-rows'] as const) await this.notes.drop(dir, cid);
    if (this.keepsReads) await this.reads.forget(cid);
    if (!this.onTodaysShelf?.(cid) || !(await this.blocks.has(cid).catch(() => false))) return this.blocks.delete(cid);
    this.going.add(cid);
    await this.notes.write('going', cid, new Uint8Array(0));
  }

  /** It is wanted again. */
  private async stays(cid: string): Promise<void> {
    if (this.going.delete(cid)) await this.notes.drop('going', cid);
  }

  /** What was kept for a shelf that is over. */
  async dropGoing(): Promise<void> {
    this.assertStarted();
    for (const cid of [...this.going]) {
      if (this.onTodaysShelf?.(cid)) continue;
      await this.blocks.delete(cid);
      await this.stays(cid);
    }
  }

  /**
   * The CIDs deleting this root would reach: its cache group and chunk index, and
   * what is being taken in of it for `owner`, less any another root still lists (the same bytes published as another
   * file) — of `owner`'s, when the withdrawal is one claimant's (listedByAnotherRoot).
   */
  async cascadeOf(cidStr: string, owner?: string): Promise<string[]> {
    this.assertStarted();
    const out: string[] = [];
    for (const c of new Set([...await this.reachedBy(cidStr, owner), ...owner === undefined ? [] : await this.takenFor(cidStr, owner)])) {
      if (c !== cidStr && !(await this.listedByAnotherRoot(c, cidStr, owner))) out.push(c);
    }
    return out;
  }

  /** On a server also its bytes: a file whose custody was lost keeps its records for a withdrawal to reach (dropLost). */
  async isCached(cidStr: string): Promise<boolean> {
    this.assertStarted();
    try {
      return await this.fs.exists(`/cached/${cidStr}`) && (!this.blocks.lease || await this.blocks.has(cidStr));
    } catch { return false; }
  }

  /**
   * A file whose custody this node lost on its own (a block evicted or gone): the blocks left stay, uncounted, for a
   * repair or a returning block to reuse. Its root goes unless a file held whole counts it: every spot check and
   * probe asks for the root, and a file not whole must answer none. Its records stay for a withdrawal to reach, and
   * go with its last block.
   */
  async dropLost(root: string): Promise<void> {
    this.assertStarted();
    let left = false;
    for (const c of await this.reachedBy(root)) if (c !== root && await this.blocks.has(c)) { left = true; break; }
    if (!left) return this.deleteBlock(root);
    if (!this.blocks.counted?.(root)) await this.blocks.delete(root);
  }

  async listCached(): Promise<string[]> {
    this.assertStarted();
    try { return await this.fs.readdir('/cached'); } catch { return []; }
  }

  /** Delete all files cached for serving other nodes' content, and what was kept of files opened here. Leaves own uploaded blocks intact. */
  async clearCached(): Promise<number> {
    this.assertStarted();
    if (this.keepsReads) await this.reads.clear();
    const cids = await this.listCached();

    // Sub-CIDs per root, most reliable source first: /cache-groups/, then
    // /chunk-index/, then decoding a public manifest (manifest-codec.ts).
    const knownSubCids = new Set<string>();
    for (const cid of cids) {
      const groups = await this.loadCacheGroups(cid), group = groups.size > 0 ? [...new Set([...groups.values()].flat())] : null;
      if (group) {
        for (const c of group) knownSubCids.add(c);
        continue;
      }
      const chunks = await this.loadChunkIndex(cid);
      if (chunks) {
        for (const c of chunks) knownSubCids.add(c);
        continue;
      }
      try {
        const raw = await this.blocks.read(cid);
        if (raw) {
          const parsed = tryDecodeFileManifest(raw);   // undefined: raw content, not a public manifest
          if (parsed) for (const c of manifestSubCids(parsed as unknown as Record<string, unknown>)) knownSubCids.add(c);
        }
      } catch { /* unreadable block — skip */ }
    }

    let fileCount = 0;
    for (const cid of cids) {
      if (!knownSubCids.has(cid)) {
        await this.deleteBlock(cid).catch(() => {});
        fileCount++;
      } else {
        // Sub-CID: a root's deleteBlock may not have reached it (another root lists it).
        await this.deleteHeld(cid).catch(() => {});
      }
    }
    return fileCount;
  }

  /** Wipe all stored content — own blocks AND cached files. Used on testnet reset. */
  async clearAllContent(): Promise<void> {
    this.assertStarted();
    for (const dir of ['/cached', '/cached-meta', '/chunk-index', '/cache-groups', '/listed-by', ...NOTE_DIRS.map(d => `/${d}`)]) {
      try {
        const names = await this.fs.readdir(dir);
        for (const name of names) await this.fs.delete(`${dir}/${name}`).catch(() => {});
      } catch { /* dir may not exist */ }
    }
    for (const name of await this.filler?.list() ?? []) await this.filler!.drop(name);
    await this.blocks.clear();
    this.reads.reset();
  }

  /**
   * Bytes of blocks held here: the browser walks its stores, a server's backend keeps the count. Without what was only
   * read: that goes when room is needed, and must not take up what the device offers.
   */
  async storageUsedBytes(): Promise<number> {
    this.assertStarted();
    const all = await this.blocks.bytesUsed();
    return this.keepsReads ? Math.max(0, all - await this.reads.bytes()) : all;
  }

  /** `file` (its root CID) is held here whole for its owners. Resolves with the CIDs not held; on a browser, none. */
  async noteLease(file: string, cids: readonly string[]): Promise<string[]> {
    this.assertStarted();
    return (await this.blocks.lease?.(file, cids)) ?? [];
  }

  /** This node's leases lapsed while it was away: what it holds stays, uncounted. */
  async noteLapsed(): Promise<void> {
    this.assertStarted();
    await this.blocks.lapseAll?.();
  }

  /** One file stops counting (storage/room.ts). */
  async noteSpare(file: string): Promise<void> {
    this.assertStarted();
    await this.blocks.lapse?.(file);
  }
  /** Do spares go by themselves when their room is needed? On a server; in the browser room.ts drops them. */
  get dropsSpares(): boolean { return !!this.blocks.lapse; }

  private assertStarted(): void {
    if (!this.started) throw new Error('SmokeStore not started - call start() first');
  }
}
