/**
 * Network reset / local wipe.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { writeReloadLog } from '../core/reload-monitor';
import { engineKeysFromAppPrivate } from '../ledger/key-bridge';
import { saveContentLibrary } from './content-library';
import { $, toast } from './dom';
import { clearPinCache } from './pin';
import { clearAllAttempts } from './signup-attempt';
import { appState, node } from './state';
import { WALLET_KEY } from './wallet';

/**
 * Everything a network reset destroys on THIS device beyond the IDB stores
 * `Libp2pNetwork.applyReset` handles: cached content (smoke FS + OPFS), the
 * content library, the enrolled face maps. Shared by ALL reset paths (button,
 * gossiped reset, offline catch-up), which used to disagree and leave orphaned
 * bytes no later sweep could find.
 */
export async function wipeLocalDeviceState(): Promise<void> {
  node.ledger.reset();
  node.storage.resetState();
  if (node.store.isStarted()) await node.store.clearAllContent().catch(() => {});
  saveContentLibrary([]);
  appState.localAccounts = [];
  node.localKeys.clear();
  // The derived PIN keys of the accounts just wiped: a deferred reload
  // (mid-recovery) would otherwise keep them usable for up to the cache TTL.
  clearPinCache();
  localStorage.removeItem(WALLET_KEY);
  // A pending sign-up key belongs to the wallet it was about to join.
  clearAllAttempts(['testnet', 'mainnet']);
  localStorage.removeItem('neuronchain_tab');
  localStorage.removeItem('neuronchain_facemaps');
}

export function wireReset(): void {
  $('#btnResetChain').addEventListener('click', () => {
    if (node.ledger.network !== 'testnet') { toast('Reset only on testnet', 'error'); return; }
    $('#resetDialog').classList.add('active');
  });
  $('#btnResetCancel').addEventListener('click', () => $('#resetDialog').classList.remove('active'));
  $('#btnResetConfirm').addEventListener('click', async () => {
    $('#resetDialog').classList.remove('active');
    if (node.ledger.network !== 'testnet') { toast('Reset is available on testnet only', 'error'); return; }
    // Sign the reset with a local account so the relay can authorize a shared wipe.
    // Only honored if this account is one of the relay's operators (first 3 created);
    // otherwise just this device is cleared and the shared relays are untouched.
    const op = appState.localAccounts[0];
    const networkWide = await node.net.clearAll(op ? engineKeysFromAppPrivate(op.keys.priv) : undefined);
    await wipeLocalDeviceState();
    // Reload page to fully clear in-memory state. Say which reset actually happened:
    // only an operator wipes the shared network; everyone else clears just this device.
    toast(networkWide ? 'Network reset - reloading...' : 'This device cleared (not an operator) - reloading...', 'success');
    writeReloadLog('manual testnet reset button');
    setTimeout(() => location.reload(), 500);
  });
}
