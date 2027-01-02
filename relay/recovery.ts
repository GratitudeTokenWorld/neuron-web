/**
 * Recovery shares (pinVersion=3 custody split).
 * `${network}:${accountId}` → { accountId, nid, network, shareHex, ts, x?,
 *                               fails, lockedUntil }
 *
 * The third key factor (src/core/face-store.ts). Released ONLY on THIS
 * relay's own judgement of a live session (D14: as the judge of the whole
 * session or the checker of its own draw — relay/judge/service.ts), when the
 * descriptor IT computed matches the store-time nid binding, under a backoff no
 * client can reset (the browser lockout is cleared with site data). No endpoint
 * takes a descriptor from the client. Backoff state persists in the record.
 * Owns the share store and its dirty bit.
 */

import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
import { RECOVERY_SHARES_FILE } from './config.js';
import { durableSaver, readStoredList } from './persist.js';
import { pendingFaceUses } from './face-slots.js';
import { usernameRegistry } from './usernames.js';
import { humanDistance, matchesHuman } from './face.js';
import { checkAndRecordIp, ipReleaseLog, RELEASE_IP_MAX_PER_DAY } from './rate-limit.js';
import { forgetNetwork, ofNetwork } from './network-keys.js';

export interface RecoveryShareRecord {
  accountId: string; nid: string; network: string; shareHex: string; ts: number;
  /** This relay's Shamir x-coordinate (1..255); absent = legacy full-secret record. */
  x?: number;
  fails: number; lockedUntil: number;
}

export const recoveryShareStore = new Map<string, RecoveryShareRecord>();
/** Owner-only like the identity keys (persist.ts's default): this file turns a leaked PIN into an account. */
const saver = durableSaver(RECOVERY_SHARES_FILE, () => JSON.stringify([...recoveryShareStore.values()]));

export function markRecoverySharesDirty(): void { saver.mark(); }

export async function loadRecoveryShares() {
  for (const r of await readStoredList<RecoveryShareRecord>(RECOVERY_SHARES_FILE)) {
    recoveryShareStore.set(`${r.network}:${r.accountId}`, r);
  }
  console.log(`[Recovery] Loaded ${recoveryShareStore.size} recovery share(s)`);
}

/** On disk when it resolves: a custodian says it holds a share only then. */
export const saveRecoveryShares = (): Promise<void> => saver.save();

/** Wipe: shares go with the accounts they unlock — an orphaned third factor is pure attack surface. */
export function clearRecoveryShares(network?: string) { forgetNetwork(network, recoveryShareStore); saver.mark(); }

/**
 * The client's pin-crypto schedule (3 free, then 30 s·4^(n-4) for failure n,
 * capped at 24 h), enforced HERE where clearing IndexedDB cannot undo it.
 */
export function releaseBackoffMs(fails: number) {
  if (fails <= 3) return 0;
  return Math.min(86_400_000, Math.round(30_000 * Math.pow(4, fails - 4)));
}

/**
 * The signed payload of a share store. `x` is signed: renumbering it would
 * corrupt reconstruction silently.
 */
export function recoverySharePayload(accountId: string, network: string, x: number | undefined, share: string, ts: number) {
  return x !== undefined
    ? `recovery-share:${accountId}:${network}:${x}:${share}:${ts}`
    : `recovery-share:${accountId}:${network}:${share}:${ts}`;
}

/** The nid this relay bound to `accountId` at attestation time, if any. */
export function nidForAccount(network: string, accountId: string) {
  const pending = pendingFaceUses.get(`${network}:${accountId}`);
  if (pending?.nid) return pending.nid;
  // Attestation consumed (open block landed) → the persistent username registry
  // still maps the human: entries are { accountId, nid }.
  for (const [key, claim] of usernameRegistry) {
    if (ofNetwork(key, network) && claim.accountId === accountId && claim.nid) return claim.nid;
  }
  return null;
}

/**
 * ECDH-wrap the share to the client's ephemeral P-256 key: the relays speak
 * plain HTTP, and a share sniffed once is lost forever. Fresh relay ephemeral
 * per response; AES key = SHA-256(ECDH x-coordinate).
 */
export async function wrapShareForClient(shareHex: string, clientEphPubHex: string) {
  const subtle = globalThis.crypto.subtle;
  const clientPub = await subtle.importKey(
    'raw', hexToBytes(clientEphPubHex), { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: clientPub }, eph.privateKey, 256);
  const aesRaw = await subtle.digest('SHA-256', bits);
  const aes = await subtle.importKey('raw', aesRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, aes, hexToBytes(shareHex));
  const ephRaw = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
  return { ephPub: bytesToHex(ephRaw), iv: bytesToHex(iv), ct: bytesToHex(new Uint8Array(ct)) };
}

export interface WrappedShare { ephPub: string; iv: string; ct: string; x?: number; ts: number }

export type ReleaseGate = { ok: true } | { ok: false; error: string; retryAfterS?: number };

/**
 * May a recovery session for `accountId` start here? Asked at ticket, hello
 * and release time: a locked or absent share must not cost a person a whole
 * camera session to find out.
 */
export function releaseGate(accountId: string, network: string, now = Date.now()): ReleaseGate {
  const record = recoveryShareStore.get(`${network}:${accountId}`);
  if (!record) return { ok: false, error: 'no share for this account on this relay' };
  if (record.lockedUntil > now) {
    const retryAfterS = Math.ceil((record.lockedUntil - now) / 1000);
    return { ok: false, error: `locked - try again in ${retryAfterS}s`, retryAfterS };
  }
  return { ok: true };
}

/** A failed recovery judgement: one step up the backoff. Logged, so a refused owner can be told why. */
export function recordReleaseFailure(accountId: string, network: string, why: string, ip: string): void {
  const record = recoveryShareStore.get(`${network}:${accountId}`);
  if (!record) return;
  record.fails = (record.fails || 0) + 1;
  record.lockedUntil = Date.now() + releaseBackoffMs(record.fails);
  markRecoverySharesDirty();
  console.log(`[Recovery] release DENIED acct=${accountId.slice(0, 12)}… ip=${ip} fails=${record.fails} (${why})`);
}

export type ReleaseOutcome = { ok: true; share: WrappedShare } | { ok: false; error: string; retryAfterS?: number; refusal: 'gate' | 'rate' | 'face' };

/**
 * THE release gate (D14 recovery). `descriptor` is one THIS relay computed
 * from frames it analysed — the judge's sample average or the checker's own
 * canonical — never a client's. It must match, 1:1 on RAW descriptors at
 * MATCH_THRESHOLD (matchesHuman, CLAUDE.md gate list), the human this
 * share was bound to at store time. `ephPub` is the one in this relay's own
 * stored ticket. A mismatch steps the backoff.
 */
export async function releaseOnJudgement(o: {
  accountId: string; network: string; descriptor: number[]; ephPub: string; ip: string; role: string;
}): Promise<ReleaseOutcome> {
  const gate = releaseGate(o.accountId, o.network);
  if (!gate.ok) return { ...gate, refusal: 'gate' };
  if (!checkAndRecordIp(ipReleaseLog, o.ip, RELEASE_IP_MAX_PER_DAY)) {
    return { ok: false, error: `Rate limit: max ${RELEASE_IP_MAX_PER_DAY} release attempts per IP per 24h`, refusal: 'rate' };
  }
  const record = recoveryShareStore.get(`${o.network}:${o.accountId}`)!;
  const matchDist = record.nid ? humanDistance(o.descriptor, record.nid, o.network).toFixed(3) : 'none';
  if (!record.nid || !matchesHuman(o.descriptor, record.nid, o.network)) {
    recordReleaseFailure(o.accountId, o.network, `${o.role}: face does not match this account, matchDist=${matchDist}`, o.ip);
    return { ok: false, error: 'face does not match this account', refusal: 'face' };
  }
  record.fails = 0;
  record.lockedUntil = 0;
  markRecoverySharesDirty();
  // toLowerCase: @noble hexToBytes rejects uppercase hex.
  const wrapped = await wrapShareForClient(record.shareHex, o.ephPub.toLowerCase());
  console.log(`[Recovery] share released by ${o.role} acct=${o.accountId.slice(0, 12)}… matchDist=${matchDist} ip=${o.ip}${record.x ? ` x=${record.x}` : ' (legacy full share)'}`);
  // x + ts: the client combines only same-split shares (mixing yields garbage).
  return { ok: true, share: { ...wrapped, ...(record.x ? { x: record.x } : {}), ts: record.ts } };
}
