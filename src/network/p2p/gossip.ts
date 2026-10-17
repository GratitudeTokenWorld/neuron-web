/**
 * Wire codec and per-topic acceptance rules for inbound gossip. Pure apart from
 * injected signature verifiers, so every rule is testable without libp2p.
 * Each function takes the already-decoded JSON and reads fields the way the
 * handler always has (a JSON `null` payload still throws, as it did inline).
 */

import { verifySignature } from '../../core/crypto';
import type { AccountBlock } from '../../core/dag-block';
import type { Vote } from '../../core/vote';
import { decodeBlock, verifyBlock, type Block as EngineBlock } from '../../engine/core/block';
import { hexToBytes } from '../../engine/core/hash';
import { verify as engineVerify } from '../../engine/core/keys';
import type { CommitteeVote } from '../../engine/consensus/finality';
import { relayPeerIdFromAddr } from './known-relays';

const enc = new TextEncoder();
const dec = new TextDecoder();
export function encode(obj: unknown): Uint8Array { return enc.encode(JSON.stringify(obj)); }
export function decode<T>(data: Uint8Array): T { return JSON.parse(dec.decode(data)) as T; }

// ── Generation / reset ──────────────────────────────────────────────────────

export const RESET_FRESH_MS = 10 * 60 * 1000;

export function resetPayload(generation: number, resetAt: number): string {
  return `reset:${generation}:${resetAt}`;
}

export interface ResetMessage { generation?: number; signature?: string; operatorPub?: string; resetAt?: number }

/**
 * The generation to adopt from a gossiped reset, or null. Honoured ONLY if newer,
 * fresh, on testnet, and signed by a known operator — never a stray browser.
 */
export function acceptReset(
  msg: ResetMessage,
  ctx: { network: string; generation: number; operators: readonly string[]; now: number },
  verify: (sig: string, message: string, pub: string) => boolean = engineVerify,
): number | null {
  if (typeof msg.generation !== 'number' || msg.generation <= ctx.generation) return null;
  // Two-sided: a one-sided `now - resetAt < window` holds FOREVER for a
  // future-dated resetAt, so a signed reset dated ahead would replay
  // indefinitely. Future-dated beyond the same skew is rejected.
  const fresh = typeof msg.resetAt === 'number' && Math.abs(ctx.now - msg.resetAt) < RESET_FRESH_MS;
  const valid = ctx.network === 'testnet' && fresh && !!msg.operatorPub && ctx.operators.includes(msg.operatorPub)
    && !!msg.signature && verify(msg.signature, resetPayload(msg.generation, msg.resetAt as number), msg.operatorPub);
  return valid ? msg.generation : null;
}

// ── Engine topics ───────────────────────────────────────────────────────────

/** Engine block `{ blockHex, _gen }`: decoded and verified (hash + signature) BEFORE persisting. */
export function parseEngineBlockMessage(raw: { blockHex?: string; _gen?: number }, generation: number): EngineBlock | null {
  if (typeof raw._gen === 'number' && raw._gen < generation) return null;
  if (!raw.blockHex) return null;
  let block: EngineBlock;
  try { block = decodeBlock(hexToBytes(raw.blockHex)); } catch { return null; }
  return verifyBlock(block) ? block : null;
}

export function parseDeltaRequest(req: { accountId?: string; haveIndex?: number; shard?: number }):
  { accountId: string; haveIndex: number; shard: number } | null {
  if (!req.accountId || typeof req.shard !== 'number') return null;
  return { accountId: req.accountId, haveIndex: typeof req.haveIndex === 'number' ? req.haveIndex : -1, shard: req.shard };
}

/** Double-spend evidence; the ledger re-verifies before freezing anything. */
export function parseConflictMessage(raw: { a?: string; b?: string }): { a: EngineBlock; b: EngineBlock } | null {
  if (!raw.a || !raw.b) return null;
  try {
    return { a: decodeBlock(hexToBytes(raw.a)), b: decodeBlock(hexToBytes(raw.b)) };
  } catch { return null; }
}

/** Shape check only; the ledger re-verifies VRF proof + signature. */
export function isCommitteeVoteMessage(vote: Partial<CommitteeVote> | null | undefined): vote is CommitteeVote {
  return !!(vote && vote.blockHash && vote.accountId && vote.pi && vote.sig && typeof vote.seats === 'number');
}

// ── Legacy topics ───────────────────────────────────────────────────────────

/** Dedup key of a legacy vote, or null when it must be dropped. */
export function legacyVoteKey(raw: Record<string, unknown>): string | null {
  if (raw.blockHash === null || raw.voterPub === null || raw.signature === null) return null;
  const vote = raw as unknown as Vote;
  if (!vote.blockHash || !vote.voterPub) return null;
  return `${vote.blockHash}:${vote.voterPub}`;
}

/** Account gossip worth storing (the signed-record overwrite guard needs the DB, so it stays with the caller). */
export function isStorableAccountGossip(acc: Record<string, unknown>, generation: number): boolean {
  if (acc.pub === null || acc.username === null) return false;
  if (typeof acc._gen === 'number' && acc._gen < generation) return false;
  return !!(acc.pub && acc.username);
}

export function serializeLegacyBlock(block: AccountBlock): Record<string, unknown> {
  return {
    hash: block.hash, accountPub: block.accountPub, index: block.index,
    type: block.type, previousHash: block.previousHash, balance: block.balance,
    timestamp: block.timestamp, signature: block.signature,
    recipient: block.recipient || '', amount: block.amount ?? 0,
    sendBlockHash: block.sendBlockHash || '', sendFrom: block.sendFrom || '',
    receiveAmount: block.receiveAmount ?? 0, faceMapHash: block.faceMapHash || '',
    contractData: block.contractData || '', contentCid: block.contentCid || '',
    updateData: block.updateData || '',
    relayCredentials: block.relayCredentials ? JSON.stringify(block.relayCredentials) : '',
  };
}

// ── Shape checks for topics the façade only re-emits ────────────────────────

type Rec = Record<string, unknown>;
export const isInboxSignal = (s: { sender?: string; blockHash?: string }): boolean => !!(s.sender && s.blockHash);
export const isStorageReceipt = (r: Rec): boolean => !!(r.providerPub && r.requesterPub && r.cid);
export const isCacheRequest = (r: Rec): boolean => !!(r.cid && r.uploaderPub && Array.isArray(r.targetProviders));
export const isDeleteRequest = (r: Rec): boolean => !!(Array.isArray(r.cids) && r.ownerPub && r.signature);
export const isReplaceRequest = (r: Rec): boolean => !!(r.oldCid && r.newCid && r.ownerPub && r.signature);
export const isFileAnnouncement = (a: Rec): boolean =>
  !!(a.cid && typeof a.sizeBytes === 'number' && a.uploaderPub && typeof a.timestamp === 'number');

// ── Peer addrs ──────────────────────────────────────────────────────────────

export function parsePeerAddrs(msg: { peerId?: string; addrs?: string[]; smokeAddr?: string }, selfPeerId: string):
  { peerId: string; addrs: string[]; smokeAddr?: string } | null {
  if (!msg.peerId || msg.peerId === selfPeerId || !Array.isArray(msg.addrs) || msg.addrs.length === 0) return null;
  return { peerId: msg.peerId, addrs: msg.addrs, smokeAddr: msg.smokeAddr };
}

// ── Relay announcements ─────────────────────────────────────────────────────

export function relayAnnouncePayload(addr: string, timestamp: number): string {
  return `relay-announce:${addr}:${timestamp}`;
}

export interface RelayAnnouncement {
  addr?: string; peerId?: string; timestamp?: number; pub?: string; signature?: string;
  signingPub?: string; faceVerifyUrl?: string;
}

/** A signed announcement dated further than this from our clock (either way) is a replay or junk. */
export const RELAY_ANNOUNCE_SKEW_MS = 10 * 60 * 1000;

/**
 * What a relay announcement may contribute: an address, and an announcer ONLY
 * when the announcer signed it.
 *
 * Unsigned announcements are still accepted — as an unconfirmed CANDIDATE
 * address the caller files at the lowest priority (KnownRelayTable.offerAnnounced),
 * never as attribution. Requiring a signature would buy nothing: the signer is
 * any keypair, not the relay's key and not checked against an identity, so it
 * costs an attacker one keygen; and the client's own forwarding (startup and
 * the 20-min re-gossip) relays other people's addresses it cannot re-sign. What
 * a signature DOES prove is who said it and when, so a signed announcement must
 * be fresh (±RELAY_ANNOUNCE_SKEW_MS) or a captured one replays forever, and an
 * unsigned one's `pub` is the sender's assertion and is dropped.
 *
 * ⚠ Address only. A relay's signing key and face-verify URL decide where a
 * RAW FACE DESCRIPTOR goes and whose attestation counts, so they come only
 * from the relay's own `/relay-info` — never from gossip (SCREENING.md §15).
 */
export async function acceptRelayAnnouncement(
  msg: RelayAnnouncement,
  verify: (signed: string, pub: string) => Promise<string | undefined> = verifySignature,
  now: number = Date.now(),
): Promise<{ addr: string; announcerPub: string } | null> {
  if (!msg.addr || typeof msg.addr !== 'string') return null;
  if (!relayPeerIdFromAddr(msg.addr)) return null;
  if (msg.signature && msg.pub) {
    // Cheap check first: a stale or undated signed announcement is never verified.
    if (typeof msg.timestamp !== 'number' || Math.abs(now - msg.timestamp) > RELAY_ANNOUNCE_SKEW_MS) return null;
    const result = await verify(msg.signature, msg.pub);
    if (result !== relayAnnouncePayload(msg.addr, msg.timestamp)) return null;
    return { addr: msg.addr, announcerPub: msg.pub };
  }
  return { addr: msg.addr, announcerPub: '' };
}
