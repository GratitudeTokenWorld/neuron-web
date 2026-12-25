import '../test-data-dir.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPair } from '../../src/engine/core/keys.js';
import { newRequestId, requestCommitOf, signTicketRequest } from '../../src/core/judge-protocol.js';
import { euclideanDistance, faceDB, findMatchingFace, setFaceDB, FACE_MATCH_THRESHOLD } from '../face.js';
import { rebindFace, rebindGate, REBIND_RETRY_MS, REBIND_SPACING_MS } from '../face-rebind.js';
import { attestFace } from '../attest.js';
import { pendingFaceUses } from '../face-slots.js';
import { ipJudgeTicketLog, ipReleaseLog, ipVerifyLog } from '../rate-limit.js';
import { recoveryShareStore, releaseOnJudgement } from '../recovery.js';
import { createJudgeService, type JudgeService } from './service.js';
import { devSyntheticJudgement, judgeSession, requestTickets, spotCheck, type JudgeTickets, type JudgeUi } from '../../src/network/judge-client.js';
import { PERSONHOOD_JUDGED, PERSONHOOD_JUDGED_VERSION } from '../../src/engine/core/attestation.js';
import { FakeAnalyzer, ScriptedPerson, descriptorOf } from './judge-fixtures.test-util.js';
import { FACE_MODEL } from '../../src/core/face/sface.js';

/**
 * Face rebind (S41 (e)), attacked. `who` is continuous in the fake descriptor (descriptorOf),
 * so 1 → 1.1 is one person ageing (match), 1 → 1.2 is past MATCH_THRESHOLD, and 2 is someone else.
 */
const NET = 'testnet';
const owner = generateKeyPair();
const other = generateKeyPair();
const DAY = 24 * 60 * 60 * 1000;
const T0 = 1_800_000_000_000;
const face = (who: number) => descriptorOf(who);
const rebind = (who: number, now: number, accountId = owner.pub) => rebindFace({ accountId, network: NET, descriptor: face(who), role: 'test' }, now);
const ownerFace = () => faceDB()[0]!;

function reset() {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  setFaceDB([
    { model: FACE_MODEL, descriptor: face(1), count: 1, network: NET, nid: 'nid-a', bound: { [owner.pub]: 0 } },
    { model: FACE_MODEL, descriptor: face(2), count: 1, network: NET, nid: 'nid-b', bound: { [other.pub]: 0 } },
  ]);
  for (const m of [recoveryShareStore, pendingFaceUses, ipVerifyLog, ipJudgeTicketLog, ipReleaseLog]) m.clear();
}
beforeEach(reset);

describe('the scale these tests rest on', () => {
  it('1.1 is the same person as 1, 1.2 is not', () => {
    expect(euclideanDistance(face(1), face(1.1))).toBeLessThan(FACE_MATCH_THRESHOLD);
    expect(euclideanDistance(face(1), face(1.2))).toBeGreaterThan(FACE_MATCH_THRESHOLD);
  });
});

describe('the rule', () => {
  it('an aged face is added, and recovery then matches it where it did not before', async () => {
    const release = (who: number) => releaseOnJudgement({
      accountId: owner.pub, network: NET, descriptor: face(who), ephPub: ephPub, ip: '9.9.9.9', role: 'test',
    });
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']) as CryptoKeyPair;
    const ephPub = Array.from(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))).map(b => b.toString(16).padStart(2, '0')).join('');
    recoveryShareStore.set(`${NET}:${owner.pub}`, { accountId: owner.pub, nid: 'nid-a', network: NET, shareHex: 'ab'.repeat(32), ts: 1, x: 1, fails: 0, lockedUntil: 0 });
    expect(await release(1.2)).toMatchObject({ ok: false, refusal: 'face' });
    expect(await rebind(1.1, T0)).toEqual({ ok: true });
    expect(await release(1.2)).toMatchObject({ ok: true });
    expect(await release(1)).toMatchObject({ ok: true });
  });

  it('a thief with the account key cannot swap in their own face', async () => {
    expect(await rebind(2, T0)).toMatchObject({ ok: false, refusal: 'face' });
    expect(await rebind(1.2, T0)).toMatchObject({ ok: false, refusal: 'face' });
    expect(ownerFace().recent).toBeUndefined();
  });

  it('the original face still counts after a rebind, so no one gets a second human slot from it', async () => {
    await rebind(1.12, T0);
    expect(euclideanDistance(face(0.9), face(1.12))).toBeGreaterThan(FACE_MATCH_THRESHOLD); // new to a replaced face
    expect(findMatchingFace(face(0.9), NET)).toBe(ownerFace());
    expect(faceDB()).toHaveLength(2);
  });

  it('a face nearer to another human than to the account\'s own is refused, even within the threshold', async () => {
    faceDB()[1]!.descriptor = face(1.15);
    expect(euclideanDistance(face(1), face(1.12))).toBeLessThan(FACE_MATCH_THRESHOLD);
    expect(await rebind(1.12, T0)).toMatchObject({ ok: false, refusal: 'face' });
  });

  it('look-alikes cannot walk the face away: retries are measured from before the rebind, then 180 days pass', async () => {
    expect(await rebind(1.1, T0)).toEqual({ ok: true });
    expect(await rebind(1.2, T0 + 60_000)).toMatchObject({ ok: false, refusal: 'face' });
    expect(await rebind(1.05, T0 + 60_000)).toEqual({ ok: true });
    expect(ownerFace().recent!.at).toBe(T0); // a redo does not extend its own window
    expect(await rebind(1.05, T0 + REBIND_RETRY_MS)).toMatchObject({ ok: false, refusal: 'gate' });
    expect(await rebind(1.05, T0 + REBIND_SPACING_MS - 1)).toMatchObject({ ok: false, refusal: 'gate' });
  });

  it('a second rebind 180 days on follows the latest face, and its own retry stays anchored to the one before', async () => {
    await rebind(1.1, T0);
    const t1 = T0 + REBIND_SPACING_MS;
    expect(await rebind(1.2, t1)).toEqual({ ok: true });
    expect(await rebind(1.3, t1 + 60_000)).toMatchObject({ ok: false, refusal: 'face' });
    expect(await rebind(1.15, t1 + 60_000)).toEqual({ ok: true });
    expect(findMatchingFace(face(1), NET)).toBe(ownerFace());
  });

  it('an account this relay holds no face for is refused, with a wait only where waiting helps', async () => {
    expect(rebindGate(generateKeyPair().pub, NET, T0)).toMatchObject({ ok: false, status: 404 });
    await rebind(1.1, T0);
    const g = rebindGate(owner.pub, NET, T0 + 2 * DAY);
    expect(g).toMatchObject({ ok: false, status: 429, retryAfterS: 178 * 86_400 });
  });

  it('a later attestation that matches only the rebound face leaves the original where it was', async () => {
    await rebind(1.1, T0);
    const out = await attestFace({
      descriptor: face(1.2), accountId: generateKeyPair().pub, username: '', network: NET, ip: '9.9.9.9',
      type: PERSONHOOD_JUDGED, typeVersion: PERSONHOOD_JUDGED_VERSION,
    }, generateKeyPair());
    expect(out).toMatchObject({ ok: true, matched: 'matched', slot: 1 });
    expect(euclideanDistance(ownerFace().descriptor, face(1))).toBe(0);
  });
});

describe('over the wire', () => {
  type Relay = { key: ReturnType<typeof generateKeyPair>; service: JudgeService; server: http.Server; base: string };
  const relays: Relay[] = [];
  const start = async (key: Relay['key'], set: () => string[], devSynthetic = false): Promise<Relay> => {
    const service = createJudgeService({ attester: key, pool: new FakeAnalyzer(), devSelfOnly: false, devSynthetic, log: () => {}, pickSetFor: set });
    const server = http.createServer((req, res) => { void service.handleHttp(req, res); });
    server.on('upgrade', (req, socket, head) => { if (!service.handleUpgrade(req, socket, head)) socket.destroy(); });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    return { key, service, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  beforeAll(async () => {
    const keys = [generateKeyPair(), generateKeyPair()];
    for (const k of keys) relays.push(await start(k, () => keys.map(x => x.pub)));
  });
  afterAll(() => { for (const r of relays) r.server.close(); });

  const tickets = async (rs = relays, account = owner): Promise<JudgeTickets | { error: string }> =>
    requestTickets(rs.map(r => r.base), NET, account, new Set(rs.map(r => r.key.pub)), rs.length, fetch, 'rebind');
  const got = async (...a: Parameters<typeof tickets>) => { const t = await tickets(...a); if ('error' in t) throw new Error(t.error); return t; };
  const ui = (p: ScriptedPerson): JudgeUi => ({ status: () => {}, steps: () => {}, cue: c => p.onCue(c), frame: async () => (await p.next())?.bytes ?? null });
  const post = (body: unknown) => fetch(`${relays[0]!.base}/judge/ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': NET }, body: JSON.stringify(body) });

  it('judge and checker each add the face they judged; nothing is attested, released, or given a slot', async () => {
    const t = await got();
    const judged = await judgeSession(t, '', ui(new ScriptedPerson({ who: 1.1 })));
    if (!judged.ok) throw new Error(judged.error);
    expect(judged).toMatchObject({ rebound: true, receipt: { purpose: 'rebind', nullifier: '' } });
    expect(judged.attestation).toBeUndefined();
    expect(judged.share).toBeUndefined();
    // One process holds both relays' DB: clear the judge's result to see that the checker adds its own.
    delete ownerFace().recent;
    const spot = await spotCheck(t, '', judged.receipt, judged.frames, () => {});
    expect(spot).toMatchObject({ ok: true, rebound: true });
    expect(ownerFace().recent).toBeDefined();
    expect(faceDB().map(f => f.count)).toEqual([1, 1]);
    // Spent: the same proof buys nothing more, under this purpose or another.
    expect(await spotCheck(t, '', judged.receipt, judged.frames, () => {})).toMatchObject({ ok: false });
    expect(await spotCheck({ ...t, purpose: 'open' }, '', judged.receipt, judged.frames, () => {})).toMatchObject({ ok: false });
  }, 90_000);

  it('only the account key can ask: an unsigned, forged or re-purposed request gets no rebind ticket', async () => {
    const commit = requestCommitOf(newRequestId());
    const signed = signTicketRequest(NET, owner, commit, Date.now(), 'rebind');
    expect((await post({ ...signed, sig: undefined })).status).toBe(400);
    expect((await post({ ...signTicketRequest(NET, generateKeyPair(), commit, Date.now(), 'rebind'), accountId: owner.pub })).status).toBe(403);
    // A captured sign-up request cannot be turned into a rebind (the purpose is signed).
    expect((await post({ ...signTicketRequest(NET, owner, commit), purpose: 'rebind' })).status).toBe(403);
    expect((await post(signed)).status).toBe(200);
  });

  it('a relay that holds no face for the account issues no ticket, so nobody sits through a session for nothing', async () => {
    expect(await tickets(relays, generateKeyPair())).toMatchObject({ error: expect.stringContaining('holds no face') });
  });

  it('the dev route runs the same gate: a stranger\'s synthetic face is refused', async () => {
    const key = generateKeyPair();
    const dev = await start(key, () => [key.pub], true);
    try {
      expect(await devSyntheticJudgement(await got([dev]), '', face(2))).toMatchObject({ ok: false, refusal: 'face' });
      expect(await devSyntheticJudgement(await got([dev]), '', face(1.1))).toMatchObject({ ok: true, rebound: true });
    } finally { dev.server.close(); }
  });
});
