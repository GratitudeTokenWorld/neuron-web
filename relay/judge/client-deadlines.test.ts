import '../test-data-dir.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { judgeSession, spotCheck, JUDGE_DEADLINES, SPOT_DEADLINES, type JudgeTickets } from '../../src/network/judge-client.js';
import type { JudgeReceipt } from '../../src/core/judge-protocol.js';
import { CAMERA_STATUS } from '../../src/core/camera-status-text.js';

/**
 * Every wait on a relay socket ends — with an error the UI shows — when the
 * relay goes quiet (TESTPLAN T1 2026-12-20: a person was left on a spinner and
 * neither relay logged a thing). A scripted relay plays each silent phase.
 */

type Script = (ws: WsSocket) => void;
const server = http.createServer();
const wss = new WebSocketServer({ noServer: true });
let base = '';
let script: Script = () => {};

beforeAll(async () => {
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => script(ws)));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });

const CHECKER = '03' + 'c'.repeat(64);
const JUDGE = '02' + 'd'.repeat(64);
const tickets = (): JudgeTickets => ({
  purpose: 'open', network: 'testnet', accountId: '02' + 'a'.repeat(64), requestId: 'b'.repeat(32), tickets: [],
  pick: { participants: [JUDGE, CHECKER], judge: JUDGE, checker: CHECKER, ticketsDigest: 'e'.repeat(64) },
  baseOf: new Map([[JUDGE, base], [CHECKER, base]]),
});
const receipt = {} as JudgeReceipt;
const frames = new Map([[0, new Uint8Array([0xff, 0xd8, 1])], [1, new Uint8Array([0xff, 0xd8, 2])]]);
const fast = { firstReplyMs: 200, queuedMs: 400, verdictMs: 300 };
const onHello = (ws: WsSocket, then: () => void) => ws.once('message', () => then());

describe('spotCheck: a silent checker is an error within its deadline', () => {
  it('ships deadlines that cover the relay\'s own (upload 60 s + analysis 60 s; queue 10 min)', () => {
    expect(SPOT_DEADLINES.verdictMs).toBeGreaterThan(120_000);
    expect(SPOT_DEADLINES.queuedMs).toBeGreaterThan(10 * 60_000);
  });

  it('a relay that accepts the socket and never answers', async () => {
    script = () => {};
    const t0 = Date.now();
    const out = await spotCheck(tickets(), 'u', receipt, frames, () => {}, fast);
    expect(out).toMatchObject({ ok: false, error: 'The second relay did not answer — try again' });
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('a relay that starts and never asks for the frames', async () => {
    script = (ws) => onHello(ws, () => ws.send(JSON.stringify({ type: 'start', inFlight: 3 })));
    const out = await spotCheck(tickets(), 'u', receipt, frames, () => {}, fast);
    expect(out).toMatchObject({ ok: false, error: 'The second relay did not ask for the frames — try again' });
  });

  it('a relay that gets the frames and never gives a verdict; the status names each phase', async () => {
    let got = 0;
    script = (ws) => {
      ws.on('message', (d, bin) => { if (bin) got++; });
      onHello(ws, () => { ws.send(JSON.stringify({ type: 'start', inFlight: 3 })); ws.send(JSON.stringify({ type: 'need', indices: [0, 1] })); });
    };
    const said: string[] = [];
    const out = await spotCheck(tickets(), 'u', receipt, frames, (s) => said.push(s), fast);
    expect(out).toMatchObject({ ok: false, error: 'The second relay did not finish its check in time — try again' });
    expect(got).toBe(2);
    expect(said).toEqual(expect.arrayContaining([CAMERA_STATUS.sendingFrames(2), CAMERA_STATUS.checkerChecking(2)]));
  });

  it('a queue message re-arms with the queue deadline, and a verdict still ends it', async () => {
    script = (ws) => onHello(ws, () => {
      ws.send(JSON.stringify({ type: 'queue', ahead: 1 }));
      setTimeout(() => ws.send(JSON.stringify({ type: 'result', ok: false, error: 'refused' })), 300);   // > firstReplyMs, < queuedMs
    });
    const out = await spotCheck(tickets(), 'u', receipt, frames, () => {}, fast);
    expect(out).toMatchObject({ ok: false, error: 'refused' });
  });

  it('an unreachable relay is an error, not a wait', async () => {
    const t = tickets();
    t.baseOf.set(CHECKER, 'http://127.0.0.1:1');
    const out = await spotCheck(t, 'u', receipt, frames, () => {}, fast);
    expect(out.ok).toBe(false);
  });
});

describe('judgeSession: a silent judge is an error within its deadline', () => {
  const ui = { status: () => {}, cue: () => {}, steps: () => {}, frame: async () => new Uint8Array([0xff, 0xd8, 0xff]) };
  const quick = { firstReplyMs: 200, queuedMs: 400, silentMs: 300 };

  it('ships a silence deadline above the relay\'s slowest ack (hung worker 10 s + second look 10 s)', () => {
    expect(JUDGE_DEADLINES.silentMs).toBeGreaterThan(20_000);
  });

  it('a relay that never answers the hello', async () => {
    script = () => {};
    const out = await judgeSession(tickets(), 'u', ui, quick);
    expect(out).toMatchObject({ ok: false, error: 'The judge relay did not answer — try again' });
  });

  it('a relay that starts the session and then goes quiet', async () => {
    script = (ws) => onHello(ws, () => ws.send(JSON.stringify({ type: 'start', inFlight: 1 })));
    const out = await judgeSession(tickets(), 'u', ui, quick);
    expect(out).toMatchObject({ ok: false, error: 'The judge relay stopped answering — try again' });
  });
});
