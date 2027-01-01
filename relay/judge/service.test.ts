import '../test-data-dir.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, type RawData } from 'ws';
import { generateKeyPair } from '../../src/engine/core/keys.js';
import { verifyAttestation, PERSONHOOD_JUDGED, PERSONHOOD_SPOTCHECK } from '../../src/engine/core/attestation.js';
import { deriveCommitment } from '../../src/engine/core/identity.js';
import {
  newRequestId, pickRoles, requestCommitOf, signReceipt, signTicketRequest, TICKET_REQUEST_SKEW_MS, type JudgeReceipt, type JudgeTicket,
} from '../../src/core/judge-protocol.js';
import { tickets as liveTickets } from './tickets.js';
import { setFaceDB } from '../face.js';
import { pendingFaceUses, verifyHeld, type HeldAnswer } from '../face-slots.js';
import { ipJudgeTicketLog, ipVerifyLog } from '../rate-limit.js';
import { usernameRegistry } from '../usernames.js';
import { createJudgeService, devRouteAllowed, LIMITS, type JudgeService } from './service.js';
import type { Analyzer } from './analyzer.js';
import { sha256Hex } from './frames.js';
import { requestTickets, judgeSession, spotCheck, type JudgeOutcome, type JudgeTickets } from '../../src/network/judge-client.js';
import { FakeAnalyzer, ScriptedPerson, frameOf, REST } from './judge-fixtures.test-util.js';
import type { CaptureCue } from '../../src/core/face/cues.js';
import { FrameGate } from '../../src/core/face/frame-gate.js';
import { STATIC_RUN } from './session.js';

/**
 * The judge and the checker over real sockets: two relays, tickets from both,
 * the pick, the judged session streamed as frames, then the spot-check's draw
 * answered from the frames the judge acked as used — the honest path driven by
 * the browser's own client module, the refusals by hand-made sockets.
 */

type Relay = { key: ReturnType<typeof generateKeyPair>; service: JudgeService; server: http.Server; base: string };
const relays: Relay[] = [];
const NET = 'testnet';

async function startRelay(
  key: ReturnType<typeof generateKeyPair>, set: () => string[], pool: Analyzer = new FakeAnalyzer(), log: (m: string) => void = () => {},
): Promise<Relay> {
  const service = createJudgeService({
    attester: key, pool, devSelfOnly: false, devSynthetic: false, log, pickSetFor: set,
  });
  const server = http.createServer((req, res) => { void service.handleHttp(req, res).then(h => { if (!h) { res.writeHead(404); res.end(); } }); });
  server.on('upgrade', (req, socket, head) => { if (!service.handleUpgrade(req, socket, head)) socket.destroy(); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { key, service, server, base: `127.0.0.1:${(server.address() as AddressInfo).port}` };
}

beforeAll(async () => {
  const keys = [generateKeyPair(), generateKeyPair()];
  const set = () => keys.map(k => k.pub);
  for (const k of keys) relays.push(await startRelay(k, set));
});
afterAll(() => { for (const r of relays) r.server.close(); });
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  setFaceDB([]); pendingFaceUses.clear(); usernameRegistry.clear(); ipVerifyLog.clear(); ipJudgeTicketLog.clear();
});

type Keys = ReturnType<typeof generateKeyPair>;

async function held(r: Relay, accountId: string): Promise<HeldAnswer> {
  const res = await fetch(`http://${r.base}/judge/held?account=${accountId}`, { headers: { 'x-network': NET } });
  return await res.json() as HeldAnswer;
}

/** POST a raw ticket request body. */
async function postTicket(r: Relay, body: object, from?: string): Promise<{ status: number; body: JudgeTicket & { error?: string } }> {
  const res = await fetch(`http://${r.base}/judge/ticket`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-network': NET, ...(from ? { 'x-forwarded-for': from } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as JudgeTicket & { error?: string } };
}

/** A ticket request signed by the account key, as the client sends it. */
const ticket = (r: Relay, account: Keys, requestCommit: string, from?: string) =>
  postTicket(r, signTicketRequest(NET, account, requestCommit), from);

async function prepare() {
  const account = generateKeyPair();
  const accountId = account.pub;
  const requestId = newRequestId();
  const tickets = await Promise.all(relays.map(r => ticket(r, account, requestCommitOf(requestId)).then(t => t.body)));
  const pick = pickRoles(NET, accountId, requestId, tickets);
  const judge = relays.find(r => r.key.pub === pick.judge)!;
  const checker = relays.find(r => r.key.pub === pick.checker)!;
  return { account, accountId, requestId, tickets, judge, checker };
}

type Msg = Record<string, unknown> & { type: string };

/** The client side of a judged session: stream while ≤ inFlight unacked, keep the frames acked as used. */
function judgeOver(r: Relay, hello: object, person: ScriptedPerson): Promise<{ result: Msg; used: Uint8Array[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${r.base}/judge/session`);
    const sent = new Map<number, Uint8Array>();
    const used: Uint8Array[] = [];
    let seq = 0, inFlight = 3, streaming = false;
    const pump = async () => {
      while (streaming && sent.size < inFlight && ws.readyState === 1) {
        const f = await person.next();
        if (!f) return;
        sent.set(seq++, f.bytes);
        ws.send(f.bytes);
        await new Promise(res => setTimeout(res, 25));
      }
    };
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', ...hello })));
    ws.on('message', (d: RawData) => {
      const m = JSON.parse(String(d)) as Msg;
      if (m.type === 'start') { inFlight = m.inFlight as number; streaming = true; void pump(); }
      else if (m.type === 'cue') person.onCue(m.cue as CaptureCue);
      else if (m.type === 'got') {
        const b = sent.get(m.seq as number);
        sent.delete(m.seq as number);
        if (m.used && b) used.push(b);
        void pump();
      } else if (m.type === 'result') { streaming = false; resolve({ result: m, used }); ws.close(); }
    });
    ws.on('close', (code: number, why: Buffer) => { streaming = false; resolve({ result: { type: 'closed', code, why: String(why) }, used }); });
    ws.on('error', reject);
  });
}

function spotOver(r: Relay, hello: object, frames: (indices: number[]) => Uint8Array[]): Promise<Msg> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${r.base}/judge/spot`);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', ...hello })));
    ws.on('message', (d: RawData) => {
      const m = JSON.parse(String(d)) as Msg;
      if (m.type === 'need') for (const f of frames(m.indices as number[])) ws.send(f);
      else if (m.type === 'result') { resolve(m); ws.close(); }
    });
    ws.on('close', (code: number, why: Buffer) => resolve({ type: 'closed', code, why: String(why) }));
    ws.on('error', reject);
  });
}

describe('judge service over sockets, driven by the real client (network/judge-client.ts)', () => {
  let t: JudgeTickets;
  let judged: JudgeOutcome;
  const trusted = () => new Set(relays.map(r => r.key.pub));
  const bases = () => relays.map(r => `http://${r.base}`);

  beforeAll(async () => {
    const got = await requestTickets(bases(), NET, generateKeyPair(), trusted(), 2);
    if ('error' in got) throw new Error(got.error);
    t = got;
    const person = new ScriptedPerson();
    judged = await judgeSession(t, 'alice', {
      status: () => {}, steps: () => {}, cue: (c) => person.onCue(c),
      frame: async () => (await person.next())?.bytes ?? null,
    });
  }, 90_000);

  it('the picked judge judges the session and signs a judged attestation and a receipt', () => {
    if (!judged.ok) throw new Error(judged.error);
    expect(judged.attestation!.type).toBe(PERSONHOOD_JUDGED);
    expect(judged.attestation!.attesterPub).toBe(t.pick.judge);
    expect(verifyAttestation(judged.attestation!, { network: NET, accountId: t.accountId }, deriveCommitment(judged.nullifier!, t.accountId))).toBe(true);
    expect(judged.share).toBeUndefined();
    // The client keeps only frames a checker could draw — never more than the judge analysed.
    expect(judged.frames.size).toBeLessThanOrEqual(judged.receipt.frames.length);
  });

  it('the picked checker spot-checks it from the kept frames, over the same nullifier', async () => {
    if (!judged.ok) throw new Error(judged.error);
    const checker = relays.find(r => r.key.pub === t.pick.checker)!;
    // /judge/held (face-slots.ts): what a peer reads before giving its judge slot back.
    const before = await held(checker, t.accountId);
    expect(before).toMatchObject({ spotcheck: false, inflight: false, attesterPub: checker.key.pub });
    expect(verifyHeld(before)).toBe(true);
    let during: Promise<HeldAnswer> | undefined, said = 0;
    const out = await spotCheck(t, 'alice', judged.receipt, judged.frames, () => {
      if (++said === 3) during = held(checker, t.accountId);          // connected, started, asked for frames
    });
    // Admitted and not yet closed: its verdict may still attest, so "no spotcheck" is not final.
    expect(await during).toMatchObject({ inflight: true });
    if (!out.ok) throw new Error(out.error);
    await new Promise(r => setTimeout(r, 200));     // the socket's close is what clears it
    expect(await held(checker, t.accountId)).toMatchObject({ spotcheck: true, inflight: false });
    expect(out.attestation!.type).toBe(PERSONHOOD_SPOTCHECK);
    expect(out.attestation!.attesterPub).toBe(t.pick.checker);
    expect(out.nullifier).toBe(judged.nullifier);
  });

  it('a second spot-check on the same tickets is refused (one draw per pick)', async () => {
    if (!judged.ok) throw new Error(judged.error);
    const out = await spotCheck(t, 'alice', judged.receipt, judged.frames, () => {});
    expect(out).toMatchObject({ ok: false, error: 'ticket already spent as checker' });
  });

  it('a client short of the required relays gets no pick', async () => {
    const got = await requestTickets(bases().slice(0, 1), NET, generateKeyPair(), trusted(), 2);
    expect(got).toMatchObject({ error: expect.stringMatching(/Reached 1 of the 2/) });
  });

  it('a relay outside the trusted set is not counted', async () => {
    const got = await requestTickets(bases(), NET, generateKeyPair(), new Set([relays[0]!.key.pub]), 2);
    expect('error' in got).toBe(true);
  });
});

describe('a stalled camera (T1 2026-12-20 18:40): the client sends only new frames', () => {
  const trusted = () => new Set(relays.map(r => r.key.pub));
  const bases = () => relays.map(r => `http://${r.base}`);

  /** A camera that freezes on one image for `freezeFor` reads after `freezeAt` — what a phone did at start-up. */
  function frozenCamera(person: ScriptedPerson, freezeAt = 4, freezeFor = 14) {
    let reads = 0;
    let last: Uint8Array | null = null;
    return async (): Promise<Uint8Array | null> => {
      reads++;
      if (last && reads > freezeAt && reads <= freezeAt + freezeFor) { await new Promise(r => setTimeout(r, 5)); return last; }
      last = (await person.next())?.bytes ?? null;
      return last;
    };
  }

  async function session(frame: (cam: () => Promise<Uint8Array | null>) => () => Promise<Uint8Array | null>) {
    const got = await requestTickets(bases(), NET, generateKeyPair(), trusted(), 2);
    if ('error' in got) throw new Error(got.error);
    const person = new ScriptedPerson();
    const sent: Uint8Array[] = [];
    const cam = frame(frozenCamera(person));
    const out = await judgeSession(got, 'stall', {
      status: () => {}, steps: () => {}, cue: (c) => person.onCue(c),
      frame: async () => { const f = await cam(); if (f) sent.push(f); return f; },
    });
    return { out, sent };
  }
  const sameAsPrevious = (sent: Uint8Array[]) => sent.filter((f, i) => i > 0 && sha256Hex(f) === sha256Hex(sent[i - 1]!)).length;

  it('re-encoding the frozen image (the old client) ends as static — the relay rule is unchanged', async () => {
    const { out, sent } = await session((cam) => cam);
    expect(sameAsPrevious(sent)).toBeGreaterThanOrEqual(STATIC_RUN - 1);   // + the live original = a run of STATIC_RUN
    expect(out).toMatchObject({ ok: false, failure: { kind: 'static' } });
  }, 60_000);

  it('gated on new frames, the freeze is a gap: nothing repeated is sent and the session passes', async () => {
    const { out, sent } = await session((cam) => {
      const gate = new FrameGate(false);
      return async () => { const f = await cam(); if (!f) return null; gate.begin(); return gate.accept(f) ? f : null; };
    });
    expect(sameAsPrevious(sent)).toBe(0);
    if (!out.ok) throw new Error(out.error);
    expect(out.attestation?.type).toBe(PERSONHOOD_JUDGED);
  }, 90_000);
});

describe('admission', () => {
  it('the relay not picked as judge refuses the session', async () => {
    const p = await prepare();
    const r = await judgeOver(p.checker, { network: NET, accountId: p.accountId, requestId: p.requestId, tickets: p.tickets }, new ScriptedPerson());
    expect(r.result).toMatchObject({ ok: false, error: 'this relay is not the picked judge' });
  });

  it('omitting a relay\'s ticket (choosing among subsets) is refused', async () => {
    const p = await prepare();
    const mine = p.tickets.filter(t => t.attesterPub === p.judge.key.pub);
    const r = await judgeOver(p.judge, { network: NET, accountId: p.accountId, requestId: p.requestId, tickets: mine }, new ScriptedPerson());
    expect(r.result).toMatchObject({ ok: false, error: 'too few relays: tickets are missing' });
  });

  it('a ticket re-requested for the account replaces the old one (no keeping two picks open)', async () => {
    const p = await prepare();
    expect((await ticket(p.judge, p.account, requestCommitOf(newRequestId()))).status).toBe(200);
    const r = await judgeOver(p.judge, { network: NET, accountId: p.accountId, requestId: p.requestId, tickets: p.tickets }, new ScriptedPerson());
    expect(r.result).toMatchObject({ ok: false, error: 'not the ticket this relay issued for this account' });
  });

  it('a receipt from the judge for ANOTHER account is refused by the checker', async () => {
    const a = await prepare();
    const b = await prepare();
    const fake = { network: NET, accountId: b.accountId, requestId: b.requestId, ticketsDigest: 'a'.repeat(64), nullifier: 'ab#0',
      frames: [{ h: 'a'.repeat(64), t: 0, s: 320 }], segments: { legs: [], baseline: [], actions: [], rests: [], samples: [] },
      issuedAt: Date.now(), judgePub: a.judge.key.pub, sig: '00' };
    const checker = relays.find(r => r.key.pub === pickRoles(NET, a.accountId, a.requestId, a.tickets).checker)!;
    const out = await spotOver(checker, { network: NET, accountId: a.accountId, requestId: a.requestId, tickets: a.tickets, receipt: fake }, () => []);
    expect(out.ok).toBe(false);
  });

  it('a person who closes the window mid-check ends it at once, and the relay is free for the next', async () => {
    const a = await prepare();
    const t: JudgeTickets = {
      purpose: 'open', network: NET, accountId: a.accountId, requestId: a.requestId, tickets: a.tickets,
      pick: { judge: a.judge.key.pub, checker: a.checker.key.pub }, baseOf: new Map(relays.map(r => [r.key.pub, `http://${r.base}`])),
    } as JudgeTickets;
    const person = new ScriptedPerson(), closed = new AbortController();
    let after = 0;
    const out = judgeSession(t, 'closer', {
      status: () => {}, steps: () => {}, cue: (c) => { if (closed.signal.aborted) after++; person.onCue(c); },
      frame: async () => (await person.next())?.bytes ?? null,
    }, undefined, closed.signal);
    await vi.waitFor(() => expect(a.judge.service.status().running).toBe(1));
    await new Promise(r => setTimeout(r, 200));
    const t0 = Date.now();
    closed.abort();
    expect(await out).toMatchObject({ ok: false, error: 'Cancelled' });
    expect(Date.now() - t0).toBeLessThan(100);
    await vi.waitFor(() => expect(a.judge.service.status().running).toBe(0), { timeout: 2000 });
    expect(after).toBe(0);
    // Closed before it began: no socket is opened at all.
    expect(await judgeSession(t, 'closer', { status: () => {}, steps: () => {}, cue: () => {}, frame: async () => null }, undefined, closed.signal))
      .toMatchObject({ ok: false, error: 'Cancelled' });
    expect(a.judge.service.status()).toMatchObject({ running: 0, waiting: 0 });
  });

  it('a socket that never says hello is closed', async () => {
    const ws = new WebSocket(`ws://${relays[0]!.base}/judge/session`);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      await new Promise<void>(r => ws.on('open', () => r()));
      vi.advanceTimersByTime(10_001);
    } finally { vi.useRealTimers(); }
    const code = await new Promise<number>(r => ws.on('close', (c: number) => r(c)));
    expect(code).toBe(4001);
  });

  it('a second live check from one address is refused while the first runs', async () => {
    const r = relays[0]!;
    const a = new WebSocket(`ws://${r.base}/judge/session`);
    await new Promise<void>(res => a.on('open', () => res()));
    const b = new WebSocket(`ws://${r.base}/judge/session`);
    const code = await new Promise<number>(res => b.on('close', (c: number) => res(c)));
    expect(code).toBe(4409);
    a.close();
  });
});

describe('tickets', () => {
  it('a malformed request gets no ticket; the per-address daily cap holds', async () => {
    const r = relays[0]!;
    expect((await postTicket(r, { accountId: 'nope', requestCommit: 'a'.repeat(64) })).status).toBe(400);
    // Loopback is exempt (dev); a forwarded client address is what Caddy hands the relay.
    const statuses: number[] = [];
    for (let i = 0; i < 41; i++) statuses.push((await ticket(r, generateKeyPair(), requestCommitOf(newRequestId()), '203.0.113.9')).status);
    expect(statuses.filter(s => s === 200)).toHaveLength(40);
    expect(statuses[40]).toBe(429);
    // One /64 is one bucket: a fresh IPv6 address inside it is no fresh allowance.
    for (let i = 0; i < 40; i++) await ticket(r, generateKeyPair(), requestCommitOf(newRequestId()), `2001:db8:1:2::${i.toString(16)}`);
    expect((await ticket(r, generateKeyPair(), requestCommitOf(newRequestId()), '2001:db8:1:2:ffff::1')).status).toBe(429);
    expect((await ticket(r, generateKeyPair(), requestCommitOf(newRequestId()), '2001:db8:1:3::1')).status).toBe(200);
  });
});

describe('S38 (f): the ticket request is signed by the account key', () => {
  const liveNonce = (relay: Relay, accountId: string) => liveTickets.get(`${relay.key.pub}:${NET}:${accountId}`)?.ticket.nonce;

  it('a stranger who knows the account key\'s PUBLIC half cannot replace its live ticket', async () => {
    const p = await prepare();
    const before = liveNonce(p.judge, p.accountId);
    expect(before).toBeDefined();
    const commit = requestCommitOf(newRequestId());
    // Unsigned (the request shape before the fix): refused, nothing replaced.
    expect((await postTicket(p.judge, { accountId: p.accountId, requestCommit: commit })).status).toBe(400);
    // Signed by another key, naming the victim: refused.
    const forged = signTicketRequest(NET, generateKeyPair(), commit);
    expect((await postTicket(p.judge, { ...forged, accountId: p.accountId })).status).toBe(403);
    // The victim's own signature over another commit, or another network: refused.
    const own = signTicketRequest(NET, p.account, commit);
    expect((await postTicket(p.judge, { ...own, requestCommit: requestCommitOf(newRequestId()) })).status).toBe(403);
    expect((await postTicket(p.judge, signTicketRequest('mainnet', p.account, commit))).status).toBe(403);
    expect(liveNonce(p.judge, p.accountId)).toBe(before);
  });

  it('a replay of the owner\'s signed request gets the same ticket back, never a new nonce', async () => {
    const account = generateKeyPair();
    const req = signTicketRequest(NET, account, requestCommitOf(newRequestId()));
    const first = await postTicket(relays[0]!, req);
    const again = await postTicket(relays[0]!, req);
    expect(first.status).toBe(200);
    expect(again.body.nonce).toBe(first.body.nonce);
    expect(liveNonce(relays[0]!, account.pub)).toBe(first.body.nonce);
  });

  it('a request dated outside the window is refused (a captured request does not stay usable)', async () => {
    const account = generateKeyPair();
    const commit = requestCommitOf(newRequestId());
    const old = signTicketRequest(NET, account, commit, Date.now() - TICKET_REQUEST_SKEW_MS - 5_000);
    const ahead = signTicketRequest(NET, account, commit, Date.now() + TICKET_REQUEST_SKEW_MS + 5_000);
    expect((await postTicket(relays[0]!, old)).status).toBe(400);
    expect((await postTicket(relays[0]!, ahead)).status).toBe(400);
    expect(liveNonce(relays[0]!, account.pub)).toBeUndefined();
  });
});

describe('the dev synthetic route', () => {
  it('exists only for a dev relay whose key is not baked', () => {
    const k = generateKeyPair();
    expect(devRouteAllowed({ devSynthetic: false, attester: k })).toBe(false);
    expect(devRouteAllowed({ devSynthetic: true, attester: k })).toBe(true);
    expect(devRouteAllowed({ devSynthetic: true, attester: { pub: '0310958e4029847c97e4f7f3397bf5d6bd68718fd6438e195987773639d2914334', priv: '' } })).toBe(false);
  });

  it('is a 404 on a relay without it', async () => {
    const res = await fetch(`http://${relays[0]!.base}/judge/dev-synthetic`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(404);
  });
});

describe('the spot path logs every phase and ends every wait (TESTPLAN T1 2026-12-20)', () => {
  // A checker whose detector never answers (a pool with no live worker): before, the client waited forever and
  // the relay logged nothing at all.
  const hung: Analyzer = { size: 1, frameMs: null, analyze: () => new Promise(() => {}) };
  const lines: string[] = [];
  const pair: Relay[] = [];
  const saved = { ...LIMITS };

  beforeAll(async () => {
    const keys = [generateKeyPair(), generateKeyPair()];
    for (const k of keys) pair.push(await startRelay(k, () => keys.map(x => x.pub), hung, (m) => lines.push(m)));
  });
  afterAll(() => { for (const r of pair) r.server.close(); Object.assign(LIMITS, saved); });

  /** Tickets from both, and a receipt the picked judge signed over 40 real frames — as if the session had passed. */
  async function judgedElsewhere() {
    const account = generateKeyPair();
    const requestId = newRequestId();
    const tk = await Promise.all(pair.map(r => ticket(r, account, requestCommitOf(requestId)).then(x => x.body)));
    const pick = pickRoles(NET, account.pub, requestId, tk);
    const judge = pair.find(r => r.key.pub === pick.judge)!;
    const bytes = Array.from({ length: 40 }, () => frameOf(REST));
    const receipt = signReceipt({
      purpose: 'open', network: NET, accountId: account.pub, requestId, ticketsDigest: pick.ticketsDigest, nullifier: 'ab#0',
      frames: bytes.map((b, i) => ({ h: sha256Hex(b), t: i * 70, s: 320 as const })),
      segments: { legs: [0, 1, 2, 3], baseline: [4, 5, 6, 7, 8, 9, 10, 11], rests: [31], samples: [35, 36, 37],
        actions: ['smile', 'mouth-open', 'raise-brows', 'close-eyes', 'look-left'].map((action, i) => ({ action, from: 12 + i * 3, pass: 13 + i * 3 })) },
      issuedAt: Date.now(), judgePub: judge.key.pub,
    }, judge.key.priv);
    const t: JudgeTickets = {
      purpose: 'open', network: NET, accountId: account.pub, requestId, tickets: tk, pick,
      baseOf: new Map(pair.map(r => [r.key.pub, `http://${r.base}`])),
    };
    return { t, receipt, frames: new Map(bytes.map((b, i) => [i, b])) };
  }

  it('an analysis that never finishes: the client gets an error and the relay says which phase', async () => {
    LIMITS.spotAnalyseMs = 300;
    lines.length = 0;
    const { t, receipt, frames } = await judgedElsewhere();
    const out = await spotCheck(t, 'u', receipt, frames, () => {});
    expect(out).toMatchObject({ ok: false, error: 'The check took too long — try again' });
    const log = lines.join('\n');
    expect(log).toMatch(/spot hello accepted acct=\w{12}… purpose=open receiptFrames=40/);
    expect(log).toMatch(/need sent: \d+ frames/);
    expect(log).toMatch(/frames received: \d+ \(\d+ KB\) in \d+ ms/);
    expect(log).toMatch(/analysis timed out after 300 ms/);
  });

  it('an upload that never comes: the relay answers and logs how much arrived', async () => {
    LIMITS.spotUploadMs = 300;
    lines.length = 0;
    const { t, receipt } = await judgedElsewhere();
    const checker = pair.find(r => r.key.pub === t.pick.checker)!;
    const out = await spotOver(checker, { network: NET, accountId: t.accountId, requestId: t.requestId, tickets: t.tickets, receipt }, () => []);
    expect(out).toMatchObject({ ok: false, error: 'frames did not arrive in time' });
    expect(lines.join('\n')).toMatch(/upload timed out after 300 ms: got 0\/\d+ frames/);
  });
});

describe('a message no honest client sends', () => {
  it.each(['/judge/session', '/judge/spot'])('%s: oversized or malformed, without a ticket, closes that socket and the relay goes on', async (path) => {
    const lines: string[] = [];
    const key = generateKeyPair();
    const r = await startRelay(key, () => [key.pub], new FakeAnalyzer(), m => lines.push(m));
    const hit = (send: (ws: WebSocket) => void) => new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://${r.base}${path}`);
      ws.on('error', () => {});
      ws.on('open', () => send(ws));
      ws.on('close', () => resolve());
    });
    await hit(ws => ws.send(new Uint8Array(5_000_000)));
    await hit(ws => (ws as unknown as { _socket: { write(b: Uint8Array): void } })._socket.write(Uint8Array.of(0xff, 0xff)));
    // Without the relay's own 'error' listener this is an uncaught exception, which fails the run.
    expect(lines.filter(l => l.includes('socket error')).length).toBe(2);
    expect((await fetch(`http://${r.base}/judge/status`, { headers: { 'x-network': NET } })).status).toBe(200);
    r.server.close();
  });
});
