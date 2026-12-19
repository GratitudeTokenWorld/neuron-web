import './test-data-dir.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { verifyAttestation, MAX_ATTESTATION_TTL_MS, type TypedAttestation } from '../src/engine/core/attestation.js';
import { deriveCommitment } from '../src/engine/core/identity.js';
import { challengeSessions, issueChallenge } from './challenges.js';
import { computeFaceMapHash, faceDB, setFaceDB } from './face.js';
import { pendingFaceUses, releaseStaleFaceUses, FACE_USE_TTL_MS } from './face-slots.js';
import { ipVerifyLog } from './rate-limit.js';
import { handleFaceVerify } from './routes-identity.js';

/**
 * POST /face-verify/verify: attestation v2 (D0) and the F1 slot binding — a
 * face slot belongs to the first account key attested for it.
 */

const attester = generateKeyPair();
const face = Array.from({ length: 128 }, (_, i) => Math.sin(i) / 2);
let ipN = 0;

function req(network: string, body: unknown) {
  const r = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
  Object.assign(r, { socket: { remoteAddress: `198.51.100.${++ipN % 250}` }, headers: { 'x-network': network }, url: '/face-verify/verify', method: 'POST' });
  return r;
}

async function verify(network: string, accountId: string, descriptor = face) {
  const { challengeId } = issueChallenge('203.0.113.1')!;
  let status = 0, body = '';
  const res = { writeHead(c: number) { status = c; return res; }, end(b?: string) { body = b ?? ''; return res; } };
  await handleFaceVerify(req(network, { descriptor, faceMapHash: await computeFaceMapHash(descriptor), accountId, challengeId }),
    res as unknown as ServerResponse, attester);
  return { status, json: JSON.parse(body || '{}') as { nullifier?: string; attestation?: TypedAttestation; error?: string } };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  setFaceDB([]);
  pendingFaceUses.clear();
  challengeSessions.clear();
  ipVerifyLog.clear();
});

describe('attestation v2 at issue', () => {
  it('binds the account key and the network, for one challenge TTL on the relay clock', async () => {
    const k = generateKeyPair();
    const before = Date.now();
    const { status, json } = await verify('testnet', k.pub);
    expect(status).toBe(200);
    const att = json.attestation!;
    const claim = deriveCommitment(json.nullifier!, k.pub);
    expect(verifyAttestation(att, { network: 'testnet', accountId: k.pub }, claim)).toBe(true);
    expect(verifyAttestation(att, { network: 'mainnet', accountId: k.pub }, claim)).toBe(false);
    expect(verifyAttestation(att, { network: 'testnet', accountId: generateKeyPair().pub }, claim)).toBe(false);
    expect(att.issuedAt).toBeGreaterThanOrEqual(before);
    expect(att.expiresAt - att.issuedAt).toBe(MAX_ATTESTATION_TTL_MS);
  });

  it('refuses an accountId that is not an engine public key', async () => {
    expect((await verify('testnet', '__proto__')).status).toBe(400);
  });
});

describe('F1: a face slot is bound to the first account key (D0)', () => {
  it('after the provisional TTL, the same face cannot be attested for a second key (mainnet, FACE_MAX 1)', async () => {
    const k1 = generateKeyPair();
    expect((await verify('mainnet', k1.pub)).status).toBe(200);
    releaseStaleFaceUses(Date.now() + FACE_USE_TTL_MS + 60_000);   // the open never landed
    const second = await verify('mainnet', generateKeyPair().pub);
    expect(second.status).toBe(429);
    expect(second.json.error).toMatch(/face limit/i);
  });

  it('the same key retrying reuses its slot and its nullifier', async () => {
    const k1 = generateKeyPair();
    const first = await verify('mainnet', k1.pub);
    releaseStaleFaceUses(Date.now() + FACE_USE_TTL_MS + 60_000);
    const retry = await verify('mainnet', k1.pub);
    expect(retry.status).toBe(200);
    expect(retry.json.nullifier).toBe(first.json.nullifier);
    expect(faceDB()[0]!.count).toBe(1);
  });

  it('testnet: retries are free, distinct keys spend slots up to FACE_MAX', async () => {
    const [a, b, c, d] = [generateKeyPair(), generateKeyPair(), generateKeyPair(), generateKeyPair()];
    for (const k of [a, a, b, a, c]) expect((await verify('testnet', k.pub)).status).toBe(200);
    expect(faceDB()[0]!.count).toBe(3);
    expect((await verify('testnet', d.pub)).status).toBe(429);
    const nids = await Promise.all([a, b, c].map(async k => (await verify('testnet', k.pub)).json.nullifier));
    expect(new Set(nids).size).toBe(3);
  });
});
