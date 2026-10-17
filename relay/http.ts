/**
 * The relay's HTTP API (port PORT+2): CORS, the router, and the small
 * endpoints that need the running node (`/relay-info`) or nothing at all
 * (`/turn-credentials`, `/log-reload`). The router's order is the pre-split
 * if/else chain's order — prefix matches depend on it.
 */

import { createServer } from 'http';
import type { IncomingMessage, ServerResponse } from 'http';
import { promises as fs } from 'fs';
import { PORT, PUBLIC_HOST, RELOAD_LOG_FILE, RELOAD_LOG_MAX_BYTES, RELOAD_LOG_MAX_LINE } from './config.js';
import { getGeneration, getOperators } from './generation.js';
import { mintTurnCredentials, readTurnSecret } from './turn.js';
import {
  handleProviders, handleFiles, handleResolve, handleBlock, handleHeadProof, handleToken, handlePendingSends,
} from './routes-archive.js';
import {
  handleRecoveryShareStore, handleRecoveryShareStatus, handleRecoveryChallenge, handleRecoveryRelease,
  handleKeyBlobPost, handleKeyBlobGet, handleFaceVerifyChallenge, handleFaceVerify,
} from './routes-identity.js';
import type { AttesterKey } from './identity-keys.js';

/** What the HTTP layer needs from main(): identities, and the p2p addrs once dialable. */
export interface RelayHttpContext {
  peerId: string;
  signingPubKeyStr: string;
  attester: AttesterKey;
  /** Empty until libp2p has started (relay-info's `ready: false`). */
  relayAddrs: () => string[];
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
    signingPub: ctx.signingPubKeyStr,
    faceVerifyUrl: '',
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

export function createRelayHttpServer(ctx: RelayHttpContext) {
  return createServer(async (req, res) => {
    // CORS preflight for the JSON-POST endpoints (face-verify, recovery-share,
    // keyblob). GET endpoints stay preflight-free by using query params only.
    if (req.url?.startsWith('/face-verify') || req.url?.startsWith('/recovery-share') || req.url?.startsWith('/keyblob')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      // Must include x-network, or the cross-origin preflight to a SECOND relay
      // fails and only one attester responds (B4).
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-network');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    }

    try {
      if (req.url === '/relay-info') handleRelayInfo(res, ctx);
      else if (req.url?.startsWith('/providers')) handleProviders(req, res);
      else if (req.url?.startsWith('/turn-credentials')) await handleTurnCredentials(req, res);
      else if (req.url?.startsWith('/files')) handleFiles(req, res);
      else if (req.url?.startsWith('/resolve?')) handleResolve(req, res);
      else if (req.url?.startsWith('/block?')) handleBlock(req, res);
      else if (req.url?.startsWith('/head-proof?')) handleHeadProof(req, res);
      else if (req.url?.startsWith('/token?')) handleToken(req, res);
      else if (req.url?.startsWith('/pending-sends?')) handlePendingSends(req, res);
      else if (req.method === 'POST' && req.url === '/log-reload') handleLogReload(req, res);
      else if (req.method === 'POST' && req.url === '/recovery-share') await handleRecoveryShareStore(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/recovery-share/status?')) handleRecoveryShareStatus(req, res);
      else if (req.method === 'POST' && req.url === '/recovery-share/challenge') handleRecoveryChallenge(req, res);
      else if (req.method === 'POST' && req.url === '/recovery-share/release') await handleRecoveryRelease(req, res);
      else if (req.method === 'POST' && req.url === '/keyblob') await handleKeyBlobPost(req, res);
      else if (req.method === 'GET' && req.url?.startsWith('/keyblob?')) handleKeyBlobGet(req, res);
      else if (req.method === 'POST' && req.url === '/face-verify/challenge') handleFaceVerifyChallenge(req, res);
      else if (req.method === 'POST' && req.url === '/face-verify/verify') await handleFaceVerify(req, res, ctx.attester);
      else {
        res.writeHead(404);
        res.end();
      }
    } catch (e) {
      console.error('[FaceVerify] HTTP error:', e);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }
  });
}
