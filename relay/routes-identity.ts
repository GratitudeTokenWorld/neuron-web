/**
 * Identity endpoints: the recovery-share custodian (`/recovery-share*`) and
 * the key-blob archive (`/keyblob`). Personhood attestation is the D14 judge
 * (`relay/judge/`); the client-descriptor `/face-verify/verify` is gone.
 * Security-critical — CLAUDE.md → Security-critical rules → Identity.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { verify as engineVerify } from '../src/engine/core/keys.js';
import { verifyTrajectory } from '../src/core/recovery-challenge.js';
import {
  readJsonBody, networkHeader, networkParam,
  type ShareStoreRequest, type ShareReleaseRequest, type KeyBlobPostRequest,
} from './http-util.js';
import {
  getClientIp, checkAndRecordIp, ipReleaseLog, ipBlobLog, ipRecoveryChallengeLog,
  RELEASE_IP_MAX_PER_DAY, BLOB_IP_MAX_PER_DAY, RECOVERY_CHALLENGE_IP_MAX_PER_DAY,
} from './rate-limit.js';
import { CHALLENGE_TTL_MS, challengeSessions, consumeChallenge, issueRecoveryChallenge } from './challenges.js';
import { findMatchingFace, validateDescriptor } from './face.js';
import {
  recoveryShareStore, markRecoverySharesDirty, nidForAccount, recoverySharePayload,
  releaseBackoffMs, wrapShareForClient,
} from './recovery.js';
import { archiveKeyBlob, findKeyBlob, type ArchiveBlobResult } from './keyblobs.js';

export async function handleRecoveryShareStore(req: IncomingMessage, res: ServerResponse) {
  // Store a recovery share. Signed by the accountId's engine key (an
  // unsigned overwrite would be account-loss DoS); newest ts wins, so a
  // replay cannot undo a rotation. `x` (1..255): this relay's Shamir
  // x-coordinate; absent = legacy full-secret record.
  let body: ShareStoreRequest;
  try { body = await readJsonBody(req) as ShareStoreRequest; } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: (e as Error).message })); return;
  }
  const { accountId, share, ts, sig, x } = body;
  const network = networkHeader(req);
  if (typeof accountId !== 'string' || !/^0[23][0-9a-f]{64}$/i.test(accountId)
    || typeof share !== 'string' || !/^[0-9a-f]{64}$/i.test(share)
    || typeof ts !== 'number' || typeof sig !== 'string'
    || (x !== undefined && (!Number.isInteger(x) || x < 1 || x > 255))) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'accountId, share (32-byte hex), ts, sig (and optional x 1..255) required' })); return;
  }
  // x is signed: renumbering it would corrupt reconstruction silently.
  const payload = recoverySharePayload(accountId, network, x, share, ts);
  let sigOk = false;
  try { sigOk = engineVerify(sig, payload, accountId); } catch { /* bad sig */ }
  if (!sigOk) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid signature' })); return;
  }
  const key = `${network}:${accountId}`;
  const existing = recoveryShareStore.get(key);
  if (existing && existing.ts >= ts) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'stale ts (replay?)' })); return;
  }
  // Bind the human (nid) the release gate will match against; no nid, no
  // store. Sources in order: (1) an existing binding, never overwritten;
  // (2) this relay's own attestation (pendingFaceUses / usernameRegistry);
  // (3) a live descriptor matched against this face DB — lets an account
  // heal onto a relay that was down at creation. Safe: the store is
  // account-signed, so a caller can only bind their OWN account.
  let nid = existing?.nid ?? nidForAccount(accountId);
  if (!nid && validateDescriptor(body.descriptor)) {
    const matched = findMatchingFace(body.descriptor, network);
    if (matched?.nid) {
      nid = matched.nid;
      console.log(`[Recovery] bound acct=${accountId.slice(0, 12)}… to known nid=${String(nid).slice(0, 8)}… via live descriptor`);
    }
  }
  if (!nid) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'no attested identity for this accountId on this relay' })); return;
  }
  recoveryShareStore.set(key, {
    // Lowercased: @noble hexToBytes throws on uppercase; an unreleasable share is account loss.
    accountId, nid, network, shareHex: share.toLowerCase(), ts,
    ...(x !== undefined ? { x } : {}),
    fails: existing?.fails ?? 0, lockedUntil: existing?.lockedUntil ?? 0,
  });
  markRecoverySharesDirty();
  console.log(`[Recovery] share stored acct=${accountId.slice(0, 12)}… nid=${String(nid).slice(0, 8)}…`);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
}

export function handleRecoveryShareStatus(req: IncomingMessage, res: ServerResponse) {
  // Which split's share do we hold? No secret: only x and the split's ts, so
  // a client can detect degraded redundancy. Not rate-limited: it leaks
  // less than /keyblob's 404/200 already does.
  const q = new URL(req.url!, 'http://localhost').searchParams;
  const network = networkParam(q);
  const rec = recoveryShareStore.get(`${network}:${String(q.get('accountId') || '')}`);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(rec ? { has: true, x: rec.x ?? null, ts: rec.ts } : { has: false }));
}

/** At MAX_CHALLENGE_SESSIONS: refuse new sessions rather than evict live ones (challenges.ts). */
function challengeStoreFull(res: ServerResponse) {
  res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '60' });
  res.end(JSON.stringify({ error: 'too many open challenges on this relay - retry shortly' }));
}

export function handleRecoveryChallenge(req: IncomingMessage, res: ServerResponse) {
  // Draw THIS relay's single-use ordered action sequence (challenges.ts).
  // Unauthenticated (the caller has nothing to sign with yet), so it is
  // per-IP counted like the other identity endpoints: each draw holds a
  // session for up to CHALLENGE_TTL_MS.
  const ip = getClientIp(req);
  if (!checkAndRecordIp(ipRecoveryChallengeLog, ip, RECOVERY_CHALLENGE_IP_MAX_PER_DAY)) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Rate limit: max ${RECOVERY_CHALLENGE_IP_MAX_PER_DAY} recovery challenges per IP per 24h` })); return;
  }
  const challenge = issueRecoveryChallenge(ip);
  if (!challenge) { challengeStoreFull(res); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(challenge));
}

export async function handleRecoveryRelease(req: IncomingMessage, res: ServerResponse) {
  // THE gate: release only to a live face matching the bound nid, under a
  // backoff that lives here, not in the attacker's browser storage.
  const ip = getClientIp(req);
  let body: ShareReleaseRequest;
  try { body = await readJsonBody(req) as ShareReleaseRequest; } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: (e as Error).message })); return;
  }
  const { accountId, challengeId, proof, ephPub } = body;
  const network = networkHeader(req);
  if (typeof accountId !== 'string' || typeof ephPub !== 'string' || !/^04[0-9a-f]{128}$/i.test(ephPub)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'accountId and ephPub (uncompressed P-256 hex) required' })); return;
  }
  // A single-use RECOVERY challenge this relay drew. Not IP-bound; the per-IP
  // cap and per-account backoff are the enforced limits.
  const sessionKey = String(challengeId || '');
  const session = challengeSessions.get(sessionKey);
  if (!session || session.type !== 'recovery' || !Array.isArray(session.sequence)
    || Date.now() - session.createdAt > CHALLENGE_TTL_MS) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid, used or expired recovery challengeId' })); return;
  }
  // Spent on presentation, before any check that can fail: one draw, one try.
  // Deleted, not flagged — a used session must not hold memory until a prune.
  consumeChallenge(sessionKey);
  if (!checkAndRecordIp(ipReleaseLog, ip, RELEASE_IP_MAX_PER_DAY)) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Rate limit: max ${RELEASE_IP_MAX_PER_DAY} release attempts per IP per 24h` })); return;
  }
  const record = recoveryShareStore.get(`${network}:${accountId}`);
  if (!record) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'no share for this account on this relay' })); return;
  }
  if (record.lockedUntil > Date.now()) {
    const retryAfterS = Math.ceil((record.lockedUntil - Date.now()) / 1000);
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterS) });
    res.end(JSON.stringify({ error: `locked - try again in ${retryAfterS}s`, retryAfterS })); return;
  }
  const fail = async (msg: string) => {
    record.fails = (record.fails || 0) + 1;
    record.lockedUntil = Date.now() + releaseBackoffMs(record.fails);
    markRecoverySharesDirty();
    console.log(`[Recovery] release DENIED acct=${accountId.slice(0, 12)}… ip=${ip} fails=${record.fails} (${msg})`);
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: msg }));
  };
  // 1. Trajectory vs THIS challenge's draw (recovery-challenge.ts); every
  //    rejection reason is logged for the refused owner.
  const verdict = verifyTrajectory(session.sequence, proof);
  if (!verdict.ok) { await fail(`trajectory rejected: ${verdict.reason}`); return; }
  // 2. EVERY descriptor must match the bound nid (read-only — not an
  //    enrollment), closing the splice of a victim photo as neutral plus
  //    the attacker's own face performing the actions.
  for (const d of [proof.neutralDescriptor, ...proof.actions.map((a) => a.descriptor)]) {
    const matched = findMatchingFace(d, network);
    if (!matched || !matched.nid || matched.nid !== record.nid) {
      await fail('face does not match this account'); return;
    }
  }
  record.fails = 0;
  record.lockedUntil = 0;
  markRecoverySharesDirty();
  // toLowerCase: @noble hexToBytes rejects uppercase hex.
  const wrapped = await wrapShareForClient(record.shareHex, ephPub.toLowerCase());
  console.log(`[Recovery] share released acct=${accountId.slice(0, 12)}… ip=${ip}${record.x ? ` x=${record.x}` : ' (legacy full share)'}`);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  // x + ts: the client combines only same-split shares (mixing yields garbage).
  res.end(JSON.stringify({ ...wrapped, ...(record.x ? { x: record.x } : {}), ts: record.ts }));
}

export async function handleKeyBlobPost(req: IncomingMessage, res: ServerResponse) {
  // The owner POSTs its SIGNED blob to the relays it knows; nobody else receives it (G3).
  const ip = getClientIp(req);
  if (!checkAndRecordIp(ipBlobLog, ip, BLOB_IP_MAX_PER_DAY)) {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Rate limit: max ${BLOB_IP_MAX_PER_DAY} blob writes per IP per 24h` })); return;
  }
  let body: KeyBlobPostRequest;
  try { body = await readJsonBody(req) as KeyBlobPostRequest; } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: (e as Error).message })); return;
  }
  const network = networkHeader(req);
  // Owner-signed, name-bound, bounded — the rules live in keyblobs.ts.
  const result = archiveKeyBlob(body?.blob, network);
  const [status, error] = KEY_BLOB_REPLY[result];
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(error ? { error } : { ok: true, stored: result === 'stored' }));
}

/** POST /keyblob outcome → HTTP status (+ error). `stale` is the owner's own older copy: not an error. */
const KEY_BLOB_REPLY: Record<ArchiveBlobResult, [number, string?]> = {
  stored: [200],
  stale: [200],
  disabled: [200],
  malformed: [400, 'blob{pub (engine id), username (lower-case), encryptedKeys, updatedAt|createdAt} required'],
  future: [400, 'blob timestamp is in the future'],
  'bad-signature': [403, 'blob.sig must be the account key\'s signature over the blob'],
  'name-taken': [409, 'username belongs to another account'],
};

export function handleKeyBlobGet(req: IncomingMessage, res: ServerResponse) {
  // Recovery blob fetch (query params, no preflight). The per-IP limit is
  // friction against crawlers, not the boundary: a v3 blob alone opens nothing.
  const ip = getClientIp(req);
  if (!checkAndRecordIp(ipBlobLog, ip, BLOB_IP_MAX_PER_DAY)) {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: `Rate limit: max ${BLOB_IP_MAX_PER_DAY} blob fetches per IP per 24h` })); return;
  }
  const url = new URL(req.url!, 'http://localhost');
  const network = networkParam(url.searchParams);
  const username = (url.searchParams.get('username') || '').trim().toLowerCase();
  const pub = url.searchParams.get('pub') || '';
  const best = findKeyBlob(network, pub, username);
  if (!best) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'no blob' })); return;
  }
  const { network: _n, ...blobOut } = best;
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(blobOut));
}
