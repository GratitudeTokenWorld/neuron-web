import { verifyBlock, type Block } from '../core/block.js';
import { hashHex, utf8ToBytes } from '../core/hash.js';
import { MAX_OFFLINE_MS, type StorageProviderState } from './provider-ledger.js';

/**
 * Provider discovery by ASKING (`GET /providers`), not by broadcast — storage
 * blocks gossip on shard topics, so cross-shard providers are otherwise
 * invisible (ARCHITECTURE.md §8.4). A relay serves each provider's own signed
 * newest register + deregister; `verifyBlock` checks them in isolation, so a
 * relay can choose what to show but not invent or inflate. The address comes
 * from presence (`content/presence.ts`), merged by the caller.
 *
 * Does NOT prove the blocks are current or that the account has not equivocated:
 * proportionate, because this feeds selection only, never settlement validation.
 */

/**
 * What an archive serves for discovery: per account the newest register and
 * deregister, `limit` PROVIDERS (unbounded = the firehose over HTTP). Here, not
 * in `relay/`, so it is tested.
 *
 * T4 (D9): the page is `limit` consecutive providers on a ring ordered by a
 * keyed hash of the account id, starting where the ASKER's salt hashes to. No
 * timestamp ranks it — a registration's date is its signer's to write, and
 * "newest first" let 20 future-dated registrations take every slot (H8b,
 * sim/liveness-evidence.ts). The archive's secret `ringKey` stops a registrant
 * grinding its key onto one arc; the asker's salt stops the archive (or anyone)
 * fixing the start. An attacker's expected share of a page is its share of
 * LISTED providers — the relay lists only accounts whose attested open it holds
 * and whose beacon it heard lately (relay/engine-row-store.ts), so
 * one-human-one-account bounds it. A ring, not a per-request salted sort, so
 * the indexed archive answers in O(limit).
 */
export interface DiscoveryOrder {
  /** The asker's, fresh per request. */
  salt?: string;
  /** The archive's secret (per process); '' in the pure tests. */
  ringKey?: string;
  /**
   * Which registered providers the page may offer — the relay's: those whose
   * presence beacon it heard lately (relay/presence.ts). Absent: all of them.
   */
  listed?: (accountId: string) => boolean;
}

/** A provider's place on an archive's discovery ring. */
export function discoveryRingPosition(accountId: string, ringKey = ''): string {
  return hashHex(utf8ToBytes(`neuron-discovery-ring\u0000${ringKey}\u0000${accountId}`));
}

/** Where an asker's salt starts its page on the ring. */
export function discoveryStart(salt = ''): string {
  return hashHex(utf8ToBytes(`neuron-discovery-start\u0000${salt}`));
}


/** A register's capacity is usable only as a finite, positive number. */
function validCapacity(c: unknown): c is number {
  return typeof c === 'number' && Number.isFinite(c) && c > 0;
}

export function selectDiscoveryBlocks(
  blocks: readonly Block[],
  limit: number,
  now: number = Date.now(),
  order: DiscoveryOrder = {},
): Block[] {
  const registers = new Map<string, Block>();
  const deregisters = new Map<string, Block>();
  for (const b of blocks) {
    const into = b.type === 'storage-register' ? registers
      : b.type === 'storage-deregister' ? deregisters
      : undefined;
    if (!into) continue;
    const prev = into.get(b.accountId);
    if (!prev || b.index > prev.index) into.set(b.accountId, b);
  }

  /** Has this account left? Its newest storage block being a deregister says so. */
  const gone = (pub: string) => {
    const dr = deregisters.get(pub);
    if (!dr) return false;
    const reg = registers.get(pub);
    return !reg || dr.index > reg.index;
  };

  // Presence (self-posted) only narrows WHO is offered: a registration nobody
  // has heard from lately is not spent a slot on. Liveness and selection stay
  // the asker's, from observed service — so the page is a slice of the ring,
  // never a ranking, and no timestamp orders it.
  const listed = order.listed ?? (() => true);
  const ring = [...registers.entries()]
    .filter(([pub, reg]) => validCapacity(reg.storage?.capacityGB) && !gone(pub) && listed(pub))
    .map(([pub, reg]) => ({ pos: discoveryRingPosition(pub, order.ringKey), reg }))
    .sort((a, b) => (a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : 0));
  const start = discoveryStart(order.salt);
  let first = ring.findIndex(x => x.pos >= start);
  if (first < 0) first = 0;
  const take = Math.min(Math.max(0, Math.floor(limit)), ring.length);

  const out: Block[] = [];
  for (let k = 0; k < take; k++) out.push(ring[(first + k) % ring.length]!.reg);

  // Serve recent departures as tombstones: clients take the UNION across relays,
  // so one relay still serving the register would resurrect the provider.
  // Bounded at 2 × MAX_OFFLINE_MS, past which the lease has lapsed anyway.
  for (const [pub, dr] of deregisters) {
    if (!gone(pub)) continue;
    if (now - dr.timestamp > 2 * MAX_OFFLINE_MS) continue;
    out.push(dr);
  }
  return out;
}

/** A provider learned by query rather than by holding its chain. */
export interface DiscoveredProvider extends StorageProviderState {
  /** Always true — marks this as unverified-against-chain (see module docs). */
  discovered: true;
}

/**
 * Neutral prior for a provider we have no history for. NOT 1.0: selection weight
 * is capacity × score, so a perfect prior routed content to the least-verified
 * nodes. A placeholder, not a measurement — the UI shows "—".
 */
export const UNKNOWN_SCORE = 0.5;

/**
 * Verify relay-served provider blocks and fold them into provider records.
 * Unverifiable rows are dropped (one bad row must not deny the good ones). Newest
 * per account is by chain INDEX, never timestamp, which the provider writes.
 */
export function foldProviderBlocks(blocks: readonly Block[]): DiscoveredProvider[] {
  const registers = new Map<string, Block>();
  const deregisters = new Map<string, Block>();

  for (const b of blocks) {
    if (b.type !== 'storage-register' && b.type !== 'storage-deregister') continue;
    let ok = false;
    try { ok = verifyBlock(b); } catch { ok = false; }
    if (!ok) continue;
    const into = b.type === 'storage-register' ? registers : deregisters;
    const prev = into.get(b.accountId);
    if (!prev || b.index > prev.index) into.set(b.accountId, b);
  }

  const out: DiscoveredProvider[] = [];
  for (const [pub, reg] of registers) {
    // A departure supersedes the registration it ends, or every poll re-adds a
    // deregistered provider (TESTPLAN T8 step 4, 2026-08-16).
    const dr = deregisters.get(pub);
    if (dr && dr.index > reg.index) continue;
    const capacityGB = reg.storage?.capacityGB;
    // Discovery never runs validate(): a signed register can carry any JSON,
    // and `"<img…>" <= 0` is false — so require a real positive number.
    if (!validCapacity(capacityGB)) continue;      // deregistered or malformed
    // Durable half only; routing details (address, country) come from presence.
    out.push({
      pub,
      deviceId: reg.storage?.deviceId ?? '',
      registeredAt: reg.timestamp,
      capacityGB,
      lastActualStoredBytes: 0,
      smokeAddr: undefined,
      countryCode: undefined,
      avgLatencyMs: 0,
      spotCheckPassRate: 1,
      score: UNKNOWN_SCORE,
      discovered: true,
    });
  }
  return out;
}
