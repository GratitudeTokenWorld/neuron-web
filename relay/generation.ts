/**
 * Operators, the reset epoch ("generation") and the network wipe. Owns
 * `operators` and `currentGeneration`; the wipe reaches into every other store
 * through that store's own clear function.
 */

import { verify as engineVerify } from '../src/engine/core/keys.js';
import { peerRelayHttpBase } from '../src/network/account-resolver.js';
import { GENERATION_FILE, OPERATORS_FILE, OPERATOR_COUNT, PEER_RELAYS } from './config.js';
import { atomicWrite, readStored, readStoredList } from './persist.js';
import { backfill } from './backfill-limiter.js';
import { clearEngineBlocks } from './engine-blocks.js';
import { clearCosignerLedgers } from './checkpoints.js';
import { clearSendOutcomes } from './send-outcomes.js';
import { clearSubCuts } from './sub-cuts.js';
import { clearUnseen } from './unseen-locks.js';
import { clearUbiPot } from './ubi-pot.js';
import { clearAttendance } from './attendance.js';
import { clearDayChecks } from './day-checks.js';
import { clearDayPay } from './day-pay.js';
import { clearOwnChecks } from './own-checks.js';
import { clearKeyBlobs } from './keyblobs.js';
import { clearRecoveryShares } from './recovery.js';
import { clearUsernames } from './usernames.js';
import { clearAccounts } from './accounts.js';
import { clearFiles } from './files.js';
import { clearHolderLists } from './holder-lists.js';
import { clearPresence } from './presence.js';
import { clearProbeResults } from './calibration.js';
import { eraseTestnetFaces, faceDB } from './face.js';
import { pendingFaceUses } from './face-slots.js';
import { clearTickets } from './judge/tickets.js';

// ── Operators: first OPERATOR_COUNT accounts attested ─────────────────────────
let operators: string[] = []; // ordered accountIds; only these can wipe the relay
// Current reset epoch — bumped only by an operator-signed reset; served in
// /relay-info so clients (incl. late/offline ones) converge + wipe when behind.
let currentGeneration = 0;

export function getOperators() { return operators; }
export function getGeneration() { return currentGeneration; }

export async function loadGeneration() {
  const g = await readStored(GENERATION_FILE) ?? 0;
  // Guessing 0 would make this relay "catch up" with its peers by wiping itself.
  if (!Number.isSafeInteger(g)) throw new Error(`${GENERATION_FILE} is not a generation`);
  currentGeneration = g as number;
}
export async function loadOperators() {
  operators = await readStoredList<string>(OPERATORS_FILE);
  if (operators.length) console.log(`[Attester] Loaded ${operators.length} operator(s)`);
}
export function recordOperator(accountId: string) {
  if (operators.length >= OPERATOR_COUNT || operators.includes(accountId)) return;
  operators.push(accountId);
  atomicWrite(OPERATORS_FILE, JSON.stringify(operators));
  console.log(`[Attester] operator #${operators.length}: ${accountId.slice(0, 12)}…`);
}

/**
 * The full network wipe (operator-signed reset, or a peer relay at a higher
 * generation). Clears every account-derived store, testnet faces included: no
 * biometrics of people without an account (S59). Never run by a software update.
 * Re-elects operators, whose old accounts the wipe made unrecoverable.
 */
export function performNetworkWipe(newGeneration: number, source: string) {
  clearEngineBlocks();
  clearCosignerLedgers();
  clearSendOutcomes();
  clearSubCuts();
  clearUnseen();
  clearUbiPot();
  clearAttendance();
  clearDayChecks();
  clearDayPay();
  clearOwnChecks();
  backfill.clear();   // the generation changed; what we could not find no longer means anything
  clearKeyBlobs();
  clearRecoveryShares();
  clearUsernames();                                     // free the names
  clearAccounts();                                      // wipe the directory too
  clearFiles();                                         // and the file index
  clearHolderLists();
  clearPresence();                                      // beacons name accounts that no longer exist
  clearProbeResults();                                  // so do calibration results and their opens
  for (const e of faceDB()) { e.count = 0; e.bound = {}; delete e.meta; delete e.released; delete e.releasedAt; }
  pendingFaceUses.clear();                              // provisional holds are moot now
  clearTickets();                                       // D14 picks name destroyed accounts
  eraseTestnetFaces().catch((e) => console.error('[FaceVerify] ⚠ faces NOT erased from disk:', e));   // reindexes
  operators = []; atomicWrite(OPERATORS_FILE, JSON.stringify(operators));
  currentGeneration = newGeneration;
  atomicWrite(GENERATION_FILE, JSON.stringify(currentGeneration));
  console.log(`[Archive] WIPED by ${source} → generation ${currentGeneration}`);
}

/**
 * A `/generation` gossip message, decoded. Wipe ONLY on an operator-signed
 * reset; anyone else's is ignored. Reset is testnet-only.
 */
export function handleResetMessage(network: string, m: Record<string, unknown>) {
  if (network !== 'testnet') return;
  if (typeof m.resetAt !== 'number') return;
  const ok = m.operatorPub && operators.includes(m.operatorPub as string) &&
    engineVerify(String(m.signature || ''), `reset:${m.generation}:${m.resetAt}`, m.operatorPub as string);
  if (!ok) { console.log('[Archive] Ignored reset — not an authorized operator'); return; }
  performNetworkWipe(Number(m.generation) || currentGeneration + 1,
    `operator ${String(m.operatorPub).slice(0, 12)}…`);
}

/**
 * Generation follower, one tick: converge on peer relays' reset epoch. A relay
 * that missed the signed reset would serve pre-reset records that misroute
 * payments. A PEER_RELAYS peer at a higher generation proves a reset we missed:
 * adopt it with the full wipe (trusting it with cache lifetime, never content).
 * SUPERNODE.md → Resets. Uses the shared peerRelayHttpBase: a local copy here
 * hard-coded :9092 and drifted from it.
 */
export async function followPeerGenerations() {
  for (const addr of PEER_RELAYS) {
    const base = peerRelayHttpBase(addr);
    if (!base) continue;
    try {
      const res = await fetch(`${base}/relay-info`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      const info = await res.json() as { generation?: unknown };
      if (typeof info.generation === 'number' && info.generation > currentGeneration) {
        performNetworkWipe(info.generation, `peer relay ${base} (generation follower)`);
        break; // one wipe is enough — the rest agree or will follow
      }
    } catch { /* peer unreachable — try again next tick */ }
  }
}
