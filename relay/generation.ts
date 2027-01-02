/**
 * Operators, the reset epoch ("generation") and the wipe, all of the testnet: no other network is ever reset. Owns
 * `operators` and `currentGeneration`; the wipe reaches into every other store
 * through that store's own clear function.
 */

import { verify as engineVerify } from '../src/engine/core/keys.js';
import { peerRelayHttpBase } from '../src/network/account-resolver.js';
import { GENERATION_FILE, OPERATORS_FILE, OPERATOR_COUNT, PEER_RELAYS } from './config.js';
import { durableSaver, oneAtATime, readStored, readStoredList, writeDurably } from './persist.js';
import { backfill } from './backfill-limiter.js';
import { clearEngineBlocks, saveEngineBlocks } from './engine-blocks.js';
import { clearCosignerLedgers } from './checkpoints.js';
import { clearSendOutcomes, saveSendOutcomes } from './send-outcomes.js';
import { clearSubCuts, saveSubCuts } from './sub-cuts.js';
import { clearUnseen, saveUnseen } from './unseen-locks.js';
import { clearUbiPot, saveUbiPot } from './ubi-pot.js';
import { clearAttendance, saveAttendance } from './attendance.js';
import { clearGives, saveGives } from './gives.js';
import { clearOpenLog, saveOpenLog } from './open-log.js';
import { clearVotes, saveVotes } from './votes.js';
import { clearLabels, saveLabels } from './labels.js';
import { clearPresenceHistory, savePresenceHistory } from './presence-history.js';
import { clearDayChecks, saveDayChecks } from './day-checks.js';
import { clearDayPay } from './day-pay.js';
import { clearOwnChecks, saveOwnChecks } from './own-checks.js';
import { clearKeyBlobs, saveKeyBlobs } from './keyblobs.js';
import { clearRecoveryShares, saveRecoveryShares } from './recovery.js';
import { clearUsernames, saveUsernames } from './usernames.js';
import { clearAccounts, saveAccounts } from './accounts.js';
import { clearFiles, saveFiles } from './files.js';
import { clearHolderLists, saveHolderLists } from './holder-lists.js';
import { clearPresence } from './presence.js';
import { forgetProbeResults } from './calibration.js';
import { eraseFaces, saveFaceDB } from './face.js';
import { pendingFaceUses } from './face-slots.js';
import { clearTickets } from './judge/tickets.js';
import { forgetNetwork } from './network-keys.js';

// ── Operators: first OPERATOR_COUNT accounts attested ─────────────────────────
let operators: string[] = []; // ordered accountIds; only these can wipe the relay
const operatorSaver = durableSaver(OPERATORS_FILE, () => JSON.stringify(operators));
export const saveOperators = (): Promise<void> => operatorSaver.save();
// Current reset epoch — bumped only by an operator-signed reset; served in
// /relay-info so clients (incl. late/offline ones) converge + wipe when behind.
let currentGeneration = 0;

export function getOperators() { return operators; }
export function getGeneration() { return currentGeneration; }

/** A bare number, or, while a wipe is under way, `{ generation, wipingTo }`. */
export async function loadGeneration() {
  const g = await readStored(GENERATION_FILE) ?? 0, begun = (typeof g === 'object' ? g : { generation: g }) as { generation?: unknown; wipingTo?: unknown };
  // Guessing 0 would make this relay "catch up" with its peers by wiping itself.
  if (!Number.isSafeInteger(begun.generation) || (typeof g === 'object' && !Number.isSafeInteger(begun.wipingTo))) throw new Error(`${GENERATION_FILE} is not a generation`);
  currentGeneration = begun.generation as number;
  wipe = typeof g === 'object' ? { to: begun.wipingTo as number, source: 'a wipe that was cut off', begun: true, left: new Set(STORES) } : undefined;
}
export async function loadOperators() {
  operators = await readStoredList<string>(OPERATORS_FILE);
  if (operators.length) console.log(`[Attester] Loaded ${operators.length} operator(s)`);
}
export function recordOperator(network: string, accountId: string) {
  if (network !== 'testnet' || operators.length >= OPERATOR_COUNT || operators.includes(accountId)) return;
  operators.push(accountId);
  operatorSaver.mark();
  saveOperators().catch((e) => console.error('[Attester] operators not persisted, tried again:', e));
  console.log(`[Attester] operator #${operators.length}: ${accountId.slice(0, 12)}…`);
}

/** What holds records of accounts, each emptied of one network's (S62). A new store joins this list. */
const STORES: ReadonlyArray<(network: string) => void> = [
  clearEngineBlocks, clearCosignerLedgers, clearSendOutcomes, clearSubCuts, clearUnseen, clearUbiPot, clearAttendance, clearPresenceHistory, clearGives, clearOpenLog, clearVotes, clearLabels,
  clearDayChecks, clearDayPay, clearOwnChecks, clearKeyBlobs, clearRecoveryShares, clearUsernames, clearAccounts,
  clearFiles, clearHolderLists, clearPresence, forgetProbeResults, clearTickets,
  n => forgetNetwork(n, pendingFaceUses),
];

/** What keeps a file, each written if it changed; the day's pay writes as it goes. A new store joins this list. */
const SAVES: ReadonlyArray<() => Promise<void>> = [
  saveEngineBlocks, saveSendOutcomes, saveSubCuts, saveUnseen, saveUbiPot, saveAttendance, savePresenceHistory, saveGives, saveOpenLog, saveVotes, saveLabels,
  saveDayChecks, saveOwnChecks, saveKeyBlobs, saveRecoveryShares, saveUsernames, saveAccounts, saveFiles, saveHolderLists, saveFaceDB, saveOperators,
];

/** Every store on disk when it resolves. One that fails is logged and keeps none of the others from being written; then it rejects. */
export async function saveStores(): Promise<void> {
  const failed = (await Promise.allSettled(SAVES.map(save => save()))).flatMap(r => (r.status === 'rejected' ? [r.reason as unknown] : []));
  for (const why of failed) console.error('[Relay] a store is not persisted:', why);
  if (failed.length > 0) throw new Error(`${failed.length} store(s) not persisted`);
}

/** The testnet wipe under way: the generation it ends at, whether the disk says it has begun, and what memory still holds. */
let wipe: { to: number; source: string; begun: boolean; left: Set<(network: string) => void> } | undefined;

/**
 * Until the last step is on disk a restart wipes the testnet again. So nothing may be taken or signed for it meanwhile: a person
 * who signed up in between would lose the account here, and a referee forget what it signed.
 */
export const wipeUnfinished = (): boolean => wipe !== undefined;

/**
 * The wipe under way, from where it stopped: it is written down that it has begun, memory and faces go, every store is written, and
 * last the new generation alone. Rejects where the disk does; then it is called again, by the timer or, after a crash, by the next start.
 */
export const continueWipe = oneAtATime(async () => {
  const w = wipe;
  if (!w) return;
  if (!w.begun) {
    await writeDurably(GENERATION_FILE, JSON.stringify({ generation: currentGeneration, wipingTo: w.to }));
    w.begun = true;
  }
  for (const clear of w.left) try { clear('testnet'); w.left.delete(clear); } catch (e) { console.error('[Archive] a store could not be emptied, tried again:', e); }
  backfill.clear();   // what we could not find no longer means anything; at worst the other network asks once more
  const faces = eraseFaces('testnet');
  operators = []; operatorSaver.mark();
  currentGeneration = w.to;
  await faces;
  await saveStores();
  if (w.left.size > 0) throw new Error(`${w.left.size} store(s) not emptied`);
  if (wipe !== w) return;   // another reset came meanwhile: its own turn follows
  await writeDurably(GENERATION_FILE, JSON.stringify(w.to));
  if (wipe === w) wipe = undefined;
  console.log(`[Archive] testnet WIPED by ${w.source} → generation ${w.to}`);
});

/**
 * The full testnet wipe (operator-signed reset, or a peer relay at a higher
 * generation). Clears every account-derived testnet store, its faces included:
 * no biometrics of people without an account (S59). Never run by a software
 * update, and never touches another network. Re-elects operators, whose old
 * accounts the wipe made unrecoverable. Resolves when it is done or must be tried again ({@link continueWipe}).
 */
export async function performTestnetWipe(newGeneration: number, source: string): Promise<void> {
  if (!Number.isSafeInteger(newGeneration)) { console.error(`[Archive] not wiped: ${newGeneration} is no generation`); return; }
  if (!wipe || newGeneration > wipe.to) wipe = { to: newGeneration, source, begun: false, left: new Set(STORES) };
  await continueWipe().catch((e) => console.error('[Archive] ⚠ the testnet wipe is NOT finished, tried again:', e));
}

/**
 * A `/generation` gossip message, decoded. Wipe ONLY on an operator-signed
 * reset; anyone else's is ignored. Reset is testnet-only.
 */
export async function handleResetMessage(network: string, m: Record<string, unknown>): Promise<void> {
  if (network !== 'testnet') return;
  if (typeof m.resetAt !== 'number') return;
  const ok = m.operatorPub && operators.includes(m.operatorPub as string) &&
    engineVerify(String(m.signature || ''), `reset:${m.generation}:${m.resetAt}`, m.operatorPub as string);
  if (!ok) { console.log('[Archive] Ignored reset — not an authorized operator'); return; }
  await performTestnetWipe(Number(m.generation) || currentGeneration + 1,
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
      if (typeof info.generation === 'number' && info.generation > (wipe?.to ?? currentGeneration)) {
        await performTestnetWipe(info.generation, `peer relay ${base} (generation follower)`);
        break; // one wipe is enough — the rest agree or will follow
      }
    } catch { /* peer unreachable — try again next tick */ }
  }
}
