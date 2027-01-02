/**
 * Per-IP limiting: who the client is (getClientIp / isTrustedProxy), who is
 * exempt (isLoopbackIp), and the in-memory windows — attestation, recovery
 * release, recovery challenges, key-blob traffic (per day), presence and
 * calibration results (per minute). Owns the IP-keyed maps.
 *
 * In-memory: a relay restart resets every window.
 */

import type { IncomingMessage } from 'http';
import { sweepExpiredWindows, windowExpired } from '../src/engine/net/window-limiter.js';
import type { WindowEntry } from '../src/engine/net/window-limiter.js';
import { TRUSTED_PROXIES, dlog } from './config.js';

export const IP_WINDOW_MS = 24 * 60 * 60 * 1000;
// Per-IP attestations per 24h — with FACE_MAX, the relay's Sybil defence.
// In-memory: a relay restart resets it; only loopback is exempt (isLoopbackIp).
export const IP_MAX_PER_DAY = { testnet: 24, mainnet: 12 };

// Per-IP caps for recovery, separate from enrollment so neither burns the
// other's quota. In-memory, loopback exempt. Release (a judged recovery
// session reaching a custodian's match, recovery.ts → releaseOnJudgement) is
// the tighter: it is the gate an attacker must pass.
export const RELEASE_IP_MAX_PER_DAY = 30;
export const BLOB_IP_MAX_PER_DAY = 60;
// Judge tickets (`POST /judge/ticket`, D14 — open and recovery alike): one per relay per attempt, and
// each is a pick a client may discard to try for another — so this cap is what
// bounds judge shopping (ARCHITECTURE §10.6). Keyed by ipBucket (/64 for IPv6).
// 40 = WOTLK.FUN's tickets per account per hour, here per address per DAY.
export const JUDGE_TICKET_IP_MAX_PER_DAY = 40;

// Presence (relay/presence.ts, DECISIONS.md D8) is ROUTING traffic, asked on
// every provider-discovery poll and before a read, so it is limited per
// minute, not per day. ASSUMED, not measured: a holder posts once per stats
// period and on a few events; an asker names ≤ 64 accounts per GET, so 120 GETs
// a minute is a whole discovery page every half second from one address.
export const PRESENCE_IP_WINDOW_MS = 60 * 1000;
export const PRESENCE_POST_IP_MAX = 30;
export const PRESENCE_GET_IP_MAX = 120;

// Calibration results (relay/calibration.ts, DECISIONS.md D11) ride the same
// per-minute window as presence, which they mirror. ASSUMED, not measured: a
// prober posts one result per calibration, one provider per spot-check sweep;
// an asker names ≤ 64 providers per GET, about the holders of its own content.
export const CALIBRATION_POST_IP_MAX = 30;
export const CALIBRATION_GET_IP_MAX = 60;

// Holder lists (relay/holder-lists.ts, D32 (a)). ASSUMED: an owner posts at most
// 20 a minute (holder-list-publisher.ts), so three devices behind one address fit.
export const HOLDER_LIST_POST_IP_MAX = 60;

/** ip → { count, windowStart } */
export const ipVerifyLog = new Map<string, WindowEntry>();
export const ipReleaseLog = new Map<string, WindowEntry>();   // ip → { count, windowStart }
export const ipBlobLog = new Map<string, WindowEntry>();      // ip → { count, windowStart }
export const ipJudgeTicketLog = new Map<string, WindowEntry>();   // ipBucket → { count, windowStart }
export const ipPresencePostLog = new Map<string, WindowEntry>();   // per PRESENCE_IP_WINDOW_MS
export const ipPresenceGetLog = new Map<string, WindowEntry>();    // per PRESENCE_IP_WINDOW_MS
export const ipCalibrationPostLog = new Map<string, WindowEntry>(); // per PRESENCE_IP_WINDOW_MS
export const ipCalibrationGetLog = new Map<string, WindowEntry>();  // per PRESENCE_IP_WINDOW_MS
/** `GET /seats` (hourly) and `POST /check-result` (one a check) together; a home may have several devices. */
export const DAY_CHECK_IP_MAX = 30;
export const ipDayCheckLog = new Map<string, WindowEntry>();        // per PRESENCE_IP_WINDOW_MS
/** `POST /lines` (about one a day), `POST /shelf` (hourly until all relays have it) and the relays' own checks together. ASSUMED. */
export const DAY_PAY_IP_MAX = 30;
export const ipDayPayLog = new Map<string, WindowEntry>();          // per PRESENCE_IP_WINDOW_MS
/** `GET /my-pay`, as many but counted apart: looking at one's pay must not use up what earns it (S89). */
export const ipMyPayLog = new Map<string, WindowEntry>();           // per PRESENCE_IP_WINDOW_MS
/** `GET /open-log`: an auditor asks for some tens of leaves. Other relays are not counted (open-log.ts). */
export const OPEN_LOG_IP_MAX = 60;
export const ipOpenLogLog = new Map<string, WindowEntry>();         // per PRESENCE_IP_WINDOW_MS
/** `POST /vote` and `GET /votes`: some tries a day for each account of a home. */
export const VOTE_IP_MAX = 60, VOTES_IP_MAX = 60;
export const ipVoteLog = new Map<string, WindowEntry>();            // per PRESENCE_IP_WINDOW_MS
export const ipVotesLog = new Map<string, WindowEntry>();           // per PRESENCE_IP_WINDOW_MS
/** `POST /label`; and `GET /labels` and `GET /my-labels` together. */
export const LABEL_IP_MAX = 60, LABELS_IP_MAX = 60;
export const ipLabelLog = new Map<string, WindowEntry>();           // per PRESENCE_IP_WINDOW_MS
export const ipLabelsLog = new Map<string, WindowEntry>();          // per PRESENCE_IP_WINDOW_MS
/** Notes while a device is added (link.ts): each side writes one, and asks every two seconds, maybe from one home. */
export const LINK_POST_IP_MAX = 20, LINK_GET_IP_MAX = 150;
export const ipLinkPostLog = new Map<string, WindowEntry>();        // per PRESENCE_IP_WINDOW_MS
export const ipLinkGetLog = new Map<string, WindowEntry>();         // per PRESENCE_IP_WINDOW_MS
export const ipHolderListPostLog = new Map<string, WindowEntry>();  // per PRESENCE_IP_WINDOW_MS
/** Checkpoint cosign requests per IP per minute: each may cost the relay a ledger rebuild (relay/checkpoints.ts). */
export const CHECKPOINT_IP_MAX = 10;
export const ipCheckpointLog = new Map<string, WindowEntry>();      // per PRESENCE_IP_WINDOW_MS
/** `GET /judge/held` per IP per minute: a peer's release sweep asks ≤ 16 a minute (face-slots.ts). */
export const HELD_IP_MAX = 60;
export const ipHeldLog = new Map<string, WindowEntry>();            // per PRESENCE_IP_WINDOW_MS
/** `GET /head-proof` and `GET /token` together: one for each payment taken, so a shop's till asks a few a second at most (ASSUMED). Each walks a whole chain. */
export const PROOF_IP_MAX = 300;
export const ipProofLog = new Map<string, WindowEntry>();           // per PRESENCE_IP_WINDOW_MS
/** `GET /outcome` per IP per minute: each costs a signature; a peer's reconcile sweep asks ≤ 64 per 5 min (send-outcomes.ts). */
export const OUTCOME_IP_MAX = 120;
export const ipOutcomeLog = new Map<string, WindowEntry>();         // per PRESENCE_IP_WINDOW_MS

/**
 * Sweep the IP-keyed limiter maps: their size is a number the abuser picks
 * (an IPv6 /64 is 2^64 keys) — SCREENING.md §1. Dropping an expired window
 * cannot change a decision (window-limiter.test.ts). On a timer, never per
 * request (that would put O(entries) on the hot path).
 */
export const IP_LOG_SWEEP_MS = 10 * 60 * 1000;
export function sweepIpLogs() {
  const dropped = sweepExpiredWindows(ipVerifyLog, IP_WINDOW_MS)
    + sweepExpiredWindows(ipReleaseLog, IP_WINDOW_MS)
    + sweepExpiredWindows(ipBlobLog, IP_WINDOW_MS)
    + sweepExpiredWindows(ipJudgeTicketLog, IP_WINDOW_MS)
    + sweepExpiredWindows(ipPresencePostLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipPresenceGetLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipCalibrationPostLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipCalibrationGetLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipDayCheckLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipDayPayLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipMyPayLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipOpenLogLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipVoteLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipVotesLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipLabelLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipLabelsLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipLinkPostLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipLinkGetLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipHolderListPostLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipCheckpointLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipHeldLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipOutcomeLog, PRESENCE_IP_WINDOW_MS)
    + sweepExpiredWindows(ipProofLog, PRESENCE_IP_WINDOW_MS);
  if (dropped > 0) {
    dlog(`[Limits] swept ${dropped} expired IP window(s) — `
      + `${ipVerifyLog.size + ipReleaseLog.size + ipBlobLog.size + ipJudgeTicketLog.size
        + ipPresencePostLog.size + ipPresenceGetLog.size + ipCalibrationPostLog.size + ipCalibrationGetLog.size
        + ipHolderListPostLog.size + ipCheckpointLog.size + ipHeldLog.size + ipOutcomeLog.size} live`);
  }
}

/**
 * The client address every per-IP limit keys on, including the attestation cap
 * (the relay's Sybil defence). `X-Forwarded-For` is honoured ONLY from loopback
 * or TRUSTED_PROXIES: from anyone, a fresh value per request was an unlimited
 * supply of rate-limit buckets.
 */
export function isTrustedProxy(addr: string, trusted: ReadonlySet<string> = TRUSTED_PROXIES) {
  const a = (addr || '').replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1' || trusted.has(a);
}
export function getClientIp(
  req: Pick<IncomingMessage, 'socket' | 'headers'>,
  trusted: ReadonlySet<string> = TRUSTED_PROXIES,
) {
  const peer = req.socket?.remoteAddress || '';
  const fwd = isTrustedProxy(peer, trusted) ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return (fwd || peer).replace(/^::ffff:/, '') || 'unknown';
}

/**
 * The bucket a per-address judge limit keys on: an IPv4 address as is, an IPv6
 * address by its /64 — one subscriber's allocation, 2^64 addresses that would
 * otherwise each be a fresh bucket (d0-d14 §5 "one live check per IP (/64)").
 */
export function ipBucket(ip: string): string {
  const a = ip.replace(/^::ffff:/i, '');
  if (!a.includes(':') || isLoopbackIp(a)) return a;   // a /64 would hide ::1 from the loopback exemption
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  const full = tail !== undefined ? [...h, ...new Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full.slice(0, 4).map(x => (parseInt(x || '0', 16) || 0).toString(16)).join(':') + '::/64';
}

/**
 * Only LOOPBACK is exempt from per-IP limits — the dev stack (browser → Vite
 * proxy → relay on one machine) and E2E, which mint accounts back to back.
 * Narrowed from every RFC1918 range plus 'unknown' (SCREENING.md → S21): that
 * exempted every LAN client of a relay on a home or office network from the
 * attestation cap, which with FACE_MAX is the relay's whole Sybil defence.
 * 'unknown' (no socket address) is deliberately NOT here: it is LIMITED, as
 * one bucket shared by every such request, never a free pass.
 * (Who may set X-Forwarded-For is a different question — isTrustedProxy.)
 */
export function isLoopbackIp(ip: string) {
  const a = ip.replace(/^::ffff:/i, '');
  return a === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

/** Check-and-count in one step (recovery release, key blobs, presence); false = over the cap. */
export function checkAndRecordIp(
  log: Map<string, WindowEntry>, ip: string, max: number, now = Date.now(), windowMs = IP_WINDOW_MS,
) {
  if (isLoopbackIp(ip)) return true;
  const entry = log.get(ip);
  if (!entry || windowExpired(entry, windowMs, now)) {
    log.set(ip, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count++;
  return true;
}

/**
 * The attestation cap, CHECKED only: an attempt is counted by
 * recordIpVerification once every other check has passed.
 */
export function checkIpLimit(ip: string, network: keyof typeof IP_MAX_PER_DAY, now = Date.now()) {
  if (isLoopbackIp(ip)) return true; // local dev never limited
  const max = IP_MAX_PER_DAY[network] ?? IP_MAX_PER_DAY.testnet;
  const entry = ipVerifyLog.get(ip);
  if (windowExpired(entry, IP_WINDOW_MS, now)) return true;
  return entry!.count < max;
}

export function recordIpVerification(ip: string, now = Date.now()) {
  const entry = ipVerifyLog.get(ip);
  if (!entry || windowExpired(entry, IP_WINDOW_MS, now)) {
    ipVerifyLog.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count++;
  }
}
