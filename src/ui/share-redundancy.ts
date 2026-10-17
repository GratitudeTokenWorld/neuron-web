/**
 * Recovery-share redundancy repair (once per account per session).
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { getCachedRecoveryShare } from '../core/pin-crypto';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { refreshShareRedundancy } from '../network/recovery-share';
import { attesterHttpBases } from './attestation';
import { addLog } from './log';
import { appState, node } from './state';

/** Hex of a recovery share for the device cache — shares are handled as bytes everywhere else. */
export function shareToHex(share: Uint8Array): string {
  return Array.from(share).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Accounts whose share redundancy was already checked this session. */
const shareRefreshChecked = new Set<string>();

/**
 * Repair share redundancy for one account, at most once per session: `n` is
 * fixed at creation, so an account made while a relay was down stays one
 * custodian loss from unrecoverable. Fire-and-forget; never delays a user action.
 */
export function repairShareRedundancy(accountId: string, secret: Uint8Array, enginePriv: string, descriptor?: number[]): void {
  if (shareRefreshChecked.has(accountId)) return;
  shareRefreshChecked.add(accountId);
  void refreshShareRedundancy(attesterHttpBases(), accountId, node.ledger.network, secret, enginePriv, descriptor)
    .then(r => {
      if (r.refreshed) addLog(`Recovery: share redundancy repaired — ${r.reason}`, 'success');
      else if (r.custodians === 0) addLog(`Recovery: share redundancy NOT repaired — ${r.reason}`, 'error');
    })
    .catch(() => { /* best-effort; retried next session */ });
}

/**
 * Session sweep: heal every local account with its secret cached — the only
 * repair for an account that is never recovered (the other hooks fire on events).
 */
export async function sweepShareRedundancy(): Promise<void> {
  for (const acc of appState.localAccounts) {
    try {
      const cached = await getCachedRecoveryShare(acc.pub);
      if (cached) repairShareRedundancy(acc.pub, cached, engineKeysFromAppPrivate(acc.keys.priv).priv);
    } catch { /* skip this account */ }
  }
}
