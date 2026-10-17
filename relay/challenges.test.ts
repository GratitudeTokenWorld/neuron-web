import './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import {
  CHALLENGE_TTL_MS, MAX_CHALLENGE_SESSIONS, challengeSessions, consumeChallenge,
  issueChallenge, issueRecoveryChallenge, pruneExpired,
} from './challenges.js';
import { ipRecoveryChallengeLog, ipFaceChallengeLog, RECOVERY_CHALLENGE_IP_MAX_PER_DAY, FACE_CHALLENGE_IP_MAX_PER_DAY, sweepIpLogs } from './rate-limit.js';
import { handleFaceVerifyChallenge, handleRecoveryChallenge, handleRecoveryRelease } from './routes-identity.js';

/** A request from `ip` carrying an optional JSON body (readJsonBody reads it as a stream). */
function req(ip: string, body?: unknown) {
  const r = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as unknown as IncomingMessage;
  Object.assign(r, { socket: { remoteAddress: ip }, headers: {}, url: '/recovery-share/challenge', method: 'POST' });
  return r;
}

/** Captures status + body; `done` resolves on end(). */
function res() {
  let resolve!: () => void;
  const done = new Promise<void>(r => { resolve = r; });
  const out = {
    status: 0, body: '', headersSent: false, done,
    writeHead(code: number) { out.status = code; out.headersSent = true; return out; },
    end(b?: string) { out.body = b ?? ''; resolve(); return out; },
  };
  return out;
}
const asRes = (r: ReturnType<typeof res>) => r as unknown as ServerResponse;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});   // issueRecoveryChallenge logs every draw
  challengeSessions.clear();
  ipRecoveryChallengeLog.clear();
});

describe('challenge sessions — single use means GONE, expiry on every insert, a hard cap', () => {
  it('a consumed session is deleted, not flagged — it holds no memory until a prune', () => {
    const c = issueChallenge('203.0.113.1')!;
    expect(challengeSessions.has(c.challengeId)).toBe(true);
    consumeChallenge(c.challengeId);
    expect(challengeSessions.has(c.challengeId)).toBe(false);
  });

  it('expired sessions are dropped on the next insert at ANY size (the old prune ran only at size % 200 === 0)', () => {
    // 150 is not a multiple of 200; neither is 151 — the old prune never fired here.
    for (let i = 0; i < 150; i++) issueChallenge('203.0.113.1', 0);
    expect(challengeSessions.size).toBe(150);
    issueRecoveryChallenge('203.0.113.1', CHALLENGE_TTL_MS + 1);
    expect(challengeSessions.size).toBe(1);
  });

  it('keeps sessions still inside the TTL (the boundary matches the handlers: expired = age > TTL)', () => {
    issueChallenge('203.0.113.1', 0);
    pruneExpired(CHALLENGE_TTL_MS);
    expect(challengeSessions.size).toBe(1);
    pruneExpired(CHALLENGE_TTL_MS + 1);
    expect(challengeSessions.size).toBe(0);
  });

  it('refuses NEW sessions at the cap rather than evicting live ones, and recovers once they expire', () => {
    for (let i = 0; i < MAX_CHALLENGE_SESSIONS; i++) issueChallenge('203.0.113.1', 1_000);
    expect(challengeSessions.size).toBe(MAX_CHALLENGE_SESSIONS);
    expect(issueChallenge('203.0.113.2', 2_000)).toBeNull();
    expect(issueRecoveryChallenge('203.0.113.2', 2_000)).toBeNull();
    expect(challengeSessions.size).toBe(MAX_CHALLENGE_SESSIONS);
    // After the TTL the whole flood is pruned by the next issue.
    expect(issueRecoveryChallenge('203.0.113.2', 1_000 + CHALLENGE_TTL_MS + 1)).not.toBeNull();
    expect(challengeSessions.size).toBe(1);
  });
});

describe('POST /recovery-share/challenge — per-IP limited like the other identity endpoints', () => {
  it(`answers 200 up to ${RECOVERY_CHALLENGE_IP_MAX_PER_DAY} per IP per day, then 429 — and the 429 opens no session`, () => {
    for (let i = 0; i < RECOVERY_CHALLENGE_IP_MAX_PER_DAY; i++) {
      const r = res();
      handleRecoveryChallenge(req('203.0.113.7'), asRes(r));
      expect(r.status).toBe(200);
    }
    expect(challengeSessions.size).toBe(RECOVERY_CHALLENGE_IP_MAX_PER_DAY);
    const over = res();
    handleRecoveryChallenge(req('203.0.113.7'), asRes(over));
    expect(over.status).toBe(429);
    expect(challengeSessions.size).toBe(RECOVERY_CHALLENGE_IP_MAX_PER_DAY);
    // A different IP has its own bucket; loopback (dev, E2E) is exempt.
    const other = res();
    handleRecoveryChallenge(req('203.0.113.8'), asRes(other));
    expect(other.status).toBe(200);
    for (let i = 0; i < RECOVERY_CHALLENGE_IP_MAX_PER_DAY + 5; i++) {
      const r = res();
      handleRecoveryChallenge(req('127.0.0.1'), asRes(r));
      expect(r.status).toBe(200);
    }
  });

  it('answers 503 when the session store is full', () => {
    for (let i = 0; i < MAX_CHALLENGE_SESSIONS; i++) issueChallenge('203.0.113.1');
    const r = res();
    handleRecoveryChallenge(req('203.0.113.9'), asRes(r));
    expect(r.status).toBe(503);
  });

  it('its bucket is swept like the others (the IP-keyed map is outsider-sized)', () => {
    ipRecoveryChallengeLog.set('198.51.100.1', { count: 1, windowStart: 0 });
    sweepIpLogs();
    expect(ipRecoveryChallengeLog.has('198.51.100.1')).toBe(false);
  });
});

describe('POST /recovery-share/release — the session is deleted the moment it is presented', () => {
  it('a presented challenge is gone even when the release then fails, and cannot be replayed', async () => {
    const issued = res();
    handleRecoveryChallenge(req('203.0.113.20'), asRes(issued));
    const { challengeId } = JSON.parse(issued.body) as { challengeId: string };
    const body = { accountId: 'no-such-account', challengeId, ephPub: '04' + 'ab'.repeat(64), proof: {} };

    const first = res();
    await handleRecoveryRelease(req('203.0.113.20', body), asRes(first));
    await first.done;
    expect(first.status).toBe(404);                       // past the session check: no share stored
    expect(challengeSessions.has(challengeId)).toBe(false);

    const replay = res();
    await handleRecoveryRelease(req('203.0.113.20', body), asRes(replay));
    await replay.done;
    expect(replay.status).toBe(400);
    expect(JSON.parse(replay.body).error).toMatch(/invalid, used or expired/);
  });
});

describe('POST /face-verify/challenge — issuance is counted, not only verifications', () => {
  beforeEach(() => { challengeSessions.clear(); ipFaceChallengeLog.clear(); });

  it(`answers 200 up to ${FACE_CHALLENGE_IP_MAX_PER_DAY} per IP per day, then 429 — and the 429 opens no session`, () => {
    // The attestation cap counts only RECORDED verifications, so before this
    // bucket one IP could draw challenges without limit and fill the store.
    for (let i = 0; i < FACE_CHALLENGE_IP_MAX_PER_DAY; i++) {
      const r = res();
      handleFaceVerifyChallenge(req('198.51.100.7'), asRes(r));
      expect(r.status).toBe(200);
    }
    const over = res();
    handleFaceVerifyChallenge(req('198.51.100.7'), asRes(over));
    expect(over.status).toBe(429);
    expect(challengeSessions.size).toBe(FACE_CHALLENGE_IP_MAX_PER_DAY);
    const other = res();
    handleFaceVerifyChallenge(req('198.51.100.8'), asRes(other));
    expect(other.status).toBe(200);
  });
});
