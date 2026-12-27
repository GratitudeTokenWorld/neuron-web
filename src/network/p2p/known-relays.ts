import { kv } from '../kv';

/**
 * The community relay registry: in-memory table rules plus the key-value
 * (localStorage) address cache read by buildBootstrapList before IndexedDB is open. The caller
 * persists what these methods return; nothing here touches IDB.
 */

export const RELAY_FAIL_EVICT = 3; // consecutive failures before eviction
export const RELAY_STALE_MS = 48 * 60 * 60 * 1000; // 48 h without contact → evict

/**
 * Hard ceiling on the whole table (memory AND the IndexedDB mirror). Gossip
 * lets any peer name an address, so without a ceiling an outsider chooses the
 * size of this table — and, because startup and the liveness check dial every
 * entry, how many dials every node makes. A few hundred relays is far beyond
 * any honest view; past that, more entries are an attack, not coverage.
 */
export const MAX_KNOWN_RELAYS = 256;
/**
 * Of which merely-ANNOUNCED (never connected) candidates may hold at most this
 * many. Candidates are the only class gossip can create, so this is the share
 * of the table — and of startup dials — an announcer can occupy. FIFO among
 * candidates: a flood rolls over itself and stops mattering when it stops,
 * rather than squatting the slots for RELAY_STALE_MS.
 */
export const MAX_CANDIDATE_RELAYS = 32;
/** At most this many NEW announced addresses dialled per window (dial amplification). */
export const NEW_RELAY_DIALS_PER_WINDOW = 4;
export const NEW_RELAY_DIAL_WINDOW_MS = 60_000;

export interface KnownRelayRecord {
  addr: string;          // full multiaddr — keyPath
  peerId: string;        // extracted from /p2p/<id> suffix
  lastSeen: number;      // Unix ms — last successful connection or first announcement
  failCount: number;     // consecutive dial failures; evicted at RELAY_FAIL_EVICT
  announcerPub: string;  // account pub that signed the announcement ('' when unsigned)
  signingPub?: string;   // base64(JSON(JWK)) of relay's ECDSA signing key for face verification
  faceVerifyUrl?: string; // HTTP base URL for /face-verify endpoints on this relay
  /**
   * Unix ms we last actually reached it (connected, dialled, or it answered
   * HTTP). Absent = a gossip candidate nobody has confirmed: the lowest
   * eviction priority, and gossip can never set it.
   */
  confirmedAt?: number;
}

/** Trailing `/p2p/<id>` of a relay addr, or '' (a relay addr without one is undialable). */
export function relayPeerIdFromAddr(addr: string): string {
  const m = addr.match(/\/p2p\/([^/]+)$/);
  return m?.[1] ?? '';
}

export function isRelayEvictable(r: Pick<KnownRelayRecord, 'failCount' | 'lastSeen'>, now: number): boolean {
  return r.failCount >= RELAY_FAIL_EVICT || now - r.lastSeen > RELAY_STALE_MS;
}

/** First five distinct addrs to try when the relay connection is lost. */
export function reconnectCandidates(cached: readonly string[], known: Iterable<string>): string[] {
  return [...new Set([...cached, ...known])].slice(0, 5);
}

/**
 * Fixed-window budget for dialling addresses learned from gossip. One
 * announcement must not be able to make every receiver open a connection to a
 * host of the announcer's choosing — that turns the network into a dialler
 * pointed at a victim.
 */
export class DialBudget {
  private windowStart = -Infinity;
  private used = 0;
  constructor(private readonly max = NEW_RELAY_DIALS_PER_WINDOW, private readonly windowMs = NEW_RELAY_DIAL_WINDOW_MS) {}

  take(now: number): boolean {
    if (now - this.windowStart >= this.windowMs) { this.windowStart = now; this.used = 0; }
    if (this.used >= this.max) return false;
    this.used++;
    return true;
  }
}

/**
 * Eviction priority, lowest first: an unconfirmed candidate, then a confirmed
 * relay, never a pinned (baked bootstrap) one. Within a class, the one seen
 * longest ago goes first.
 */
function evictionRank(r: KnownRelayRecord, pinned: boolean): number {
  if (pinned) return Infinity;
  return r.confirmedAt === undefined ? 0 : 1;
}

export class KnownRelayTable {
  private map: Map<string, KnownRelayRecord> = new Map();
  /** Addrs evicted by the cap since the last drain — the caller deletes them from storage. */
  private evicted: string[] = [];

  constructor(
    private readonly isPinned: (addr: string) => boolean = () => false,
    private readonly max = MAX_KNOWN_RELAYS,
    private readonly maxCandidates = MAX_CANDIDATE_RELAYS,
  ) {}

  get size(): number { return this.map.size; }

  /** Addrs the cap evicted since the last call (persisted copies must go too). */
  drainEvicted(): string[] {
    const out = this.evicted;
    this.evicted = [];
    return out;
  }

  /**
   * Seed from persisted records; returns the addrs to delete from storage —
   * failed, stale, and anything beyond the cap (a table persisted by an older,
   * uncapped build is trimmed here, best-ranked kept).
   */
  load(records: readonly KnownRelayRecord[], now: number): string[] {
    const drop: string[] = [];
    const live: KnownRelayRecord[] = [];
    for (const r of records) {
      if (isRelayEvictable(r, now)) drop.push(r.addr);
      else live.push(r);
    }
    // Rank once and keep the best (pinned, then confirmed, then candidates;
    // most recently seen first) — O(n log n), not one eviction scan per excess
    // entry, since an uncapped table can be arbitrarily large.
    live.sort((a, b) =>
      evictionRank(b, this.isPinned(b.addr)) - evictionRank(a, this.isPinned(a.addr)) || b.lastSeen - a.lastSeen);
    let candidates = 0;
    for (const r of live) {
      const pinned = this.isPinned(r.addr);
      const isCandidate = !pinned && r.confirmedAt === undefined;
      if (!pinned && (this.map.size >= this.max || (isCandidate && candidates >= this.maxCandidates))) {
        drop.push(r.addr);
        continue;
      }
      if (isCandidate) candidates++;
      this.map.set(r.addr, r);
    }
    return drop;
  }

  private candidateCount(): number {
    let n = 0;
    for (const r of this.map.values()) if (r.confirmedAt === undefined && !this.isPinned(r.addr)) n++;
    return n;
  }

  /** The record the cap would drop next (optionally only among candidates), or undefined. */
  private victim(candidatesOnly: boolean, protect?: string): string | undefined {
    let best: KnownRelayRecord | undefined;
    let bestRank = Infinity;
    for (const r of this.map.values()) {
      if (r.addr === protect) continue;
      const rank = evictionRank(r, this.isPinned(r.addr));
      if (rank === Infinity || (candidatesOnly && rank !== 0)) continue;
      if (rank < bestRank || (rank === bestRank && r.lastSeen < best!.lastSeen)) { best = r; bestRank = rank; }
    }
    return best?.addr;
  }

  private evict(addr: string): void {
    this.map.delete(addr);
    this.evicted.push(addr);
  }

  /** Trim to both caps, never touching `protect` (the entry just written) or a pinned relay. */
  private enforceCaps(protect: string | undefined): void {
    while (this.candidateCount() > this.maxCandidates) {
      const v = this.victim(true, protect);
      if (!v) break;
      this.evict(v);
    }
    while (this.map.size > this.max) {
      const v = this.victim(false, protect);
      if (!v) break; // only pinned entries left — bounded by the baked list
      this.evict(v);
    }
  }

  /**
   * Insert or refresh a relay WE reached or chose (connected, /relay-info,
   * baked, the user's own announcement). Confirms it, resets the failure
   * streak; the first announcer and any known signing key / face-verify URL
   * are kept unless new ones are supplied. May evict to stay under the cap —
   * drain with drainEvicted().
   */
  upsert(addr: string, announcerPub: string, now: number, signingPub?: string, faceVerifyUrl?: string): KnownRelayRecord | null {
    const peerId = relayPeerIdFromAddr(addr);
    if (!peerId) return null;
    const existing = this.map.get(addr);
    const record: KnownRelayRecord = {
      addr, peerId,
      lastSeen: now,
      failCount: 0,
      announcerPub: existing?.announcerPub || announcerPub,
      signingPub: signingPub || existing?.signingPub,
      faceVerifyUrl: faceVerifyUrl || existing?.faceVerifyUrl,
      confirmedAt: now,
    };
    this.map.set(addr, record);
    this.enforceCaps(addr);
    return record;
  }

  /**
   * An address learned from GOSSIP. Adds it as an unconfirmed candidate if it
   * is new; an already-known address is left exactly as it is — re-announcing
   * must not refresh lastSeen or clear a failure streak, or one peer could keep
   * a dead relay in everyone's table forever. A candidate never displaces a
   * confirmed or pinned relay: with no candidate to roll over and the table
   * full, it is refused. Returns the new record (dial it, budget permitting),
   * or null when nothing was added.
   */
  offerAnnounced(addr: string, announcerPub: string, now: number): KnownRelayRecord | null {
    const peerId = relayPeerIdFromAddr(addr);
    if (!peerId || this.map.has(addr)) return null;
    if (this.map.size >= this.max && !this.victim(true)) return null;
    const record: KnownRelayRecord = { addr, peerId, lastSeen: now, failCount: 0, announcerPub };
    this.map.set(addr, record);
    this.enforceCaps(addr);
    return this.map.has(addr) ? record : null;
  }

  /**
   * A relay answered — confirm it and clear its failure streak. Failures are
   * CONSECUTIVE, so without a reset an intermittently-failing but working relay
   * would eventually be evicted. Returns the record to persist, or null when
   * nothing changed (already confirmed, no streak).
   */
  markSeen(addr: string, now: number): KnownRelayRecord | null {
    const record = this.map.get(addr);
    if (!record || (record.failCount === 0 && record.confirmedAt !== undefined)) return null;
    record.failCount = 0;
    record.lastSeen = now;
    record.confirmedAt = now;
    return record;
  }

  /** Count a failure; evicts at RELAY_FAIL_EVICT or when stale. Null if unknown. */
  markFailed(addr: string, now: number): { record: KnownRelayRecord; evicted: boolean } | null {
    const record = this.map.get(addr);
    if (!record) return null;
    record.failCount++;
    const evicted = isRelayEvictable(record, now);
    if (evicted) this.map.delete(addr);
    return { record, evicted };
  }

  get(addr: string): KnownRelayRecord | undefined { return this.map.get(addr); }
  values(): IterableIterator<KnownRelayRecord> { return this.map.values(); }
  addrs(): IterableIterator<string> { return this.map.keys(); }
  list(): KnownRelayRecord[] { return [...this.map.values()]; }
}

// localStorage bootstrap cache — addresses only, for buildBootstrapList (pre-DB).
const KNOWN_RELAYS_KEY = 'neuronchain_known_relays';
const LS_RELAY_CAP = 30;

export function lsLoadRelayAddrs(): string[] {
  try { return JSON.parse(kv().get(KNOWN_RELAYS_KEY) || '[]') as string[]; } catch { return []; }
}
export function lsSaveRelayAddrs(addrs: string[]): void {
  try { kv().set(KNOWN_RELAYS_KEY, JSON.stringify(addrs.slice(-LS_RELAY_CAP))); } catch {}
}
export function lsAddRelayAddr(addr: string): void {
  const existing = lsLoadRelayAddrs();
  if (!existing.includes(addr)) { existing.push(addr); lsSaveRelayAddrs(existing); }
}
export function lsRemoveRelayAddr(addr: string): void {
  lsSaveRelayAddrs(lsLoadRelayAddrs().filter(a => a !== addr));
}
