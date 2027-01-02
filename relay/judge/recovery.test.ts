import '../test-data-dir.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPair } from '../../src/engine/core/keys.js';
import { newRequestId, requestCommitOf, shareContext, signReceipt, signTicketRequest, type JudgeReceipt } from '../../src/core/judge-protocol.js';
import { setFaceDB, faceDB } from '../face.js';
import { pendingFaceUses } from '../face-slots.js';
import { ipJudgeTicketLog, ipReleaseLog, ipVerifyLog } from '../rate-limit.js';
import { usernameRegistry } from '../usernames.js';
import { recoveryShareStore } from '../recovery.js';
import { newSealKeys, seal } from '../../src/core/sealed-box.js';
import { createJudgeService, type JudgeService } from './service.js';
import {
  requestRecoveryTickets, requestTickets, judgeSession, spotCheck, devSyntheticJudgement,
  type JudgeOutcome, type JudgeTickets, type JudgeUi, type WrappedShare,
} from '../../src/network/judge-client.js';
import { combineReleasedShares, unwrapShare } from '../../src/network/recovery-share.js';
import { FakeAnalyzer, ScriptedPerson, descriptorOf, frameOf, poseOf, REST } from './judge-fixtures.test-util.js';
import type { CaptureCue } from '../../src/core/face/cues.js';
import { FACE_MODEL } from '../../src/core/face/sface.js';

/**
 * D14 recovery release, attacked over real sockets: each custodian (the picked
 * judge, the picked checker) releases its own share only on its own judgement
 * and its own match against the account's bound face. One process holds both
 * relays, so they share one share store — each test asks "did THIS relay
 * release, to whom, and on what evidence", and the 2-of-2 combine is tested
 * on shares wrapped the way each relay wraps them.
 */

type Relay = { key: ReturnType<typeof generateKeyPair>; service: JudgeService; server: http.Server; base: string };
const relays: Relay[] = [];
const NET = 'testnet';
const SHARE = 'ab'.repeat(32);

async function startRelay(key: ReturnType<typeof generateKeyPair>, set: () => string[], devSynthetic = false): Promise<Relay> {
  const service = createJudgeService({
    attester: key, pool: new FakeAnalyzer(), devSelfOnly: false, devSynthetic, log: () => {}, pickSetFor: set,
  });
  const server = http.createServer((req, res) => { void service.handleHttp(req, res).then(h => { if (!h) { res.writeHead(404); res.end(); } }); });
  server.on('upgrade', (req, socket, head) => { if (!service.handleUpgrade(req, socket, head)) socket.destroy(); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { key, service, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

beforeAll(async () => {
  const keys = [generateKeyPair(), generateKeyPair()];
  const set = () => keys.map(k => k.pub);
  for (const k of keys) relays.push(await startRelay(k, set));
});
afterAll(() => { for (const r of relays) r.server.close(); });

const bases = () => relays.map(r => r.base);
const trusted = () => new Set(relays.map(r => r.key.pub));
const relayOf = (pub: string | null) => relays.find(r => r.key.pub === pub)!;

/** Two enrolled humans: who 1 → nid-a, who 2 → nid-b; account A is bound to nid-a, B to nid-b. */
const A = generateKeyPair().pub;
const B = generateKeyPair().pub;
function reset() {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  setFaceDB([
    { model: FACE_MODEL, descriptor: descriptorOf(1), count: 1, network: NET, nid: 'nid-a', bound: { [A]: 0 } },
    { model: FACE_MODEL, descriptor: descriptorOf(2), count: 1, network: NET, nid: 'nid-b', bound: { [B]: 0 } },
  ]);
  recoveryShareStore.clear();
  for (const [acct, nid] of [[A, 'nid-a'], [B, 'nid-b']] as const) {
    recoveryShareStore.set(`${NET}:${acct}`, { accountId: acct, nid, network: NET, shareHex: SHARE, ts: 7, x: 1, fails: 0, lockedUntil: 0 });
  }
  pendingFaceUses.clear(); usernameRegistry.clear(); ipVerifyLog.clear(); ipJudgeTicketLog.clear(); ipReleaseLog.clear();
}
beforeEach(reset);

const ui = (person: { next(): Promise<{ bytes: Uint8Array } | null>; onCue(c: CaptureCue): void }): JudgeUi => ({
  status: () => {}, steps: () => {}, cue: (c) => person.onCue(c), frame: async () => (await person.next())?.bytes ?? null,
});

async function recoveryTickets(accountId: string): Promise<JudgeTickets> {
  const t = await requestRecoveryTickets(bases(), NET, accountId, trusted(), 2);
  if ('error' in t) throw new Error(t.error);
  return t;
}

const opened = async (s: WrappedShare | undefined, t: JudgeTickets) => (s ? unwrapShare(s, t, t.eph!) : null);
const hex = (b: Uint8Array | null) => (b ? Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('') : null);
const fails = (acct: string) => recoveryShareStore.get(`${NET}:${acct}`)!.fails;

describe('the honest owner', () => {
  let t: JudgeTickets;
  let judged: JudgeOutcome;
  beforeAll(async () => {
    reset();
    t = await recoveryTickets(A);
    judged = await judgeSession(t, '', ui(new ScriptedPerson({ who: 1 })));
  }, 90_000);

  it('the judge releases ITS share on its own judgement, wrapped to the key in its own ticket — and attests nothing', async () => {
    if (!judged.ok) throw new Error(judged.error);
    expect(judged.attestation).toBeUndefined();
    expect(judged.receipt.purpose).toBe('recovery');
    expect(judged.receipt.nullifier).toBe('');
    expect(hex(await opened(judged.share, t))).toBe(SHARE);
    // Recovery is no enrollment: no slot spent, no face averaged, no pending use.
    expect(faceDB().map(f => f.count)).toEqual([1, 1]);
    expect(pendingFaceUses.size).toBe(0);
  });

  it('the checker releases ITS share only after its own spot-check of the frames it drew', async () => {
    if (!judged.ok) throw new Error(judged.error);
    const out = await spotCheck(t, '', judged.receipt, judged.frames, () => {});
    if (!out.ok) throw new Error(out.error);
    expect(out.attestation).toBeUndefined();
    expect(hex(await opened(out.share, t))).toBe(SHARE);
  });

  it('a replay of the same receipt to the checker is refused (one draw per pick)', async () => {
    if (!judged.ok) throw new Error(judged.error);
    const out = await spotCheck(t, '', judged.receipt, judged.frames, () => {});
    expect(out).toMatchObject({ ok: false, error: 'ticket already spent as checker' });
  });

  it('a second session on the same tickets is refused (one judgement per pick)', async () => {
    const again = await judgeSession(t, '', ui(new ScriptedPerson({ who: 1 })));
    expect(again).toMatchObject({ ok: false, error: 'ticket already spent as judge' });
  });
});

describe('two custodians, two shares: the combine', () => {
  it('opens only same-split shares with distinct x, and only with the attempt\'s own key', async () => {
    const mine = newSealKeys(), who = { accountId: A, network: NET };
    const { shamirSplit } = await import('../../src/core/shamir.js');
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const [s1, s2] = shamirSplit(secret, 2);
    const w = async (s: { x: number; data: Uint8Array }, ts: number) => ({ sealed: await seal(mine.pub, shareContext('release', NET, A, s.x, ts), s.data), x: s.x, ts });
    const both = await combineReleasedShares([await w(s1!, 5), await w(s2!, 5)], who, mine);
    expect(both.ok && hex(both.secret)).toBe(hex(secret));
    expect(await combineReleasedShares([await w(s1!, 5)], who, mine)).toMatchObject({ ok: false });
    expect(await combineReleasedShares([await w(s1!, 5), await w(s2!, 6)], who, mine)).toMatchObject({ ok: false });
    // Renumbered, redated or another account's on the way: it does not open, where it once rebuilt garbage in silence.
    expect(await combineReleasedShares([await w(s1!, 5), { ...await w(s2!, 6), ts: 5 }], who, mine)).toMatchObject({ ok: false });
    expect(await combineReleasedShares([await w(s1!, 5), { ...await w(s2!, 5), x: 9 }], who, mine)).toMatchObject({ ok: false });
    expect(await combineReleasedShares([await w(s1!, 5), await w(s2!, 5)], { ...who, accountId: B }, mine)).toMatchObject({ ok: false });
    expect(await combineReleasedShares([await w(s1!, 5), await w(s2!, 5)], who, newSealKeys())).toMatchObject({ ok: false });
  });
});

describe('attacks on the release', () => {
  it('a client-supplied descriptor gets no share: the hello\'s descriptor is ignored, and the dev route is absent', async () => {
    // The attacker (who 2) names the victim A and carries A's descriptor in the hello: the relay never reads it.
    const t = await recoveryTickets(A);
    const out = await judgeSession({ ...t }, '', ui(new ScriptedPerson({ who: 2 })));
    expect(out).toMatchObject({ ok: false, refusal: 'face', error: 'face does not match this account' });
    const dev = await devSyntheticJudgement(await recoveryTickets(A), '', descriptorOf(1));
    expect(dev).toMatchObject({ ok: false, error: 'not found' });
    // The pre-D14 release endpoint is gone from the judge service, and nothing else answers it here.
    expect((await fetch(`${relays[0]!.base}/recovery-share/release`, { method: 'POST', body: '{}' })).status).toBe(404);
  }, 90_000);

  it('a judged session for account A cannot release B\'s share', async () => {
    // Genuine owner of A, judged live — but the tickets name B.
    const t = await recoveryTickets(B);
    const out = await judgeSession(t, '', ui(new ScriptedPerson({ who: 1 })));
    expect(out).toMatchObject({ ok: false, refusal: 'face' });
    expect(fails(B)).toBe(1);
    // A's tickets with B named in the hello do not verify.
    const ta = await recoveryTickets(A);
    const swapped = await judgeSession({ ...ta, accountId: B }, '', ui(new ScriptedPerson({ who: 1 })));
    expect(swapped).toMatchObject({ ok: false, error: 'a ticket does not verify for this request' });
  }, 90_000);

  it('purposes do not cross: open tickets cannot run a recovery, a signed open receipt is refused by a recovery checker', async () => {
    const owner = generateKeyPair();
    recoveryShareStore.set(`${NET}:${owner.pub}`, { accountId: owner.pub, nid: 'nid-a', network: NET, shareHex: SHARE, ts: 7, x: 1, fails: 0, lockedUntil: 0 });
    const open = await requestTickets(bases(), NET, owner, trusted(), 2);
    if ('error' in open) throw new Error(open.error);
    const asRecovery = await judgeSession({ ...open, purpose: 'recovery' }, '', ui(new ScriptedPerson({ who: 1 })));
    expect(asRecovery).toMatchObject({ ok: false, error: 'a ticket does not verify for this request' });

    const t = await recoveryTickets(A);
    const judge = relayOf(t.pick.judge);
    const fake: JudgeReceipt = signReceipt({
      purpose: 'open', network: NET, accountId: A, requestId: t.requestId, ticketsDigest: t.pick.ticketsDigest, nullifier: 'ab#0',
      frames: Array.from({ length: 40 }, (_, i) => ({ h: (i % 16).toString(16).repeat(64), t: i * 70, s: 320 })),
      segments: { legs: [0, 1, 2, 3], baseline: [4, 5, 6, 7, 8, 9, 10, 11], rests: [31], samples: [35, 36, 37],
        actions: ['smile', 'mouth-open', 'raise-brows', 'close-eyes', 'look-left'].map((action, i) => ({ action, from: 12 + i * 3, pass: 13 + i * 3 })) },
      issuedAt: Date.now(), judgePub: judge.key.pub,
    }, judge.key.priv);
    const out = await spotCheck(t, '', fake, new Map(), () => {});
    expect(out).toMatchObject({ ok: false, error: 'receipt is for another purpose' });
  }, 90_000);

  it('a stranger who replays the victim\'s receipt and frames to the checker gets a share only the victim can open', async () => {
    const t = await recoveryTickets(A);
    const judged = await judgeSession(t, '', ui(new ScriptedPerson({ who: 1 })));
    if (!judged.ok) throw new Error(judged.error);
    // The stranger races the victim to the checker with everything the victim holds — except the ephemeral private key.
    const theirs = newSealKeys();
    const out = await spotCheck({ ...t, eph: theirs }, '', judged.receipt, judged.frames, () => {});
    if (!out.ok) throw new Error(out.error);
    expect(await unwrapShare(out.share!, t, theirs)).toBeNull();
    expect(hex(await unwrapShare(out.share!, t, t.eph!))).toBe(SHARE);
  }, 90_000);

  it('one custodian\'s judgement alone cannot obtain the other\'s share: the checker re-judges, and refuses to be both', async () => {
    const t = await recoveryTickets(A);
    const judged = await judgeSession(t, '', ui(new ScriptedPerson({ who: 1 })));
    if (!judged.ok) throw new Error(judged.error);
    // The judge's own relay will not act as checker of its own receipt.
    const judgeRelay = relayOf(t.pick.judge);
    const selfCheck = await spotCheck({ ...t, pick: { ...t.pick, checker: t.pick.judge }, baseOf: new Map([[t.pick.judge, judgeRelay.base]]) },
      '', judged.receipt, judged.frames, () => {});
    expect(selfCheck).toMatchObject({ ok: false, error: 'this relay is not the picked checker' });
    // A judge's receipt with frames that are not the ones it judged: the checker's hashes refuse them — no share, a step of backoff.
    const t2 = await recoveryTickets(A);
    const j2 = await judgeSession(t2, '', ui(new ScriptedPerson({ who: 1 })));
    if (!j2.ok) throw new Error(j2.error);
    const forged = new Map([...j2.frames].map(([i]) => [i, frameOf({ ...REST, who: 1 })]));
    const out = await spotCheck(t2, '', j2.receipt, forged, () => {});
    expect(out).toMatchObject({ ok: false, failure: { kind: 'spot' } });
    expect(fails(A)).toBe(1);
  }, 120_000);

  it('a photo moved closer and back fails the depth sweep; a looped still ends as static — no share', async () => {
    const flat = await judgeSession(await recoveryTickets(A), '', ui(new ScriptedPerson({ who: 1, depth: false })));
    // A print's shape does not change with distance, so the sweep never confirms a leg (judge.test.ts pins the 'flat' verdict).
    expect(flat).toMatchObject({ ok: false, failure: { kind: 'setup' } });
    const still = frameOf({ ...REST, who: 1 });
    const looped = await judgeSession(await recoveryTickets(A), '', { status: () => {}, steps: () => {}, cue: () => {}, frame: async () => still });
    expect(looped).toMatchObject({ ok: false, failure: { kind: 'static' } });
    expect('share' in flat || 'share' in looped).toBe(false);
  }, 120_000);

  it('a live head lending its sweep to the victim\'s picture fails the identity gate', async () => {
    // The attacker's live head (who 2) does the depth sweep a picture cannot; from the first action on, a virtual
    // camera shows the victim (who 1), whose face would match A's binding.
    const person = new ScriptedPerson({ who: 2 });
    let acting = false;
    const ACTIONS = new Set(['smile', 'mouth', 'brow', 'eyes', 'turn']);
    const out = await judgeSession(await recoveryTickets(A), '', {
      status: () => {}, steps: () => {},
      cue: (c) => { if (ACTIONS.has(c.guide)) acting = true; person.onCue(c); },
      frame: async () => {
        const f = await person.next();
        return f && acting ? frameOf({ ...poseOf(f.bytes)!, who: 1 }) : f?.bytes ?? null;
      },
    });
    expect(out).toMatchObject({ ok: false, failure: { kind: 'identity' } });
    expect(fails(A)).toBe(0);   // refused by liveness before the match: no step of the owner's backoff
  }, 90_000);
});

describe('the gate before the session', () => {
  it('no share here: no recovery ticket', async () => {
    const t = await requestRecoveryTickets(bases(), NET, generateKeyPair().pub, trusted(), 2);
    expect(t).toMatchObject({ error: expect.stringMatching(/no share for this account/) });
  });

  it('a locked share refuses the ticket and the session up front, with the wait', async () => {
    const t = await recoveryTickets(A);
    recoveryShareStore.get(`${NET}:${A}`)!.lockedUntil = Date.now() + 60_000;
    const out = await judgeSession(t, '', ui(new ScriptedPerson({ who: 1 })));
    expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/^locked/), retryAfterS: expect.any(Number) });
    const again = await requestRecoveryTickets(bases(), NET, A, trusted(), 2);
    expect(again).toMatchObject({ error: expect.stringMatching(/locked/) });
  });

  it('an unsigned recovery request cannot displace the account\'s open ticket, nor another recovery\'s', async () => {
    const owner = generateKeyPair();
    const r = relays[0]!;
    const post = (body: object) => fetch(`${r.base}/judge/ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': NET }, body: JSON.stringify(body) });
    const open = await (await post(signTicketRequest(NET, owner, requestCommitOf(newRequestId())))).json() as { nonce: string };
    recoveryShareStore.set(`${NET}:${owner.pub}`, { accountId: owner.pub, nid: 'nid-a', network: NET, shareHex: SHARE, ts: 7, x: 1, fails: 0, lockedUntil: 0 });
    const victim = await recoveryTickets(owner.pub);
    const eph = newSealKeys().pub;
    expect((await post({ purpose: 'recovery', accountId: owner.pub, requestCommit: requestCommitOf(newRequestId()), ephPub: eph })).status).toBe(200);
    // Replaying the victim's commit with the attacker's key returns the victim's ticket unchanged.
    const replay = await (await post({ purpose: 'recovery', accountId: owner.pub, requestCommit: requestCommitOf(victim.requestId), ephPub: eph })).json() as { ephPub: string };
    expect(replay.ephPub).not.toBe(eph);
    const { tickets } = await import('./tickets.js');
    expect(tickets.get(`${r.key.pub}:${NET}:${owner.pub}`)?.ticket.nonce).toBe(open.nonce);
  });
});
