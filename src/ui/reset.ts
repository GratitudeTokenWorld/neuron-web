/** Network reset / local wipe. */
import { writeReloadLog } from '../core/reload-monitor';
import { saveContentLibrary } from './content-library';
import { $, toast } from './dom';
import { KNOWN_DEVICES_KEY } from './known-devices';
import { api, wallet } from './state';

/** What only this app's screens keep, beside what the wallet clears; every way to a reset ends in both. */
function wipeScreens(): void {
  saveContentLibrary([]);
  localStorage.removeItem('neuronchain_tab');
  localStorage.removeItem(KNOWN_DEVICES_KEY);
}

/** A reset that arrived from the network. */
export async function wipeLocalDeviceState(): Promise<void> {
  await wallet.wipe();
  wipeScreens();
}

export function wireReset(): void {
  $('#btnResetChain').addEventListener('click', () => {
    if (api.network !== 'testnet') { toast('Reset only on testnet', 'error'); return; }
    $('#resetDialog').classList.add('active');
  });
  $('#btnResetCancel').addEventListener('click', () => $('#resetDialog').classList.remove('active'));
  $('#btnResetConfirm').addEventListener('click', async () => {
    $('#resetDialog').classList.remove('active');
    try {
      const networkWide = await wallet.reset();
      wipeScreens();
      // Say which reset it was: only an operator wipes the shared network; everyone else clears just this device.
      toast(networkWide ? 'Network reset - reloading...' : 'This device cleared (not an operator) - reloading...', 'success');
      writeReloadLog('manual testnet reset button');
      setTimeout(() => location.reload(), 500);
    } catch (e) { toast((e as Error).message, 'error'); }
  });
}
