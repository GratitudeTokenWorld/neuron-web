/**
 * NeuronChain relay / super-node (`npm run relay`, run via tsx). Ports: PORT
 * (9090) libp2p WebSocket, +1 TCP, +2 HTTP API. Roles: circuit relay v2 + DHT
 * server + GossipSub router; personhood ATTESTER (/judge, D14); recovery-share
 * custodian; archive (engine blocks, account/file records, key blobs) behind the
 * verified archive queries. docs/SUPERNODE.md.
 *
 * This file only WIRES the relay together: take the HTTP port, load state, start
 * the timers, answer on HTTP, then start libp2p. Each concern lives in its own relay/ module, and each piece
 * of mutable state has exactly one owner module:
 *
 *   config.ts          every env var and shared constant
 *   persist.ts         durableSaver (crash-safe files, each written by one save at a time)
 *   append-log.ts      a file that only grows, for the block archive
 *   identity-keys.ts   peer / signing / attester keys
 *   rate-limit.ts      client IP, loopback exemption, per-IP windows
 *   challenges.ts      single-use attestation + recovery sessions
 *   face.ts            face DB + the raw-descriptor match gate
 *   face-slots.ts      provisional face slots (pendingFaceUses) and when one is given back
 *   usernames.ts       attested username registry
 *   recovery.ts        recovery shares, release backoff, share wrapping
 *   keyblobs.ts        key-blob archive
 *   accounts.ts        account-record archive + /resolve selection
 *   files.ts           file-record archive + tombstone retirement
 *   holder-lists.ts    owner-signed holder lists of public files (/holders, D32 (a))
 *   presence.ts        held presence beacons, asked for (/presence, D8)
 *   calibration.ts     held signed calibration results, asked for (/calibration, D11)
 *   engine-blocks.ts   engine-block archive + fork (conflict) detection
 *   block-queries.ts   pure queries over block rows (proofs, sends, providers)
 *   backfill*.ts       demand-driven backfill from peers, and its limiter
 *   generation.ts      operators, reset epoch, the network wipe
 *   turn.ts            TURN credential minting
 *   http*.ts, routes-*.ts   the HTTP API
 *   attest.ts          the gates every personhood attestation passes
 *   judge/             D14: tickets, the judged session, the spot-check, the worker pool
 *   p2p.ts             libp2p node, mesh, gossip handlers
 *
 * ⚠ relay/ is typechecked (tsconfig.relay.json) and the pure parts are pinned by
 * relay/*.test.ts, but the HTTP routes and p2p wiring are covered by nothing but
 * the live smoke probe (scripts/g1-resolve-smoke.mts).
 */

import { promises as fs } from 'fs';
import { createServer } from 'http';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { applyGossipsubCompat } from '../src/network/gossipsub-compat.js';
import { ARCHIVE_ENABLED, DATA_DIR, JUDGE_ENABLED, JUDGE_QUEUE_MAX, JUDGE_WORKERS, PEER_RELAYS, PORT } from './config.js';
import { JudgePool } from './judge/pool.js';
import { createJudgeService } from './judge/service.js';
import { sealKeyTick } from './seal-key.js';
import { loadOrCreateAttesterKey, loadOrCreatePrivKey, loadOrCreateSigningKey } from './identity-keys.js';
import { loadFaceDB, saveFaceDB } from './face.js';
import { peerHeldAsker, releaseStaleFaceUses, releaseUnopenedSlots } from './face-slots.js';
import { pickSet } from './judge/tickets.js';
import { peerAbleAsker } from './judge/absence.js';
import { peerRelayHttpBase } from '../src/network/account-resolver.js';
import { loadUsernames, saveUsernames } from './usernames.js';
import { continueWipe, loadGeneration, loadOperators, saveOperators, saveStores, wipeUnfinished } from './generation.js';
import { loadRecoveryShares, saveRecoveryShares } from './recovery.js';
import { admissionPolicyFor, engineBlockStore, loadEngineBlocks, releaseDeferredEngineBlocks, saveEngineBlocks, setOpenAdmissionPolicy, judgedBy } from './engine-blocks.js';
import { STORAGE_EPOCH_MS } from '../src/engine/content/provider-ledger.js';
import { askPeers, requestArchiveBackfill } from './backfill.js';
import { wholeThrough } from './block-queries.js';
import { identityPolicy } from '../src/engine/core/trusted-attesters.js';
import { loadKeyBlobs, saveKeyBlobs } from './keyblobs.js';
import { loadAccounts, saveAccounts, sweepPendingAccounts } from './accounts.js';
import { TOMBSTONE_SWEEP_MS, loadFiles, retireExpiredTombstones, saveFiles } from './files.js';
import { loadHolderLists, saveHolderLists, sweepHolderLists } from './holder-lists.js';
import { IP_LOG_SWEEP_MS, sweepIpLogs } from './rate-limit.js';
import { onHeard, onPresenceOpenMissing, sweepPresence } from './presence.js';
import { sweepProbeResults } from './calibration.js';
import { createRelayHttpServer, listenOrExit, openDoor, shutDoor } from './http.js';
import { loadSendOutcomes, reconcileTentative, saveSendOutcomes } from './send-outcomes.js';
import { loadSubCuts, saveSubCuts } from './sub-cuts.js';
import { loadUnseen, saveUnseen, sweepUnseen } from './unseen-locks.js';
import { loadUbiPot, saveUbiPot, potEventsOf } from './ubi-pot.js';
import { loadDayChecks } from './day-checks.js';
import { closeDayPay, loadDayPay, MAX_ANSWER, setOwnKey } from './day-pay.js';
import { closingOf, dayOverTick, givesDepsOf } from './day-pay-archive.js';
import { loadGives } from './gives.js';
import { loadVotes, votesTick } from './votes.js';
import { labelsTick, loadLabels } from './labels.js';
import { labelDepsOf } from './label-archive.js';
import { voteDepsOf } from './vote-archive.js';
import { loadOpenLog, openLogTick, setLogKey } from './open-log.js';
import { loadOwnChecks } from './own-checks.js';
import { loadPresenceHistory, presenceHistoryTick } from './presence-history.js';
import { attendanceTick, heardOn, loadAttendance, isRevoked, noteHeard, personsOf, refereesOf, saveAttendance } from './attendance.js';
import { relayCheckpointPolicy, setD21Overrides } from './checkpoints.js';
import { startP2P, type RelayNode } from './p2p.js';

// gossipsub 14.x ↔ libp2p 3.x interop shims, shared with the browser build
// (src/network/gossipsub-compat.ts).
applyGossipsubCompat();

/**
 * Every background timer the stores need, started once they are loaded: a save
 * must not write a store that is still being read.
 */
function startTimers() {
  const every = (ms: number, save: () => Promise<void>, what: string) => setInterval(() => { save().catch((e) => console.error(`[Relay] ${what} not persisted, tried again:`, e)); }, ms);
  // Flush periodically rather than on every block (archival is append-heavy).
  every(5_000, saveEngineBlocks, 'blocks');
  setInterval(() => { releaseDeferredEngineBlocks(); }, 20_000).unref?.();
  setInterval(releaseStaleFaceUses, 60_000);
  setInterval(() => { sealKeyTick(); }, 600_000).unref?.();
  every(5_000, saveFaceDB, 'faces');
  every(5_000, saveKeyBlobs, 'key blobs');
  every(5_000, saveRecoveryShares, 'recovery shares');
  setInterval(sweepIpLogs, IP_LOG_SWEEP_MS).unref?.();
  setInterval(sweepPresence, IP_LOG_SWEEP_MS).unref?.();
  setInterval(sweepProbeResults, IP_LOG_SWEEP_MS).unref?.();
  every(5_000, saveAccounts, 'accounts');
  setInterval(() => { sweepPendingAccounts(); }, 60_000).unref?.();
  every(5_000, saveFiles, 'file records');
  setInterval(retireExpiredTombstones, TOMBSTONE_SWEEP_MS).unref?.();
  every(TOMBSTONE_SWEEP_MS, () => { sweepHolderLists(); return saveHolderLists(); }, 'holder lists');
  every(5_000, saveUsernames, 'usernames');
  every(5_000, saveOperators, 'operators');
  every(5_000, continueWipe, 'the testnet wipe');
  every(5_000, async () => { await Promise.all([saveSendOutcomes(), saveSubCuts(), saveUnseen(), saveUbiPot()]); }, 'referee state');
}

/** Well within the time pm2 gives a relay to stop (ecosystem.config.cjs → kill_timeout). */
const NODE_STOP_MS = 5_000;

/** Once HTTP is up it goes on serving, whatever fails after it. */
let serving = false;

// ── Start relay ───────────────────────────────────────────────────────────────

async function main() {
  // Every store has one writer. The port is what the system lets one process hold, and frees when it dies: taken before
  // any file is touched, and kept until the process ends. A bind failure is fatal (http.ts → listenOrExit).
  const httpServer = createServer();
  shutDoor(httpServer);
  await new Promise<void>(taken => listenOrExit(httpServer, PORT + 2, taken));
  console.log(`[Relay] Port ${PORT + 2} is ours: reading the stores`);
  await fs.mkdir(DATA_DIR, { recursive: true });
  const privKey = await loadOrCreatePrivKey();
  const peerId = peerIdFromPrivateKey(privKey);
  const signingKey = await loadOrCreateSigningKey();
  const attester = await loadOrCreateAttesterKey();
  console.log(`[Attester] personhood attester pub: ${attester.pub}`);
  // ⚠ DEV ONLY (LOCAL_ONLY): a lone local relay admits opens it attested itself,
  // at the dev client's quorum — mirrors __DEV_ATTESTERS__ (vite.config.ts).
  // Admission only; consensus is each client's addBlock.
  if (process.env.LOCAL_ONLY) {
    const k = Number(process.env.REQUIRED_ATTESTERS) >= 1 ? Number(process.env.REQUIRED_ATTESTERS) : 1;
    // This relay's key ONLY (the dev client trusts the same set, engine-ledger.ts): counted with the
    // unreachable baked boxes it would be n = 3 at k = 1, which cannot referee D21 (2k > n).
    setOpenAdmissionPolicy((n) => identityPolicy(n, [attester.pub], k));
    console.warn(`[Attester] LOCAL_ONLY: admitting opens attested by this relay at k=${k} — DEV ONLY`);
    const recallAfterMs = Number(process.env.RECALL_AFTER_MS);
    if (recallAfterMs > 0) {
      setD21Overrides({ recallAfterMs });
      console.warn(`[Outcome] LOCAL_ONLY: recall horizon ${recallAfterMs} ms — DEV ONLY`);
    }
  }
  await loadFaceDB();
  await loadUsernames();
  await loadOperators();
  await loadGeneration();
  // Not gated on ARCHIVE_ENABLED: shares are identity infrastructure, not archival.
  await loadRecoveryShares();
  // The engine archive first: the directory admits a record only for an account whose open it holds (S40 (c)).
  // Before the archive: a send's first sight here must survive a restart (send-outcomes.ts).
  if (ARCHIVE_ENABLED) { await loadSendOutcomes(); await loadSubCuts(); await loadUnseen(); await loadUbiPot(); await loadAttendance(); await loadPresenceHistory(); await loadGives(); setLogKey(attester); await loadOpenLog(); await loadVotes(); await loadLabels(); await loadDayChecks(); await loadDayPay(); await loadOwnChecks(); }
  if (ARCHIVE_ENABLED) { await loadEngineBlocks(); await loadKeyBlobs(); await loadAccounts(); await loadFiles(); await loadHolderLists(); }
  // Cut off by a crash or a stop: done from this disk, with no other relay asked, and before anybody is answered.
  await continueWipe();
  startTimers();

  // Not only once libp2p runs: without it the relay serves too, and has as much to write.
  let node: RelayNode | null = null, stopping = false;
  const shutdown = async () => {
    if (stopping) return;   // npm and pm2 may both send the signal
    stopping = true;
    shutDoor(httpServer);   // not closed: the port stays ours while the stores are written
    // Nothing more comes in, then all is written. Should libp2p hang, it must not take the stores with it.
    await Promise.race([Promise.resolve(node?.stop()).catch((e) => console.error('[Relay] libp2p did not stop:', e)), new Promise(r => setTimeout(r, NODE_STOP_MS))]);
    await saveStores().catch(() => {});   // each failure is logged there
    try { closeDayPay(); } catch (e) { console.error('[Relay] the day\'s pay was not closed:', e); }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Once at boot (tombstones that expired while we were down), then on its timer —
  // running it here also means a fault in it shows at startup, not 60 s later.
  if (ARCHIVE_ENABLED) retireExpiredTombstones();
  if (ARCHIVE_ENABLED) setInterval(() => sweepUnseen((network, pub) => engineBlockStore.head(network, pub)), 3_600_000).unref?.();
  // Who is there, the day's number, and what the day pays (attendance.ts, day-checks.ts, day-pay.ts).
  if (ARCHIVE_ENABLED) {
    setOwnKey(attester.pub);
    onHeard((network, pub, ts, checkMe, kind) => noteHeard(network, pub, ts, checkMe, Date.now(), kind));
    setInterval(() => {
      for (const network of ['testnet', 'mainnet']) {
        if (network === 'testnet' && wipeUnfinished()) continue;
        attendanceTick(network, { me: attester, referees: refereesOf(network), persons: pub => personsOf(network, pub), revoked: pub => isRevoked(network, pub),
          missing: pub => requestArchiveBackfill(pub, network, -1), ask: askPeers })
          .catch(e => console.error(`[Day] ${network}: this step failed, tried again in a minute:`, e));
        presenceHistoryTick(network, { heardOn: day => heardOn(network, day), personOf: pub => personsOf(network, pub)[0] }).then(said => { if (said) console.log(said); })
          .catch(e => console.error(`[Presence] ${network}: when devices are on is not persisted:`, e));
        openLogTick(network, { referees: refereesOf(network), ask: askPeers, judgedBy: hash => judgedBy(network, hash),
          archived: () => [...potEventsOf(network).opens.values()].reduce((a, b) => a + b, 0) })
          .then(said => { if (said) console.log(said); }).catch(e => console.error(`[Humans] ${network}: the log of judged accounts is not persisted:`, e));
        votesTick(network, voteDepsOf(attester)(network)).then(said => said.forEach(s => console.log(s))).catch(e => console.error(`[Vote] ${network}: what people signed is not persisted:`, e));
        labelsTick(network, labelDepsOf(attester)(network)).then(said => { if (said) console.log(said); }).catch(e => console.error(`[Labels] ${network}: what people said is not persisted:`, e));
        void dayOverTick(network, closingOf(network, attester, path => askPeers(path, MAX_ANSWER)), givesDepsOf(network));
      }
      saveAttendance().catch(e => console.error('[Relay] who was heard is not persisted:', e));
    }, Math.min(60_000, STORAGE_EPOCH_MS / 48)).unref?.();
  }
  // A beacon from a directory-known account whose open we lack: we probably
  // missed its gossip, so ask peers (through the one limiter) — S40's race.
  onPresenceOpenMissing((network, pub) => requestArchiveBackfill(pub, network, wholeThrough(engineBlockStore, network, pub)));

  // D14: the judge's worker processes, before HTTP so /judge never answers
  // without them. A pool that cannot start leaves a relay that cannot attest —
  // said loudly, but the archive and custody keep serving.
  let pool: JudgePool | null = null;
  if (JUDGE_ENABLED) {
    try {
      pool = await JudgePool.start(JUDGE_WORKERS);
      console.log(`[Judge] ${pool.size} worker process(es) ready`);
    } catch (e) {
      console.error(`[Judge] FAILED to start the worker pool — this relay cannot judge or attest: ${(e as Error).message}`);
    }
  }
  const devSelfOnly = !!process.env.LOCAL_ONLY;
  const judge = createJudgeService({
    attester, pool, devSelfOnly, queueMax: JUDGE_QUEUE_MAX,
    askPeers: peerAbleAsker(PEER_RELAYS.map(peerRelayHttpBase).filter((b): b is string => !!b)),
    // ⚠ DEV ONLY: the synthetic-descriptor route (service.ts → devRouteAllowed).
    devSynthetic: devSelfOnly && process.env.TEST_FACE === '1',
  });

  // relayAddrs is populated after libp2p starts; empty until then (relay-info returns [] multiaddrs)
  let relayAddrs: string[] = [];

  // ── HTTP API (answers BEFORE libp2p so face-verify works even if libp2p's ports conflict) ──
  createRelayHttpServer({
    peerId: peerId.toString(),
    signingPubKeyStr: signingKey.pubKeyStr,
    attester,
    relayAddrs: () => relayAddrs,
    judge,
  }, httpServer);
  // The judge's are the only sockets here; any other upgrade is hung up on.
  httpServer.on('upgrade', (req, socket, head) => { if (!judge.handleUpgrade(req, socket, head)) socket.destroy(); });
  // Give back a face slot whose attempt provably never became an account (face-slots.ts).
  const askHeld = peerHeldAsker(PEER_RELAYS.map(peerRelayHttpBase).filter((b): b is string => !!b));
  setInterval(() => {
    releaseUnopenedSlots({
      quorum: (n) => Math.max(2, Object.values(admissionPolicyFor(n).require).reduce((k, t) => k + t.min, 0)),   // a lone dev relay: as two
      others: (n) => pickSet(n, attester.pub, devSelfOnly).filter(p => p !== attester.pub),
      ask: askHeld,
      hasOpen: (n, a) => engineBlockStore.hasOpen(n, a),
    }).catch((e) => console.error('[Attester] slot release sweep failed:', e));
  }, 60_000).unref?.();
  // D21: a tentative recall/pool that can no longer reach k becomes a claim (send-outcomes.ts).
  const peerBases = PEER_RELAYS.map(peerRelayHttpBase).filter((b): b is string => !!b);
  const askOutcome = async (network: string, send: string) => (await Promise.allSettled(peerBases.map(async (b) => {
    const r = await fetch(`${b}/outcome?network=${network}&send=${send}`, { signal: AbortSignal.timeout(5_000) });
    return r.ok ? r.json() : null;
  }))).flatMap(x => (x.status === 'fulfilled' && x.value ? [x.value] : []));
  setInterval(() => {
    (async () => {
      for (const n of ['testnet', 'mainnet'] as const) await reconcileTentative(relayCheckpointPolicy(n), attester.pub, askOutcome);
      await saveSendOutcomes();
    })().catch((e) => console.error('[Outcome] reconcile sweep failed:', e));
  }, 5 * 60_000).unref?.();
  openDoor(httpServer);
  console.log(`[Relay] HTTP/face-verify server listening on port ${PORT + 2}`);
  serving = true;

  // ── Start libp2p node ────────────────────────────────────────────────────────
  // If libp2p fails (e.g. EADDRINUSE) the HTTP server stays up.
  node = await startP2P(privKey);
  if (!node) return; // main() resolves normally; httpServer keeps the process alive

  relayAddrs = node.getMultiaddrs().map(a => a.toString());
}

main().catch(err => {
  if (serving) { console.error('[Relay] Unhandled error in main():', err); return; }
  // The held port would keep a relay that serves nobody "online" in pm2.
  console.error(`[Relay] FATAL: not started: ${(err as Error)?.message ?? err}`, err);
  process.exit(1);
});
