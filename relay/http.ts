/**
 * The relay's HTTP API (port PORT+2): CORS, the router, and the small
 * endpoints that need the running node (`/relay-info`) or nothing at all
 * (`/turn-credentials`, `/log-reload`). The router's order is the pre-split
 * if/else chain's order — prefix matches depend on it.
 */

import { handleCheckpoint, handleOutcome, handleRecall, relayCheckpointPolicy } from './checkpoints.js';
import { handleSubCut } from './sub-cuts.js';
import { createServer } from 'http';
import type { IncomingMessage, Server, ServerResponse } from 'http';
import type { Socket } from 'net';
import { promises as fs } from 'fs';
import { LISTEN, PORT, PUBLIC_HOST, RELOAD_LOG_FILE, RELOAD_LOG_MAX_BYTES, RELOAD_LOG_MAX_LINE, TLS_HOST } from './config.js';
import { tlsRelayAddr } from '../src/network/account-resolver.js';
import { getGeneration, getOperators, wipeUnfinished } from './generation.js';
import { mintTurnCredentials, readTurnSecret } from './turn.js';
import {
  handleProviders, handleFiles, handleResolve, handleBlock, handleHeadProof, handleToken, handlePendingSends, handleClaims, handleCheckpointStart,
} from './routes-archive.js';
import {
  handleRecoveryShareStore, handleRecoveryShareStatus,
  handleKeyBlobPost, handleKeyBlobGet,
} from './routes-identity.js';
import type { JudgeService } from './judge/service.js';
import type { AttesterKey } from './identity-keys.js';
import { dayOf } from '../src/engine/content/checker-draw.js';
import { handleDay, handleDayFirst, humansOn, isPeerRelay, refereesOf } from './attendance.js';
import { DRAWN_FROM, handleCheckResult, handleSeats } from './day-checks.js';
import { noteReached } from './day-over.js';
import { getClientIp, isLoopbackIp } from './rate-limit.js';
import { handleOpenLog } from './open-log.js';
import { handleLinkGet, handleLinkPost } from './link.js';
import { handleVote, handleVotes, handleVoteSync } from './votes.js';
import { voteDepsOf } from './vote-archive.js';
import { handleLabel, handleLabels, handleLabelSync, handleMyLabels } from './labels.js';
import { labelDepsOf } from './label-archive.js';
import { steadyOn } from './presence-history.js';
import { handleDayPay, handleLines, handleMyPay, handleShelf, handleShelfDay, gotAnswer } from './day-pay.js';
import { archiveOf } from './day-pay-archive.js';
import { handleOwnCheck } from './own-checks.js';
import { handlePresenceGet, handlePresencePost } from './presence.js';
import { handleHolderListPost } from './holder-lists.js';
import { handleCalibrationGet, handleCalibrationPost } from './calibration.js';

/** What the HTTP layer needs from main(): identities, and the p2p addrs once dialable. */
export interface RelayHttpContext {
  peerId: string;
  signingPubKeyStr: string;
  attester: AttesterKey;
  /** Empty until libp2p has started (relay-info's `ready: false`). */
  relayAddrs: () => string[];
  /** D14: `/judge/*` (tickets, status; the sockets are upgrades, see server.ts). */
  judge?: JudgeService;
}

function handleRelayInfo(res: ServerResponse, ctx: RelayHttpContext) {
  // Always 200, so face-verify works before or without libp2p. `ready` = the
  // p2p layer is dialable; clients retry while false rather than cache an
  // empty multiaddr list.
  const relayAddrs = ctx.relayAddrs();
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify({
    ready: relayAddrs.length > 0,
    peerId: ctx.peerId,
    multiaddrs: relayAddrs,
    wsPort: PORT,
    // The address to bake (CLOUD.md → Baked addresses); '' on a bare-IP relay.
    bootstrapAddr: TLS_HOST ? `${tlsRelayAddr(TLS_HOST)}/p2p/${ctx.peerId}` : '',
    signingPub: ctx.signingPubKeyStr,
    // Engine attester key: informational. Consensus trusts only the baked set
    // (trusted-attesters.ts, D0) — never a key learned here.
    attesterPub: ctx.attester.pub,
    // Informational: attestation never follows an announced URL (core/attester-
    // candidates.ts, SCREENING.md §15) — it derives the base from the BAKED address.
    faceVerifyUrl: TLS_HOST ? `https://${TLS_HOST}` : '',
    operators: getOperators(),       // first-N accountIds allowed to reset
    generation: getGeneration(),     // current reset epoch (clients converge to it)
  }));
}

async function handleTurnCredentials(req: IncomingMessage, res: ServerResponse) {
  // Unauthenticated on purpose: coturn caps allocations (`total-quota`) and
  // it expires in an hour; gate it on an account signature if that stops
  // sufficing. Scheme: turn.ts.
  const secret = await readTurnSecret();
  if (!secret) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'no TURN configured on this relay' }));
    return;
  }
  const host = PUBLIC_HOST || req.headers.host?.split(':')[0] || '';
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(mintTurnCredentials(secret, host, Date.now())));
}

function handleLogReload(req: IncomingMessage, res: ServerResponse) {
  // Unauthenticated (a reloading page has nothing to sign with), so body and
  // file are both bounded; excess is dropped, not buffered.
  let body = '';
  req.on('data', chunk => { if (body.length < RELOAD_LOG_MAX_LINE) body += chunk; });
  req.on('end', async () => {
    const text = body.slice(0, RELOAD_LOG_MAX_LINE).replace(/[\r\n]+/g, ' ').trim();
    const line = `[${new Date().toISOString()}] ${text}\n`;
    try {
      // Rotate: bounded at ~2 × RELOAD_LOG_MAX_BYTES.
      const st = await fs.stat(RELOAD_LOG_FILE).catch(() => null);
      if (st && st.size > RELOAD_LOG_MAX_BYTES) await fs.rename(RELOAD_LOG_FILE, `${RELOAD_LOG_FILE}.1`);
      await fs.appendFile(RELOAD_LOG_FILE, line);
    } catch { /* a diagnostic log must never fail the request */ }
    res.writeHead(204);
    res.end();
  });
}

/** What apps post to EVERY relay: one left out is blocked by the browser at all but the page's own, and nothing else shows it (votes and device links, until 2027-01-01). A test compares it with the routes. */
const POSTED_ACROSS = ['/recovery-share', '/keyblob', '/presence', '/calibration', '/own-'], POSTED_EXACTLY = new Set(['/holders', '/check-result', '/lines', '/shelf', '/checkpoint', '/recall', '/sub-cut', '/vote', '/link', '/label']);
const isPostedAcross = (url: string): boolean => POSTED_EXACTLY.has(url) || POSTED_ACROSS.some(p => url.startsWith(p));

/** `server`: one that already holds the port (server.ts takes it before it opens a store). */
export function createRelayHttpServer(ctx: RelayHttpContext, server: Server = createServer()): Server {
  return server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
    if (isLoopbackIp(getClientIp(req)) || !isPeerRelay(req)) noteReached();
    // CORS preflight for the JSON-POST endpoints; the judge's are its own. GET endpoints stay preflight-free by using query params only.
    if (isPostedAcross(req.url ?? '')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      // Must include x-network, or the cross-origin preflight to a SECOND relay
      // fails and only one custodian answers (B4).
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-network');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    }

    // Seconds, unless the disk fails (generation.ts). Of both networks: where a body names it, a caller could name the other one and have a referee sign.
    if (wipeUnfinished() && (req.method === 'POST' || req.url?.startsWith('/outcome?'))) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Retry-After': '10' });
      res.end(JSON.stringify({ error: 'the test network is being reset here - try again shortly' }));
      return;
    }

    try {
      if (ctx.judge && await ctx.judge.handleHttp(req, res)) return;
      if (req.url === '/relay-info') handleRelayInfo(res, ctx);
      else if (req.url?.startsWith('/providers')) handleProviders(req, res);
      else if (req.url?.startsWith('/turn-credentials')) await handleTurnCredentials(req, res);
      else if (req.url?.startsWith('/files')) handleFiles(req, res);
      else if (req.url?.startsWith('/resolve?')) handleResolve(req, res);
      else if (req.url?.startsWith('/block?')) handleBlock(req, res);
      else if (req.url?.startsWith('/head-proof?')) handleHeadProof(req, res);
      else if (req.method === 'GET' && (req.url?.startsWith('/checkpoint-start?') || req.url?.startsWith('/checkpoint-earlier?'))) handleCheckpointStart(req, res);
      else if (req.method === 'POST' && req.url === '/checkpoint') void handleCheckpoint(req, res, ctx.attester);
      else if (req.method === 'POST' && req.url === '/recall') await handleRecall(req, res, ctx.attester);
      else if (req.method === 'POST' && req.url === '/sub-cut') await handleSubCut(req, res, ctx.attester, relayCheckpointPolicy);
      else if (req.method === 'GET' && req.url?.startsWith('/outcome?')) void handleOutcome(req, res, ctx.attester);
      else if (req.method === 'GET' && req.url?.startsWith('/open-log?')) handleOpenLog(req, res, isPeerRelay(req));
      else if (req.method === 'POST' && req.url === '/link') await handleLinkPost(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/link?')) handleLinkGet(req, res);
      else if (req.method === 'POST' && req.url === '/vote') await handleVote(req, res, voteDepsOf(ctx.attester));
      else if (req.method === 'GET' && req.url?.startsWith('/votes?')) handleVotes(req, res, voteDepsOf(ctx.attester));
      else if (req.method === 'GET' && req.url?.startsWith('/vote-sync?')) handleVoteSync(req, res, isPeerRelay(req), voteDepsOf(ctx.attester));
      else if (req.method === 'POST' && req.url === '/label') await handleLabel(req, res, labelDepsOf(ctx.attester));
      else if (req.method === 'GET' && req.url?.startsWith('/labels?')) handleLabels(req, res, labelDepsOf(ctx.attester));
      else if (req.method === 'GET' && req.url?.startsWith('/my-labels?')) handleMyLabels(req, res, labelDepsOf(ctx.attester));
      else if (req.method === 'GET' && req.url?.startsWith('/label-sync?')) handleLabelSync(req, res, isPeerRelay(req));
      else if (req.url?.startsWith('/token?')) handleToken(req, res);
      else if (req.url?.startsWith('/pending-sends?')) handlePendingSends(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/claims?')) handleClaims(req, res);
      else if (req.method === 'POST' && req.url === '/presence') await handlePresencePost(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/presence?')) handlePresenceGet(req, res, (n, pubs) => gotAnswer(n, pubs, archiveOf(n), refereesOf(n), ctx.attester, Date.now(), steadyOn(n)));
      else if (req.method === 'GET' && req.url?.startsWith('/day?')) handleDay(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/day-first?')) handleDayFirst(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/seats?')) handleSeats(req, res, ctx.attester);
      else if (req.method === 'POST' && req.url === '/check-result') await handleCheckResult(req, res, ctx.attester.pub);
      else if (req.method === 'POST' && req.url === '/lines') await handleLines(req, res, archiveOf);
      else if (req.method === 'POST' && req.url === '/shelf') await handleShelf(req, res, archiveOf);
      else if (req.method === 'POST' && req.url?.startsWith('/own-')) await handleOwnCheck(req, res, ctx.attester, n => humansOn(n, dayOf(Date.now())) < DRAWN_FROM);
      else if (req.method === 'GET' && req.url?.startsWith('/my-pay?')) handleMyPay(req, res, archiveOf, refereesOf, ctx.attester);
      else if (req.method === 'GET' && req.url?.startsWith('/day-pay?')) handleDayPay(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/shelf-day?')) handleShelfDay(req, res);
      else if (req.method === 'POST' && req.url === '/holders') await handleHolderListPost(req, res);
      else if (req.method === 'POST' && req.url === '/calibration') await handleCalibrationPost(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/calibration?')) handleCalibrationGet(req, res);
      else if (req.method === 'POST' && req.url === '/log-reload') handleLogReload(req, res);
      else if (req.method === 'POST' && req.url === '/recovery-share') await handleRecoveryShareStore(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/recovery-share/status?')) await handleRecoveryShareStatus(req, res, ctx.attester);
      else if (req.method === 'POST' && req.url === '/keyblob') await handleKeyBlobPost(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/keyblob?')) handleKeyBlobGet(req, res);
      else {
        res.writeHead(404);
        res.end();
      }
    } catch (e) {
      console.error('[Relay] HTTP error:', e);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }
  });
}

const hangUp = (socket: Socket) => { socket.destroy(); };
/** Keeps the port and answers nobody: a caller sees a closed connection, as if no relay ran, never an answer from half-read stores. */
export function shutDoor(server: Server): void { server.on('connection', hangUp); server.closeIdleConnections(); }
export function openDoor(server: Server): void { server.off('connection', hangUp); }

/**
 * Bind the HTTP API, and make a bind failure FATAL and loud.
 *
 * The HTTP server starts before libp2p so that a libp2p failure leaves
 * attestation, recovery and the archive queries up (p2p.ts → startP2P returns
 * null and the process carries on). That intent protects HTTP; it does not
 * extend to running WITHOUT it. A relay whose HTTP API cannot bind has lost
 * the very service the ordering exists to protect, and keeping libp2p alone
 * would be a half-relay that pm2 reports as "online" — the silent failure mode.
 * Worse, EADDRINUSE on PORT+2 almost always means a second relay instance (or
 * a stale one) holds the ports, in which case libp2p fails too and the process
 * would idle on its timers forever, looking healthy.
 *
 * So: log one unmistakable line naming the port and the likely cause, and exit
 * non-zero. Under relay/ecosystem.config.cjs pm2 restarts it (a stale holder
 * may have gone by then); a persistent conflict shows as a climbing restart
 * count in `pm2 jlist`, and after `max_restarts` starts that die inside
 * `min_uptime`, as status `errored` in `pm2 list` — visible, not silent.
 * It is bound before any store is opened, so a second relay on this PORT ends
 * here without having read or written a file of the first.
 * Without the handler the 'error' event was unhandled and the process died
 * with a bare stack trace.
 */
export function listenOrExit(
  server: Server,
  port: number,
  onListening: () => void,
  exit: (code: number) => void = (code) => process.exit(code),
) {
  server.once('error', (err: NodeJS.ErrnoException) => {
    const cause = err.code === 'EADDRINUSE'
      ? 'another process holds it — most likely another relay instance on the same PORT; stop it or pick another PORT'
      : err.code === 'EACCES' ? 'permission denied (a port below 1024 needs privileges)' : err.message;
    console.error(`[Relay] FATAL: HTTP API cannot listen on port ${port} (${err.code ?? 'error'}): ${cause}. `
      + 'Exiting with code 1 — the HTTP API (attestation, recovery, archive queries) is the service this relay must provide; '
      + 'a supervisor restart will retry, and a persistent conflict shows as a climbing pm2 restart count.');
    exit(1);
  });
  if (LISTEN) server.listen(port, LISTEN, onListening); else server.listen(port, onListening);
}
