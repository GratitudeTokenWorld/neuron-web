/**
 * The community relay registry: in-memory table rules plus the localStorage
 * address cache read by buildBootstrapList before IndexedDB is open. The caller
 * persists what these methods return; nothing here touches IDB.
 */

export const RELAY_FAIL_EVICT = 3; // consecutive failures before eviction
export const RELAY_STALE_MS = 48 * 60 * 60 * 1000; // 48 h without contact → evict

export interface KnownRelayRecord {
  addr: string;          // full multiaddr — keyPath
  peerId: string;        // extracted from /p2p/<id> suffix
  lastSeen: number;      // Unix ms — last successful connection or fresh announcement
  failCount: number;     // consecutive dial failures; evicted at RELAY_FAIL_EVICT
  announcerPub: string;  // account pub that signed the announcement
  signingPub?: string;   // base64(JSON(JWK)) of relay's ECDSA signing key for face verification
  faceVerifyUrl?: string; // HTTP base URL for /face-verify endpoints on this relay
}

/** Trailing `/p2p/<id>` of a relay addr, or '' (a relay addr without one is undialable). */
export function relayPeerIdFromAddr(addr: string): string {
  const m = addr.match(/\/p2p\/([^/]+)$/);
  return m ? m[1] : '';
}

export function isRelayEvictable(r: Pick<KnownRelayRecord, 'failCount' | 'lastSeen'>, now: number): boolean {
  return r.failCount >= RELAY_FAIL_EVICT || now - r.lastSeen > RELAY_STALE_MS;
}

/** First five distinct addrs to try when the relay connection is lost. */
export function reconnectCandidates(cached: readonly string[], known: Iterable<string>): string[] {
  return [...new Set([...cached, ...known])].slice(0, 5);
}

export class KnownRelayTable {
  private map: Map<string, KnownRelayRecord> = new Map();

  /** Seed from persisted records; returns the addrs to delete from storage. */
  load(records: readonly KnownRelayRecord[], now: number): string[] {
    const drop: string[] = [];
    for (const r of records) {
      if (isRelayEvictable(r, now)) drop.push(r.addr);
      else this.map.set(r.addr, r);
    }
    return drop;
  }

  /**
   * Insert or refresh. Resets the failure streak; the first announcer and any
   * known signing key / face-verify URL are kept unless new ones are supplied.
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
    };
    this.map.set(addr, record);
    return record;
  }

  /**
   * A relay answered — clear its failure streak. Failures are CONSECUTIVE, so
   * without a reset an intermittently-failing but working relay would eventually
   * be evicted. Returns the record to persist, or null when nothing changed.
   */
  markSeen(addr: string, now: number): KnownRelayRecord | null {
    const record = this.map.get(addr);
    if (!record || record.failCount === 0) return null;
    record.failCount = 0;
    record.lastSeen = now;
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
  try { return JSON.parse(localStorage.getItem(KNOWN_RELAYS_KEY) || '[]') as string[]; } catch { return []; }
}
export function lsSaveRelayAddrs(addrs: string[]): void {
  try { localStorage.setItem(KNOWN_RELAYS_KEY, JSON.stringify(addrs.slice(-LS_RELAY_CAP))); } catch {}
}
export function lsAddRelayAddr(addr: string): void {
  const existing = lsLoadRelayAddrs();
  if (!existing.includes(addr)) { existing.push(addr); lsSaveRelayAddrs(existing); }
}
export function lsRemoveRelayAddr(addr: string): void {
  lsSaveRelayAddrs(lsLoadRelayAddrs().filter(a => a !== addr));
}
