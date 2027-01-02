/**
 * Identity endpoints: the recovery-share store and status (`/recovery-share*`)
 * and the key-blob archive (`/keyblob`). Personhood attestation AND share
 * release are the D14 judge (`relay/judge/`, recovery.ts → releaseOnJudgement);
 * no endpoint here takes a descriptor from the client.
 * Security-critical — CLAUDE.md → Security-critical rules → Identity.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { verify as engineVerify } from '../src/engine/core/keys.js';
import {
  readJsonBody, networkHeader, networkParam,
  type ShareStoreRequest, type KeyBlobPostRequest,
} from './http-util.js';
import { getClientIp, checkAndRecordIp, ipBlobLog, BLOB_IP_MAX_PER_DAY } from './rate-limit.js';
import { recoveryShareStore, markRecoverySharesDirty, nidForAccount, recoverySharePayload, saveRecoveryShares } from './recovery.js';
import { archiveKeyBlob, findKeyBlob, saveKeyBlobs, type ArchiveBlobResult } from './keyblobs.js';

const notWritten = (res: ServerResponse): void => {
  res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify({ error: 'could not be stored here now - try again later' }));
};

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
  // store. Sources: an existing binding (never overwritten), else this
  // relay's OWN attestation of the account (pendingFaceUses /
  // usernameRegistry). Never a client-supplied descriptor (D14): a relay
  // that did not judge or check this account's open cannot become a custodian.
  const nid = existing?.nid ?? nidForAccount(network, accountId);
  if (!nid) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'no attested identity for this accountId on this relay' })); return;
  }
  const record = {
    // Lowercased: @noble hexToBytes throws on uppercase; an unreleasable share is account loss.
    accountId, nid, network, shareHex: share.toLowerCase(), ts,
    ...(x !== undefined ? { x } : {}),
    fails: existing?.fails ?? 0, lockedUntil: existing?.lockedUntil ?? 0,
  };
  recoveryShareStore.set(key, record);
  markRecoverySharesDirty();
  try { await saveRecoveryShares(); } catch (e) {
    console.error(`[Recovery] share NOT stored acct=${accountId.slice(0, 12)}…: ${(e as Error).message}`);
    // The one before it stands, as the owner is told: a share of a split that may have reached nobody else opens nothing.
    if (recoveryShareStore.get(key) === record) {
      if (existing) recoveryShareStore.set(key, { ...existing, fails: record.fails, lockedUntil: record.lockedUntil }); else recoveryShareStore.delete(key);
      markRecoverySharesDirty();
    }
    notWritten(res); return;
  }
  console.log(`[Recovery] share stored acct=${accountId.slice(0, 12)}… nid=${String(nid).slice(0, 8)}…`);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
}

export async function handleRecoveryShareStatus(req: IncomingMessage, res: ServerResponse) {
  // Which split's share do we hold? No secret: only x and the split's ts, so
  // a client can detect degraded redundancy. Not rate-limited: it leaks
  // less than /keyblob's 404/200 already does.
  const q = new URL(req.url!, 'http://localhost').searchParams;
  const network = networkParam(q);
  // The owner counts on what this says when it decides which relays to write to (recovery-share.ts).
  try { await saveRecoveryShares(); } catch { notWritten(res); return; }
  const rec = recoveryShareStore.get(`${network}:${String(q.get('accountId') || '')}`);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(rec ? { has: true, x: rec.x ?? null, ts: rec.ts } : { has: false }));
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
  // `stale` too: it may be the blob whose write failed a moment ago.
  if (result === 'stored' || result === 'stale') {
    try { await saveKeyBlobs(); } catch (e) { console.error(`[Archive] key-blob NOT stored: ${(e as Error).message}`); notWritten(res); return; }
  }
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
