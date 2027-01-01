/**
 * Archive backfill: on a MISS, ask peers — never sync-on-rejoin, which is
 * O(archive) (ARCHITECTURE.md §6.3). Fire-and-forget: the missed request still
 * answers as a miss, and the blocks arrive via gossip, verified by
 * `archiveEngineBlock`, so the NEXT query succeeds. The limiter
 * (backfill-limiter.ts) stops a URL scan becoming federation-wide gossip.
 * Owns the pubsub handle the HTTP handlers publish through.
 */

import { getShard } from '../src/engine/core/partition.js';
import { readBody } from '../src/network/smoke/read-body.js';
import { peerRelayHttpBase } from '../src/network/account-resolver.js';
import { ARCHIVE_ENABLED, PEER_RELAYS, PROTOCOL_VERSION, dlog } from './config.js';
import { backfill } from './backfill-limiter.js';
import { accountStore, archiveAccountRecord, hasPendingAccount } from './accounts.js';
import { archiveFileRecord } from './files.js';
import { acceptHolderList } from './holder-lists.js';
import { MAX_LISTS_PER_ANSWER } from '../src/engine/content/holder-list.js';
import { engineBlockStore } from './engine-blocks.js';
import { wholeThrough } from './block-queries.js';

export interface PubsubHandle { subscribe(topic: string): void; publish(topic: string, data: Uint8Array): Promise<unknown> }

/**
 * Set once libp2p is up. Module scope because HTTP handlers run outside the
 * libp2p closure (reaching for `pubsub` there threw on the first miss).
 */
let pubsubRef: PubsubHandle | null = null;
export function setPubsubRef(p: PubsubHandle) { pubsubRef = p; }

/**
 * Peers' HTTP APIs. Record stores (directory, file index) backfill over the
 * same GET endpoints a client uses, fed through the same verifying archive
 * functions, so a lying peer can hand us nothing we keep.
 */
export const PEER_HTTP_BASES: readonly string[] = PEER_RELAYS.map(peerRelayHttpBase).filter(Boolean);

/** A peer's JSON answer, unverified: any JSON value, and property reads are safe on all but null. */
type PeerJson = Record<string, unknown> | null;

/** Every peer's answer that came whole and in time; `max` bytes, for a peer could send without end. */
export async function askPeers(path: string, max = 4 * 1024 * 1024, bases: readonly string[] = PEER_HTTP_BASES): Promise<unknown[]> {
  const all = await Promise.all(bases.map(async (b): Promise<unknown> => {
    try {
      const signal = AbortSignal.timeout(15_000), r = await fetch(`${b}${path}`, { signal });
      if (r.ok) return JSON.parse(new TextDecoder().decode(await readBody(r, undefined, { max, signal })));
      await r.body?.cancel();
    } catch { /* it did not answer */ }
    return null;
  }));
  return all.filter(a => a !== null);
}

async function fetchFromPeers(path: string): Promise<PeerJson> {
  for (const base of PEER_HTTP_BASES) {
    try {
      const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) continue;
      return await res.json() as PeerJson;
    } catch { /* peer down or slow — try the next */ }
  }
  return null;
}

/** Heal a missing account or file record from a peer: same limiter, same fire-and-forget rule. */
export function requestRecordBackfill(kind: 'account' | 'file', query: string, network: string) {
  if (!ARCHIVE_ENABLED || PEER_HTTP_BASES.length === 0) return;
  const key = `${network}:${kind}:${query}`;
  const decision = backfill.request(key);
  if (!decision.ask) {
    dlog(`[Backfill] not asking peers for ${kind} ${query.slice(0, 24)}: ${decision.reason}`);
    return;
  }
  void (async () => {
    if (kind === 'account') {
      const rec = await fetchFromPeers(`/resolve?${query}&network=${network}`);
      // Settle only on a record the archive accepted (it re-verifies the
      // owner's signature): a peer answering with garbage must not switch
      // backfill off for this key.
      if (rec && rec.pub && archiveAccountRecord(rec, network, 'peer-backfill')) {
        backfill.settle(key);
        console.log(`[Backfill] healed account ${String(rec.pub).slice(0, 12)}… from a peer`);
      } else if (rec && typeof rec.pub === 'string' && hasPendingAccount(network, rec.pub)) {
        // Held: the directory admits it once its open is here (S40 (c)) — so fetch the chain too.
        requestArchiveBackfill(rec.pub, network, wholeThrough(engineBlockStore, network, rec.pub));
      }
    } else if (kind === 'file') {
      const body = await fetchFromPeers(`/files?${query}&network=${network}`);
      const rows = body && Array.isArray(body.records) ? body.records : [];
      let stored = 0;
      for (const r of rows) { if (await archiveFileRecord(r, network)) stored++; }
      // After the records: a list is admitted only beside its owner's live one.
      const lists = body && Array.isArray(body.lists) ? body.lists.slice(0, MAX_LISTS_PER_ANSWER) : [];
      const healed = lists.filter(l => acceptHolderList(l, network) === 'stored').length;
      if (stored + healed > 0) {
        backfill.settle(key);
        console.log(`[Backfill] healed ${stored} file record(s) and ${healed} holder list(s) from a peer`);
      }
    }
  })();
}

/**
 * Heal inbound-transfer discovery, keyed by RECIPIENT: ask a peer's
 * `/pending-sends`, then chain-backfill each named sender. The peer's list is
 * only a HINT; every block is verified on ingest. Only for recipients whose
 * record we hold — an empty answer is the common case, and a stranger is a scan.
 */
export function requestInboundBackfill(pub: string, network: string) {
  if (!ARCHIVE_ENABLED || PEER_HTTP_BASES.length === 0) return;
  if (!accountStore.has(`${network}:${pub}`)) {
    dlog(`[Backfill] not asking for inbound to ${pub.slice(0, 12)}…: account unknown here`);
    return;
  }
  const key = `${network}:inbound:${pub}`;
  const decision = backfill.request(key);
  if (!decision.ask) {
    dlog(`[Backfill] not asking for inbound to ${pub.slice(0, 12)}…: ${decision.reason}`);
    return;
  }
  void (async () => {
    const body = await fetchFromPeers(`/pending-sends?pub=${encodeURIComponent(pub)}&network=${network}`);
    const sends: unknown[] = body && Array.isArray(body.sends) ? body.sends : [];
    const senders = [...new Set(sends.map(x => x && (x as { sender?: unknown }).sender).filter(Boolean))];
    if (senders.length === 0) {
      // Logged so "asked, nothing there" differs from "never asked".
      dlog(`[Backfill] peer agrees there is no inbound for ${pub.slice(0, 12)}…`);
      return;
    }
    backfill.settle(key);
    console.log(`[Backfill] a peer knows ${senders.length} sender(s) with inbound for `
      + `${pub.slice(0, 12)}… — backfilling their chains`);
    for (const sender of senders) {
      // Through the ordinary limiter, so this cannot fan out without bound.
      const haveIndex = wholeThrough(engineBlockStore, network, sender as string);
      requestArchiveBackfill(sender as string, network, haveIndex);
    }
  })();
}

export function requestArchiveBackfill(accountId: string, network: string, haveIndex: number) {
  if (!ARCHIVE_ENABLED || !accountId) return;
  if (!pubsubRef) { dlog('[Backfill] libp2p not up yet — skipping'); return; }
  const key = `${network}:${accountId}`;
  const decision = backfill.request(key);
  if (!decision.ask) {
    dlog(`[Backfill] not asking for ${accountId.slice(0, 12)}…: ${decision.reason}`);
    return;
  }
  const shard = getShard(accountId);
  const topic = `neuronchain/${PROTOCOL_VERSION}/${network}/engine-delta-req/${shard}`;
  const payload = JSON.stringify({ accountId, shard, haveIndex });

  // SUBSCRIBE FIRST, then publish after the subscription travels: peers join a
  // shard topic only on seeing a subscriber (the mirror in p2p.ts), so publishing
  // to an unjoined topic goes nowhere. 1.5 s ≈ a gossipsub heartbeat plus slack
  // (mesh formation takes 1-3 heartbeats).
  try { pubsubRef.subscribe(topic); } catch { /* already subscribed */ }
  setTimeout(() => {
    pubsubRef?.publish(topic, new TextEncoder().encode(payload)).catch(() => {});
  }, 1_500);

  console.log(`[Backfill] asked peers for ${accountId.slice(0, 12)}… `
    + `shard=${shard} have=${haveIndex} (${decision.reason})`);
}
