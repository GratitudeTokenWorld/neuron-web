import '../test-data-dir.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, type RawData } from 'ws';
import { generateKeyPair } from '../../src/engine/core/keys.js';
import { pickRoles, requestCommitOf, newRequestId, signTicketRequest, type JudgeTicket } from '../../src/core/judge-protocol.js';
import { PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK } from '../../src/engine/core/attestation.js';
import { requestTickets, judgeSession, spotCheck } from '../../src/network/judge-client.js';
import { setFaceDB } from '../face.js';
import { pendingFaceUses } from '../face-slots.js';
import { ipHeldLog, ipJudgeTicketLog, ipVerifyLog } from '../rate-limit.js';
import { recoveryShareStore } from '../recovery.js';
import { usernameRegistry } from '../usernames.js';
import { FakeAnalyzer, ScriptedPerson, descriptorOf } from './judge-fixtures.test-util.js';
import { ableAnswer, absenceProblem, newChallenge, peerAbleAsker, type AbleQuestion, type AskPeers } from './absence.js';
import { createJudgeService } from './service.js';
import { clearTickets, MAX_ABSENCE_ASKS } from './tickets.js';
import { FACE_MODEL } from '../../src/core/face/sface.js';

/**
 * S57 / D0b.4: three attesters, two signatures. A person enrols while one is
 * down; a client that merely leaves one out does not get to choose its judges.
 */
type Keys = ReturnType<typeof generateKeyPair>;
interface Relay { key: Keys; base: string; port: number; server: http.Server; asks: number; judging: boolean; askPeers?: AskPeers; stop(): Promise<void>; start(): Promise<void> }
const NET = 'testnet';
let relays: Relay[] = [];

async function makeRelay(key: Keys, judging = true): Promise<Relay> {
  const r = { key, base: '', port: 0, asks: 0, judging } as Relay;
  const service = createJudgeService({
    attester: key, pool: judging ? new FakeAnalyzer() : null, devSelfOnly: false, devSynthetic: false, log: () => {},
    pickSetFor: () => relays.map(x => x.key.pub),
    askPeers: (q) => { r.asks++; return (r.askPeers ?? peerAbleAsker(relays.filter(x => x !== r).map(x => x.base), 2_000))(q); },
  });
  r.start = async () => {
    r.server = http.createServer((req, res) => { void service.handleHttp(req, res); });
    r.server.on('upgrade', (req, socket, head) => { if (!service.handleUpgrade(req, socket, head)) socket.destroy(); });
    await new Promise<void>(ok => r.server.listen(r.port, '127.0.0.1', ok));
    r.port = (r.server.address() as AddressInfo).port;
    r.base = `http://127.0.0.1:${r.port}`;
  };
  r.stop = () => new Promise<void>(ok => { r.server.close(() => ok()); r.server.closeAllConnections(); });
  await r.start();
  return r;
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  setFaceDB([]); clearTickets(); recoveryShareStore.clear(); pendingFaceUses.clear(); usernameRegistry.clear();
  ipVerifyLog.clear(); ipJudgeTicketLog.clear(); ipHeldLog.clear();
  relays = [];
  for (let i = 0; i < 3; i++) relays.push(await makeRelay(generateKeyPair()));
});
afterEach(async () => { for (const r of relays) if (r.server.listening) await r.stop(); });

const trusted = () => new Set(relays.map(r => r.key.pub));
const bases = () => relays.map(r => r.base);
const byPub = (pub: string | null) => relays.find(r => r.key.pub === pub)!;

/** A client that asks only `from` for tickets, and the hello it would send. */
async function subset(from: Relay[]) {
  const account = generateKeyPair(), requestId = newRequestId();
  const tickets: JudgeTicket[] = [];
  for (const r of from) {
    const res = await fetch(`${r.base}/judge/ticket`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': NET },
      body: JSON.stringify(signTicketRequest(NET, account, requestCommitOf(requestId))),
    });
    tickets.push(await res.json() as JudgeTicket);
  }
  const pick = pickRoles(NET, account.pub, requestId, tickets);
  return { pick, hello: { type: 'hello', purpose: 'open', network: NET, accountId: account.pub, requestId, tickets } };
}
const absent = async (r: Relay, hello: object) => {
  const res = await fetch(`${r.base}/judge/absent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': NET }, body: JSON.stringify(hello) });
  return { status: res.status, ...(await res.json() as { ok?: boolean; error?: string }) };
};
/** The first message a judge or spot socket answers a hello with. */
const firstReply = (r: Relay, path: string, hello: object) => new Promise<Record<string, unknown>>((resolve, reject) => {
  const ws = new WebSocket(`${r.base.replace('http', 'ws')}${path}`);
  ws.on('open', () => ws.send(JSON.stringify(hello)));
  ws.on('message', (d: RawData) => { resolve(JSON.parse(String(d)) as Record<string, unknown>); ws.close(); });
  ws.on('error', reject);
});

describe('one attester down', () => {
  it('a person enrols with the two that are up, even if the third returns mid-session', async () => {
    const down = relays[2]!;
    await down.stop();
    const t = await requestTickets(bases(), NET, generateKeyPair(), trusted(), 2);
    if ('error' in t) throw new Error(t.error);
    expect(t.tickets).toHaveLength(2);
    const person = new ScriptedPerson();
    const judged = await judgeSession(t, 'alice', {
      status: () => {}, steps: () => {}, cue: c => person.onCue(c), frame: async () => (await person.next())?.bytes ?? null,
    });
    if (!judged.ok) throw new Error(judged.error);
    await down.start();
    const spot = await spotCheck(t, 'alice', judged.receipt, judged.frames, () => {});
    if (!spot.ok) throw new Error(spot.error);
    expect([judged.attestation!.type, spot.attestation!.type]).toEqual([PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK]);
    expect(judged.attestation!.attesterPub).not.toBe(spot.attestation!.attesterPub);
  }, 90_000);

  it('two down is below the quorum', async () => {
    const { hello, pick } = await subset([relays[0]!]);
    await relays[1]!.stop(); await relays[2]!.stop();
    expect(await absent(byPub(pick.judge), hello)).toMatchObject({ status: 409, error: 'too few relays: tickets are missing' });
  });

  it('a relay that runs no judge says so and is left out', async () => {
    await relays[2]!.stop();
    relays[2] = await makeRelay(relays[2]!.key, false);
    const t = await requestTickets(bases(), NET, generateKeyPair(), trusted(), 2);
    expect('error' in t ? t.error : t.tickets.length).toBe(2);
  });
});

describe('leaving out a relay that is up', () => {
  it('is refused before the session and at the hello', async () => {
    const { pick, hello } = await subset([relays[0]!, relays[1]!]);
    const judge = byPub(pick.judge);
    expect(await firstReply(judge, '/judge/session', hello)).toMatchObject({ ok: false, error: 'a ticket is missing from a relay not confirmed offline' });
    expect((await absent(judge, hello)).error).toMatch(/is online/);
    expect(await firstReply(judge, '/judge/session', hello)).toMatchObject({ ok: false });
    // The client says so too, instead of opening the camera.
    const got = await requestTickets(bases().slice(0, 2), NET, generateKeyPair(), trusted(), 2);
    expect('error' in got && got.error).toMatch(/is online/);
  });

  it('one relay that lies about it does not bind the other', async () => {
    const { pick, hello } = await subset([relays[0]!, relays[1]!]);
    const judge = byPub(pick.judge), checker = byPub(pick.checker);
    judge.askPeers = async () => ['down', 'down'];
    expect(await absent(judge, hello)).toMatchObject({ ok: true });
    expect((await absent(checker, hello)).ok).toBe(false);
    expect(await firstReply(checker, '/judge/spot', { ...hello, receipt: {} })).toMatchObject({ ok: false, error: 'a ticket is missing from a relay not confirmed offline' });
  });

  it('retrying is bounded per ticket', async () => {
    const { pick, hello } = await subset([relays[0]!, relays[1]!]);
    const judge = byPub(pick.judge);
    for (let i = 0; i < MAX_ABSENCE_ASKS + 2; i++) await absent(judge, hello);
    expect(judge.asks).toBe(MAX_ABSENCE_ASKS);
  });
});

describe('what a relay says about itself', () => {
  const able = async (purpose: string, account: string) => {
    const res = await fetch(`${relays[0]!.base}/judge/able?account=${account}&purpose=${purpose}&challenge=${newChallenge()}`, { headers: { 'x-network': NET } });
    return (await res.json() as { able: boolean }).able;
  };
  it('recovery: only a holder is able, and a lockout does not make it unable (an attacker can cause one)', async () => {
    const a = generateKeyPair().pub;
    expect(await able('open', a)).toBe(true);
    expect(await able('recovery', a)).toBe(false);
    recoveryShareStore.set(`${NET}:${a}`, { accountId: a, nid: 'n', network: NET, shareHex: 'ab'.repeat(32), ts: 1, x: 1, fails: 9, lockedUntil: Date.now() + 1e6 });
    expect(await able('recovery', a)).toBe(true);
  });
  it('rebind: only a relay holding the face is able, and the spacing does not make it unable', async () => {
    const a = generateKeyPair().pub;
    expect(await able('rebind', a)).toBe(false);
    setFaceDB([{ model: FACE_MODEL, descriptor: descriptorOf(1), count: 1, network: NET, nid: 'n', bound: { [a]: 0 },
      recent: { descriptor: descriptorOf(1), at: Date.now() - 30 * 86_400_000 } }]);
    expect(await able('rebind', a)).toBe(true);
  });
});

describe('absenceProblem fails closed', () => {
  const [x, y] = [generateKeyPair(), generateKeyPair()];
  const q: AbleQuestion = { network: NET, accountId: generateKeyPair().pub, purpose: 'open', challenge: newChallenge() };
  it('accepts a signed "no" and a dead peer', () => {
    expect(absenceProblem([x.pub], q, [{ body: ableAnswer(q, false, x) }])).toBeUndefined();
    expect(absenceProblem([x.pub], q, ['down', { body: ableAnswer(q, true, y) }])).toBeUndefined();
  });
  it('refuses everything else', () => {
    const old = { ...q, challenge: newChallenge() };
    const forged = { ...ableAnswer(q, true, x), able: false };
    for (const replies of [
      [], ['unclear' as const], ['down' as const, 'unclear' as const], [{ body: null }],
      [{ body: ableAnswer(old, false, x) }], [{ body: forged }], [{ body: ableAnswer(q, true, x) }],
      ['down' as const, { body: ableAnswer(q, true, x) }], [{ body: ableAnswer(q, true, y) }],
      [{ body: ableAnswer(q, false, x) }, { body: ableAnswer(q, true, x) }],
    ]) expect(absenceProblem([x.pub], q, replies)).toBeTypeOf('string');
    expect(absenceProblem([x.pub, y.pub], q, ['down'])).toBeTypeOf('string');
  });
  it('an HTTP error is a relay that is up', async () => {
    const s = http.createServer((_q, res) => { res.writeHead(429); res.end(); });
    await new Promise<void>(ok => s.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    expect(await peerAbleAsker([base])(q)).toEqual(['unclear']);
    await new Promise(ok => { s.close(ok); s.closeAllConnections(); });
    expect(await peerAbleAsker([base])(q)).toEqual(['down']);
  });
});
