/**
 * The verified archive queries (GET, query params only, so no preflight):
 * `/providers`, `/files`, `/resolve`, `/block`, `/head-proof`, `/token`,
 * `/checkpoint-start`, `/checkpoint-earlier`,
 * `/pending-sends`, `/claims`. Every answer is self-certifying — the client re-verifies.
 * A miss that is evidence we are behind triggers a (limited) backfill.
 */

import { isClosedHere, outcomeOf } from './send-outcomes.js';
import type { IncomingMessage, ServerResponse } from 'http';
import { selectFileRecords, type FileRecord } from '../src/engine/content/file-index.js';
import { networkParam } from './http-util.js';
import { bytesToHex } from '../src/engine/core/hash.js';
import { bytesToBase64 } from '../src/engine/core/block-codec.js';
import { archivedRootOf, devicesOf, engineBlockStore } from './engine-blocks.js';
import {
  buildEarlierAnswer, buildStartAnswer, selectGenesisBlocks, selectProviderBlocks, buildHeadProof, buildTokenProof, findClaims, findPendingSends, wholeThrough,
} from './block-queries.js';
import { fileStore } from './files.js';
import { holderListsFor } from './holder-lists.js';
import { accountStore, resolveAccount } from './accounts.js';
import { relayCheckpointPolicy } from './checkpoints.js';
import { CHECKPOINT_IP_MAX, PRESENCE_IP_WINDOW_MS, PROOF_IP_MAX, checkAndRecordIp, getClientIp, ipBucket, ipCheckpointLog, ipProofLog } from './rate-limit.js';
import { usernameRegistry } from './usernames.js';
import { requestArchiveBackfill, requestInboundBackfill, requestRecordBackfill } from './backfill.js';

const query = (req: IncomingMessage) => new URL(req.url!, 'http://localhost').searchParams;

/** Accounts one `/providers?pub=…` may name (account-resolver.ts → GENESIS_QUERY_MAX). */
export const MAX_GENESIS_QUERY = 50;

export function handleProviders(req: IncomingMessage, res: ServerResponse) {
  // Provider discovery: GET /providers?network=<n>&limit=<k> (ARCHITECTURE.md
  // §8.4). Serves the PROVIDERS' own signed blocks, so a relay can choose
  // what to show but not invent or inflate. Hard-capped: unbounded would be
  // the O(N) firehose over HTTP.
  const q = query(req);
  const network = networkParam(q);
  // GET /providers?network=<n>&pub=<a>&pub=<b>…: which human is behind each
  // named account — genesis blocks, so nobody has to believe this relay (D33.2).
  const named = q.getAll('pub');
  if (named.length > 0) {
    if (named.length > MAX_GENESIS_QUERY) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: `name at most ${MAX_GENESIS_QUERY} accounts as pub=…` })); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ blocks: [], genesis: selectGenesisBlocks(engineBlockStore, network, named) })); return;
  }
  const limit = Math.min(Math.max(Number(q.get('limit')) || 20, 1), 50);
  // T4: the asker's salt picks where its page starts on the ring; none given
  // (an old client), a fresh one, so no fixed page exists to aim at.
  const asked = q.get('salt');
  const salt = asked && asked.length <= 128 ? asked : bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const blocks = selectProviderBlocks(engineBlockStore, network, limit, Date.now(), salt);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify({ blocks }));
}

export function handleFiles(req: IncomingMessage, res: ServerResponse) {
  // File index: GET /files?network=<n>[&cid=<c>[&holders=1]][&owner=<p>][&withdrawn=1][&limit=<k>]
  // (ARCHITECTURE.md §8.5). Serves UPLOADER-signed records the client
  // re-verifies. `total` is THIS archive's live-file count, never a network
  // total (no node knows one).
  const q = query(req);
  const network = networkParam(q);
  // Only a specific-cid miss is a gap worth backfilling; an unfiltered
  // browse would turn into sync-on-rejoin.
  const askedCid = q.get('cid') || undefined, owner = q.get('owner') || undefined, limit = Number(q.get('limit')) || undefined;
  // `withdrawn=1`: ONLY tombstones (how a holder learns of a deletion),
  // bounded by their retention, never a history.
  const withdrawn = q.get('withdrawn') === '1';
  const ofCid = askedCid ? fileStore.ofCid(network, askedCid) : [];
  const records: FileRecord[] = askedCid || owner
    ? selectFileRecords(askedCid ? ofCid : fileStore.ofOwner(network, owner!), { cid: askedCid, owner, withdrawn: withdrawn || undefined, limit })
    : fileStore.newest(network, withdrawn, limit);
  // `holders=1` (D32 (a)): the owners' holder lists for that cid, on request only,
  // from ALL its rows — the newest-first page is one strangers can fill.
  const rows = askedCid && q.get('holders') === '1' ? ofCid : undefined;
  const lists = rows && holderListsFor(rows);
  // A list means nothing to the reader without its owner's record, so that travels too, on the page or not.
  if (rows && lists) for (const r of rows) {
    if (lists.some(l => l.owner === r.uploaderPub) && !records.includes(r)) records.push(r);
  }
  if (askedCid && (records.length === 0 || (lists?.length === 0 && rows!.some(r => !r.removed)))) {
    requestRecordBackfill('file', `cid=${encodeURIComponent(askedCid)}${rows ? '&holders=1' : ''}`, network);
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  // LIVE files, not rows: tombstones are not files.
  res.end(JSON.stringify({ records, total: fileStore.live(network), ...(lists && { lists }) }));
}

export function handleResolve(req: IncomingMessage, res: ServerResponse) {
  // G1 directory lookup: GET /resolve?username=<u>|pub=<p>&network=<n>.
  // Query params only (no preflight); self-certifying, the client verifies.
  // Selection rules (registry authoritative, single unattested claimant) live
  // in accounts.ts → resolveAccount.
  const q = query(req);
  const network = networkParam(q);
  const pub = q.get('pub');
  const uname = q.get('username')?.trim().toLowerCase();
  const { record, missQuery } = resolveAccount(network, pub, uname, accountStore, usernameRegistry);
  if (!record) {
    // Heals the NEXT query (the client asked every relay already).
    requestRecordBackfill('account', missQuery, network);
  }
  res.writeHead(record ? 200 : 404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  if (record) {
    const { network: _n, ...clean } = record;
    res.end(JSON.stringify(clean));
  } else {
    res.end(JSON.stringify({ error: 'not found' }));
  }
}

export function handleBlock(req: IncomingMessage, res: ServerResponse) {
  // Explorer lookup by hash, for TXs outside a node's interest-scoped view.
  // Self-certifying; the client re-verifies.
  const q = query(req);
  const network = networkParam(q);
  const row = engineBlockStore.byHash(network, String(q.get('hash') || ''));
  res.writeHead(row ? 200 : 404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(row ? { block: bytesToBase64(row.block) } : { error: 'not found' }));
}

function tooManyProofs(req: IncomingMessage, res: ServerResponse): boolean {
  if (checkAndRecordIp(ipProofLog, ipBucket(getClientIp(req)), PROOF_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) return false;
  res.writeHead(429, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify({ error: 'too many requests' }));
  return true;
}

export function handleHeadProof(req: IncomingMessage, res: ServerResponse) {
  if (tooManyProofs(req, res)) return;
  // G2 proof packet for one transfer (block-queries.ts → buildHeadProof).
  // O(log n) proofs; the client verifies everything, so a bad packet just fails.
  const q = query(req);
  const network = networkParam(q);
  const pub = String(q.get('pub') || '');
  const send = String(q.get('send') || '');
  // D21: a send this referee recalled or pooled (or settled long ago) is never claimable — a packet for it would buy a
  // receive whose credit stays pending forever. Advisory: the chain decides (send-outcomes.ts).
  if (isClosedHere(network, send, engineBlockStore)) {
    const kind = outcomeOf(network, send)?.kind;
    res.writeHead(410, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: kind ? `send ${kind === 'pool' ? 'pooled' : 'recalled'} by its sender (D21)` : 'send already settled' }));
    return;
  }
  const proof = buildHeadProof(engineBlockStore, network, pub, send);
  if (!proof.ok && proof.tooLong) {
    res.writeHead(409, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'sender has not checkpointed: history too long for a packet' }));
  } else if (!proof.ok) {
    // A chain we cannot serve is free evidence we are behind: backfill.
    requestArchiveBackfill(pub, network, proof.haveIndex);
    res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'chain incomplete or send unknown' }));
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(proof.body));
  }
}

export function handleToken(req: IncomingMessage, res: ServerResponse) {
  if (tooManyProofs(req, res)) return;
  // G2 for NFTs: prove the token's nft-mint against the MINTER's chain, as
  // /head-proof does (the transfer packet proves only the send).
  const q = query(req);
  const network = networkParam(q);
  const tokenId = String(q.get('id') || '');
  const proof = buildTokenProof(engineBlockStore, network, tokenId);
  if (!proof) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'token unknown or minter chain incomplete' }));
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(proof));
  }
}

/**
 * `/checkpoint-start?network&pub` and `/checkpoint-earlier?network&hash` (§4.6): what
 * a node starting a chain at its checkpoint fetches. Each reads the whole
 * archived chain and re-checks a provider's receipts, so they share the
 * checkpoint requests' IP limit.
 */
export function handleCheckpointStart(req: IncomingMessage, res: ServerResponse) {
  const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
  if (!checkAndRecordIp(ipCheckpointLog, getClientIp(req), CHECKPOINT_IP_MAX, Date.now(), PRESENCE_IP_WINDOW_MS)) {
    res.writeHead(429, headers); res.end(JSON.stringify({ error: 'too many requests' })); return;
  }
  const q = query(req);
  const network = networkParam(q);
  const policy = relayCheckpointPolicy(network);
  const body = req.url!.startsWith('/checkpoint-earlier')
    ? buildEarlierAnswer(engineBlockStore, network, String(q.get('hash') || ''), policy.periodMs)
    : buildStartAnswer(engineBlockStore, network, String(q.get('pub') || ''), policy);
  res.writeHead(body ? 200 : 404, headers);
  res.end(JSON.stringify(body ?? { error: 'no permanent checkpoint here, or the chain is incomplete' }));
}

export function handleClaims(req: IncomingMessage, res: ServerResponse) {
  // Which of these sends (`of`, at most MAX_SENDS_NAMED) their recipients took: the receives themselves, which the client verifies.
  const q = query(req);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify({ claims: findClaims(engineBlockStore, networkParam(q), q.getAll('of')) }));
}

export function handlePendingSends(req: IncomingMessage, res: ServerResponse) {
  // Offline-transfer discovery: which send / nft-send blocks address `pub`.
  // Only a HINT — the client verifies what it then claims. `of`: claimed
  // sends a recovered device still needs the sender of.
  const q = query(req);
  const network = networkParam(q);
  const pub = q.get('pub');
  // D21: recalled, pooled or settled here — never offered as claimable.
  const { headIndex, sends } = pub ? findPendingSends(engineBlockStore, network, pub, {
    named: q.getAll('of'), closed: hash => isClosedHere(network, hash, engineBlockStore), rootOf: p => archivedRootOf(network, p),
  }) : { headIndex: -1, sends: [] };
  // Nothing addressed to an account we DO know about may mean nothing was
  // sent, or may mean we slept through it. Ask a peer which it is.
  if (pub && !engineBlockStore.hasInbound(network, pub)) requestInboundBackfill(pub, network);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  // `whole`: so a device whose block never arrived here sends it again (network/node/claims.ts).
  // `devices`: a device has its own key, and its owner may have added it elsewhere (network/node/own-devices.ts).
  const devices = pub ? devicesOf(network, pub) : [];
  res.end(JSON.stringify({ headIndex, whole: pub ? wholeThrough(engineBlockStore, network, pub) : -1, sends, ...(devices.length > 0 && { devices }) }));
}
