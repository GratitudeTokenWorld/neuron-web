/**
 * The judge service (D14) on the relay's HTTP server, behind Caddy's wss:
 *
 *   POST /judge/ticket   {accountId, requestCommit} (x-network)  → JudgeTicket
 *   GET  /judge/status   → {slots, running, waiting, frameMs}     (ops)
 *   WS   /judge/session  the picked JUDGE: the whole camera session
 *   WS   /judge/spot     the picked CHECKER: frames it draws from that session
 *   POST /judge/dev-synthetic  ⚠ DEV ONLY (LOCAL_ONLY + TEST_FACE, loopback, never a baked key)
 *
 * Session socket: client → `{type:'hello', network, accountId, requestId,
 * tickets, username}`; relay → `{type:'queue', ahead}` while every slot is
 * busy, then `{type:'start', inFlight}`; client → binary JPEG frames; relay →
 * exactly one `{type:'got', seq, used}` per frame (`used` = analysed and in the
 * receipt; the client keeps only those), `{type:'cue'}`, `{type:'steps'}`, and
 * `{type:'result', ok, attestation?, nullifier?, receipt?, failure?, error?}`.
 *
 * Spot socket: hello also carries the judge's `receipt`; after `start` the
 * relay sends `{type:'need', indices}`, the client sends those frames in that
 * order, and the relay answers `result`.
 *
 * Bounds (d0-d14 §5, §8): slots = worker processes; a queue with each client's
 * place and a TTL; one live check per address (/64); a hello deadline, an idle
 * timeout, per-stage deadlines; frames over 256 KB or 640×1280 (by their own
 * header) never decoded; byte-identical frames abort; frames live in memory
 * only until analysed. Failures log counts, never a picture or an account.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { frameAllowed, SocketFrames } from './frames.js';
import { challengeOrder, judgeSession, newSessionStats, type CaptureFailure } from './session.js';
import { runSpotCheck } from './spot.js';
import { admitHello, issueTicket, pickSet, type Hello } from './tickets.js';
import type { Analyzer } from './analyzer.js';
import { attestFace } from '../attest.js';
import { readJsonBody, networkHeader } from '../http-util.js';
import {
  checkAndRecordIp, checkIpLimit, getClientIp, ipBucket, ipJudgeTicketLog, isLoopbackIp,
  JUDGE_TICKET_IP_MAX_PER_DAY, IP_MAX_PER_DAY,
} from '../rate-limit.js';
import type { AttesterKey } from '../identity-keys.js';
import {
  PERSONHOOD_JUDGED, PERSONHOOD_JUDGED_VERSION, PERSONHOOD_SPOTCHECK, PERSONHOOD_SPOTCHECK_VERSION, MAX_ATTESTATION_TTL_MS,
} from '../../src/engine/core/attestation.js';
import { BAKED_ATTESTERS } from '../../src/engine/core/trusted-attesters.js';
import {
  drawSpotCheck, receiptProblem, signReceipt, verifyReceipt, type JudgeReceipt, type TranscriptRules,
} from '../../src/core/judge-protocol.js';
import { averageDescriptors, ENROLLMENT_SAMPLES } from '../../src/core/face/matching.js';
import { FRAMES, LEGS } from '../../src/core/face/calibration.js';
import { CHALLENGE_EXPRESSIONS, EXPRESSIONS_PER_RUN } from '../../src/core/face/cues.js';

export const LIMITS = {
  /** A socket that has not said hello by then is closed. */
  helloMs: 10_000,
  /** Longest wait in line (the named remover of a queue entry). */
  queueMs: 10 * 60_000,
  /** Setup has 60 s (calibration.ts) plus the first frames; the actions get their own budget (WOTLK.FUN, owner 2026-12-19). */
  setupMs: 70_000,
  actionsMs: 135_000,
  /** No frame for this long while running: the client went away or is holding a slot without streaming. */
  idleMs: 5_000,
  /** A spot-check's upload: ~35–60 frames of ≤ 256 KB. */
  spotUploadMs: 60_000,
  /** Frames on their way at once (d0-d14 §5: one in flight caps a check at 2.3–4.4 fps, below the tested 3 fps). */
  inFlight: 3,
  /** A spot hello carries the receipt (~95 B a frame record). */
  spotHelloBytes: 512 * 1024,
  /** What a check is taken to last for the line's length — ASSUMED until measured (d0-d14 §3.4 "honest check duration UNKNOWN"). */
  assumedCheckMs: 60_000,
};

export const TRANSCRIPT_RULES: TranscriptRules = {
  // ≤ 205 s of session at the ~8 fps one worker sustains (d0-d14 §3.2), with room.
  maxFrames: 2400,
  baselineFrames: FRAMES,
  legs: LEGS.length,
  actions: EXPRESSIONS_PER_RUN + 1,
  samples: ENROLLMENT_SAMPLES,
};

const TURNS = new Set(['look-left', 'look-right']);

/** Every expression once and exactly one head turn — what a judge draws (session.ts → challengeOrder). */
export function actionsWellFormed(actions: readonly { action: string }[]): boolean {
  const names = actions.map(a => a.action);
  const expr = CHALLENGE_EXPRESSIONS.slice(0, EXPRESSIONS_PER_RUN);
  return names.length === expr.length + 1 && expr.every(e => names.includes(e))
    && names.filter(n => TURNS.has(n)).length === 1 && new Set(names).size === names.length;
}

export interface JudgeServiceOptions {
  attester: AttesterKey;
  /** null: this relay does not judge (JUDGE=0) — tickets and sockets are refused. */
  pool: Analyzer | null;
  /** ⚠ DEV: a lone LOCAL_ONLY relay picks among itself. */
  devSelfOnly: boolean;
  /** ⚠ DEV: LOCAL_ONLY + TEST_FACE — the synthetic-descriptor route exists. */
  devSynthetic: boolean;
  queueMax?: number;
  log?: (m: string) => void;
  /** Tests only: the pick set to use instead of the baked one (server.ts never passes it). */
  pickSetFor?: (network: string) => string[];
}

type Role = 'judge' | 'checker';
interface Entry { ws: WebSocket; bucket: string; role: Role; run: () => Promise<void>; timer: NodeJS.Timeout }

const json = (res: ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
};

/** A dev relay whose key is baked would turn the dev route into a mint for the real network. */
export function devRouteAllowed(o: Pick<JudgeServiceOptions, 'devSynthetic' | 'attester'>): boolean {
  return o.devSynthetic && !Object.values(BAKED_ATTESTERS).some(set => set.includes(o.attester.pub));
}

export function createJudgeService(o: JudgeServiceOptions) {
  const log = o.log ?? ((m: string) => console.log(m));
  const self = o.attester.pub;
  const slots = () => Math.max(0, o.pool?.size ?? 0);
  const queueMax = o.queueMax ?? Math.max(1, Math.floor((Math.max(1, slots()) * LIMITS.queueMs) / LIMITS.assumedCheckMs));
  let running = 0;
  const line: Entry[] = [];
  /** ipBucket → its one live socket (queued or running). */
  const live = new Map<string, WebSocket>();
  const judgeWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const spotWss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.spotHelloBytes });

  const send = (ws: WebSocket, m: unknown) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
  /** Frees the address for its next check the moment this one is decided — not when the close handshake lands. */
  const release = (bucket: string, ws: WebSocket) => { if (live.get(bucket) === ws) live.delete(bucket); };
  const tellLine = () => line.forEach((e, i) => send(e.ws, { type: 'queue', ahead: i + 1 }));
  const setFor = (network: string) => o.pickSetFor?.(network) ?? pickSet(network, self, o.devSelfOnly);

  function pumpLine() {
    while (running < slots() && line.length) {
      const e = line.shift()!;
      clearTimeout(e.timer);
      if (e.ws.readyState === 1) start(e);
    }
    tellLine();
  }

  function start(e: Entry) {
    running++;
    send(e.ws, { type: 'start', inFlight: LIMITS.inFlight });
    void e.run().catch((err) => log(`[Judge] ${e.role} error: ${(err as Error).message}`)).finally(() => {
      running--;
      release(e.bucket, e.ws);
      if (e.ws.readyState === 1) e.ws.close(1000, 'done');
      pumpLine();
    });
  }

  function enqueue(e: Entry) {
    if (running < slots() && line.length === 0) { start(e); return; }
    if (line.length >= queueMax) { e.ws.close(4503, 'busy'); return; }
    e.timer = setTimeout(() => e.ws.close(4002, 'waited too long'), LIMITS.queueMs);
    line.push(e);
    tellLine();
  }

  /** The socket's first message: hello, within helloMs, or it is closed. */
  function onHello(ws: WebSocket, req: IncomingMessage, role: Role) {
    const ip = getClientIp(req);
    const bucket = ipBucket(ip);
    if (live.has(bucket)) { ws.close(4409, 'one check per address'); return; }
    live.set(bucket, ws);
    ws.on('close', () => {
      release(bucket, ws);
      const i = line.findIndex(e => e.ws === ws);
      if (i >= 0) { clearTimeout(line[i]!.timer); line.splice(i, 1); tellLine(); }
    });
    const helloTimer = setTimeout(() => ws.close(4001, 'no hello'), LIMITS.helloMs);
    ws.once('message', (data, isBinary) => {
      clearTimeout(helloTimer);
      let h: Hello & { username?: unknown; receipt?: unknown };
      try { h = isBinary ? null! : JSON.parse(String(data)); } catch { h = null!; }
      if (!h || (h as { type?: unknown }).type !== 'hello') { ws.close(4400, 'hello expected'); return; }
      const network = h.network === 'mainnet' ? 'mainnet' : 'testnet';
      h.network = network;
      if (!checkIpLimit(ip, network)) {
        send(ws, { type: 'result', ok: false, refusal: 'rate', error: `Rate limit: max ${IP_MAX_PER_DAY[network]} verifications per IP per 24h` });
        ws.close(4429, 'rate'); return;
      }
      const admitted = admitHello(h, role, self, setFor(network));
      if (!admitted.ok) {
        log(`[Judge] ${role} hello refused: ${admitted.error}`);
        release(bucket, ws);
        send(ws, { type: 'result', ok: false, error: admitted.error });
        ws.close(4403, 'refused'); return;
      }
      const username = typeof h.username === 'string' ? h.username.slice(0, 64) : '';
      if (role === 'judge') {
        enqueue({ ws, bucket, role, timer: undefined!, run: () => runJudge(ws, ip, network, h.accountId, h.requestId, username, admitted.pick.ticketsDigest) });
      } else {
        const r = h.receipt as JudgeReceipt;
        const why = receiptProblem(r, TRANSCRIPT_RULES)
          ?? (r.network !== network || r.accountId !== h.accountId || r.requestId !== h.requestId ? 'receipt is for another request' : undefined)
          ?? (r.ticketsDigest !== admitted.pick.ticketsDigest ? 'receipt is for another ticket set' : undefined)
          ?? (r.judgePub !== admitted.pick.judge ? 'receipt is not from the picked judge' : undefined)
          ?? (!actionsWellFormed(r.segments.actions) ? 'receipt actions are not one full run' : undefined)
          ?? (Date.now() - r.issuedAt > MAX_ATTESTATION_TTL_MS || r.issuedAt > Date.now() + 60_000 ? 'receipt outside its window' : undefined)
          ?? (!verifyReceipt(r) ? 'receipt signature invalid' : undefined);
        if (why) {
          log(`[Judge] spot hello refused: ${why}`);
          release(bucket, ws);
          send(ws, { type: 'result', ok: false, error: why });
          ws.close(4403, 'refused'); return;
        }
        enqueue({ ws, bucket, role, timer: undefined!, run: () => runSpot(ws, ip, network, username, r) });
      }
    });
  }

  async function runJudge(ws: WebSocket, ip: string, network: 'testnet' | 'mainnet', accountId: string, requestId: string, username: string, ticketsDigest: string) {
    if (ws.readyState !== 1) return;
    let seq = 0;
    const frames = new SocketFrames(
      (s) => send(ws, { type: 'got', seq: s, used: true }),
      (s) => send(ws, { type: 'got', seq: s, used: false }),
    );
    let idle: NodeJS.Timeout = setTimeout(() => frames.close(), LIMITS.idleMs);
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      clearTimeout(idle);
      idle = setTimeout(() => { frames.close(); ws.close(4003, 'idle'); }, LIMITS.idleMs);
      const bytes = new Uint8Array(data as Buffer);
      const s = seq++;
      // Refused before any decoder sees it (header size, byte size).
      if (!frameAllowed(bytes)) { send(ws, { type: 'got', seq: s, used: false }); return; }
      frames.push({ bytes, seq: s });
    });
    ws.on('close', () => frames.close());
    const timeUp = () => { frames.close(); ws.close(4000, 'time is up'); };
    let timer = setTimeout(timeUp, LIMITS.setupMs);
    let acting = false;
    const stats = newSessionStats();
    try {
      const r = await judgeSession(o.pool!, frames, {
        cue: (cue) => send(ws, { type: 'cue', cue }),
        steps: (done, active, total) => {
          if (done >= 1 && !acting) { acting = true; clearTimeout(timer); timer = setTimeout(timeUp, LIMITS.actionsMs); }
          send(ws, { type: 'steps', done, active, total });
        },
      }, challengeOrder(), stats);
      if ('failure' in r) {
        const f = r.failure as CaptureFailure & { reason?: string; action?: string };
        log(`[Judge] check failed: ${f.kind}${f.reason ? `:${f.reason}` : f.action ? `:${f.action}` : ''} frames=${stats.frames} faces=${stats.faces} `
          + `misses=${stats.misses} maxgap=${stats.maxGapMs}ms size=${stats.width}x${stats.height} luma=${stats.frames ? Math.round(stats.lumaSum / stats.frames) : '-'}`
          + (stats.sweepMax >= 0 ? ` sweepDist=${stats.sweepMax.toFixed(3)}` : ''));
        send(ws, { type: 'result', ok: false, failure: r.failure });
        return;
      }
      const out = await attestFace({
        descriptor: averageDescriptors(r.descriptors), accountId, username, network, ip,
        type: PERSONHOOD_JUDGED, typeVersion: PERSONHOOD_JUDGED_VERSION,
      }, o.attester);
      if (!out.ok) { send(ws, { type: 'result', ok: false, refusal: out.refusal, error: out.error }); return; }
      const receipt = signReceipt({
        network, accountId, requestId, ticketsDigest, nullifier: out.nullifier, frames: r.frames, segments: r.segments,
        issuedAt: out.attestation.issuedAt, judgePub: self,
      }, o.attester.priv);
      log(`[Judge] judged acct=${accountId.slice(0, 12)}… frames=${stats.frames} faces=${stats.faces} maxgap=${stats.maxGapMs}ms sweepDist=${stats.sweepMax.toFixed(3)}`);
      send(ws, { type: 'result', ok: true, attestation: out.attestation, nullifier: out.nullifier, receipt });
    } finally {
      clearTimeout(timer);
      clearTimeout(idle);
      frames.close();
    }
  }

  async function runSpot(ws: WebSocket, ip: string, network: 'testnet' | 'mainnet', username: string, receipt: JudgeReceipt) {
    if (ws.readyState !== 1) return;
    const draw = drawSpotCheck(receipt.segments, (n) => crypto.getRandomValues(new Uint32Array(1))[0]! % n);
    if (!draw) { send(ws, { type: 'result', ok: false, error: 'no replayable action segment' }); return; }
    const got = new Map<number, Uint8Array>();
    const done = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), LIMITS.spotUploadMs);
      let k = 0;
      ws.on('message', (data, isBinary) => {
        if (!isBinary || k >= draw.indices.length) return;
        got.set(draw.indices[k++]!, new Uint8Array(data as Buffer));
        if (k === draw.indices.length) { clearTimeout(timer); resolve(true); }
      });
      ws.on('close', () => { clearTimeout(timer); resolve(false); });
    });
    send(ws, { type: 'need', indices: draw.indices });
    if (!await done) { send(ws, { type: 'result', ok: false, error: 'frames did not arrive in time' }); return; }
    const r = await runSpotCheck(o.pool!, receipt, draw, got);
    got.clear();
    if (!r.ok) {
      log(`[Judge] spot-check failed: ${r.reason} (drew ${draw.indices.length} frames, replayed ${draw.action.action}`
        + `${r.sweepMax !== undefined ? `, sweepDist=${r.sweepMax.toFixed(3)} restDist=${r.restMax!.toFixed(3)}` : ''})`);
      send(ws, { type: 'result', ok: false, failure: { kind: 'spot', reason: r.reason } });
      return;
    }
    const out = await attestFace({
      descriptor: r.descriptor, accountId: receipt.accountId, username, network, ip,
      type: PERSONHOOD_SPOTCHECK, typeVersion: PERSONHOOD_SPOTCHECK_VERSION, anchor: receipt.nullifier,
    }, o.attester);
    if (!out.ok) { send(ws, { type: 'result', ok: false, refusal: out.refusal, error: out.error }); return; }
    log(`[Judge] spot-checked acct=${receipt.accountId.slice(0, 12)}… (${draw.indices.length} frames, replayed ${draw.action.action}, `
      + `sweepDist=${r.sweepMax.toFixed(3)} restDist=${r.restMax.toFixed(3)})`);
    send(ws, { type: 'result', ok: true, attestation: out.attestation, nullifier: out.nullifier });
  }

  async function handleTicket(req: IncomingMessage, res: ServerResponse) {
    const network = networkHeader(req);
    if (!o.pool) { json(res, 503, { error: 'this relay does not judge' }); return; }
    if (!setFor(network).includes(self)) { json(res, 403, { error: `this relay is not an attester on ${network}` }); return; }
    const ip = getClientIp(req);
    if (!checkAndRecordIp(ipJudgeTicketLog, ipBucket(ip), JUDGE_TICKET_IP_MAX_PER_DAY)) {
      json(res, 429, { error: `Rate limit: max ${JUDGE_TICKET_IP_MAX_PER_DAY} judge tickets per address per 24h` }); return;
    }
    let body: { accountId?: unknown; requestCommit?: unknown };
    try { body = await readJsonBody(req) as typeof body; } catch (e) { json(res, 400, { error: (e as Error).message }); return; }
    if (typeof body?.accountId !== 'string' || !/^0[23][0-9a-f]{64}$/.test(body.accountId)
      || typeof body.requestCommit !== 'string' || !/^[0-9a-f]{64}$/.test(body.requestCommit)) {
      json(res, 400, { error: 'accountId (engine key) and requestCommit (sha256 hex) required' }); return;
    }
    const t = issueTicket(network, body.accountId, body.requestCommit, o.attester);
    if (!t) { res.setHeader('Retry-After', '60'); json(res, 503, { error: 'too many open judge tickets on this relay - retry shortly' }); return; }
    json(res, 200, t);
  }

  /**
   * ⚠ DEV ONLY — REMOVE BEFORE PRODUCTION (CLAUDE.md table). A judged
   * attestation for a SYNTHETIC descriptor, so E2E can create accounts with no
   * camera. Exists only on a LOCAL_ONLY + TEST_FACE relay whose key is not
   * baked (devRouteAllowed), and answers only a direct loopback socket — not
   * a forwarded one: behind Caddy every request arrives from 127.0.0.1.
   */
  async function handleDevSynthetic(req: IncomingMessage, res: ServerResponse) {
    const peer = req.socket.remoteAddress ?? '';
    if (!devRouteAllowed(o) || !isLoopbackIp(peer) || req.headers['x-forwarded-for'] !== undefined) {
      json(res, 404, { error: 'not found' }); return;
    }
    let body: Hello & { username?: unknown; descriptor?: unknown };
    try { body = await readJsonBody(req) as typeof body; } catch (e) { json(res, 400, { error: (e as Error).message }); return; }
    const network = networkHeader(req);
    body.network = network;
    const admitted = admitHello(body, 'judge', self, setFor(network));
    if (!admitted.ok) { json(res, 403, { error: admitted.error }); return; }
    const out = await attestFace({
      descriptor: body.descriptor as number[], accountId: body.accountId, username: typeof body.username === 'string' ? body.username : '',
      network, ip: getClientIp(req), type: PERSONHOOD_JUDGED, typeVersion: PERSONHOOD_JUDGED_VERSION,
    }, o.attester);
    if (!out.ok) { json(res, out.status, { error: out.error, refusal: out.refusal }); return; }
    console.warn(`[Judge] ⚠ DEV synthetic judged attestation acct=${body.accountId.slice(0, 12)}… — no camera was judged`);
    json(res, 200, { attestation: out.attestation, nullifier: out.nullifier });
  }

  return {
    /** true when the request was this service's. */
    async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const url = req.url ?? '';
      if (!url.startsWith('/judge/')) return false;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-network');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }
      if (req.method === 'POST' && url === '/judge/ticket') await handleTicket(req, res);
      else if (req.method === 'GET' && url === '/judge/status') {
        json(res, 200, { judging: !!o.pool, slots: slots(), running, waiting: line.length, queueMax, frameMs: o.pool?.frameMs ?? null });
      } else if (req.method === 'POST' && url === '/judge/dev-synthetic' && devRouteAllowed(o)) await handleDevSynthetic(req, res);
      else json(res, 404, { error: 'not found' });
      return true;
    },
    /** true when the upgrade was this service's (it then owns the socket). */
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      const url = req.url ?? '';
      const role: Role | null = url === '/judge/session' ? 'judge' : url === '/judge/spot' ? 'checker' : null;
      if (!role) return false;
      if (!o.pool) { socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return true; }
      const wss = role === 'judge' ? judgeWss : spotWss;
      wss.handleUpgrade(req, socket, head, (ws) => onHello(ws, req, role));
      return true;
    },
    status: () => ({ slots: slots(), running, waiting: line.length, queueMax }),
  };
}

export type JudgeService = ReturnType<typeof createJudgeService>;
