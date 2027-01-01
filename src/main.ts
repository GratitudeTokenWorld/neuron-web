/**
 * App entry. The UI lives in src/ui/ — one module per area, each exporting its
 * functions plus `wire*()` initialisers that register its listeners. Importing a
 * ui module has NO side effects; everything runs from here, in the order the
 * single-script version ran it (listener registration order and the moment
 * startNode() fires are both observable, so keep this sequence when editing).
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { initReloadMonitor } from './core/reload-monitor';
import { acquireTabLock, tabLockFree } from './core/tab-lock';
import { type Channel, hostSigner, SIGNER_CHANNEL } from './connect/channel';
import { Signer } from './connect/signer';
import { $, $$ } from './ui/dom';
import { appState, initState, isRunning, savedNetwork, wallet } from './ui/state';
import { addLog, installConsoleCapture, wireLogPanel } from './ui/log';
import { refreshTab, setNodeDependentTabs, wireTabs } from './ui/tabs';
import { wireMintNft } from './ui/transfer-view';
import { wireNetworkSwitch } from './ui/network';
import { wireReset } from './ui/reset';
import { startNode, startWatchdog, wireNodeControls } from './ui/node-control';
import { wireAccountCreate } from './ui/account-create';
import { wireCameraModalClose } from './ui/capture';
import { wireRecovery } from './ui/recovery';
import { wireUpdateSecurity } from './ui/update-security';
import { wireTransfer } from './ui/transfer';
import { wireDevices } from './ui/devices';
import { wireDeviceLink } from './ui/device-link';
import { wireExplorer } from './ui/explorer';
import { wireClearLibrary, wireStorageLibrary } from './ui/storage-library';
import { wirePublishForm, wireStoreContent } from './ui/storage-publish';
import { wireStorageProvider } from './ui/storage-provider';
import { wireStreamGlobals } from './ui/streams';
import { wireRetrieve } from './ui/retrieve';
import { wireLabels } from './ui/labels';
import { showVisit } from './ui/visit-bar';
import { wireVotes } from './ui/votes';

// ──── Single-tab lock ────
if (!await acquireTabLock()) {
  document.body.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:center;height:100vh;background:#0a0e17;color:#e2e8f0;font-family:system-ui;text-align:center;padding:24px;">
      <div>
        <div style="font-size:48px;margin-bottom:16px;">&#128683;</div>
        <h2 style="margin-bottom:8px;">NeuronChain is already running in another tab</h2>
        <p style="color:#94a3b8;font-size:14px;">Only one tab per browser profile runs a node, so two tabs cannot race to write the same chains and local storage.<br>Close the other tab, or the window an app opened to ask you something. This page then goes on by itself.</p>
      </div>
    </div>`;
  await tabLockFree();
  location.reload();
  throw new Error('Tab locked - another NeuronChain tab is active');
}

initReloadMonitor();

// ──── State ────
initState(addLog);

// The windows of other people's apps ask this page while it has the node (connect/channel.ts).
const running = async () => { for (const end = Date.now() + 15_000; !isRunning() && Date.now() < end;) await new Promise(ok => setTimeout(ok, 200)); };
const endSigner = hostSigner(new Signer(wallet, localStorage, running), () => wallet.listAccounts().length, new BroadcastChannel(SIGNER_CHANNEL) as unknown as Channel);
window.addEventListener('pagehide', endSigner);

// ──── Wiring, in the original top-level order ────
installConsoleCapture();
wireLogPanel();
wireCameraModalClose();
wireTabs();
wireMintNft();
wireNetworkSwitch();
wireReset();

startNode();
startWatchdog();
wireNodeControls();

wireAccountCreate();
wireRecovery();
wireUpdateSecurity();
wireTransfer();
wireDevices();
wireExplorer();

wireStorageLibrary();
wirePublishForm();
wireStorageProvider();
wireStoreContent();
wireStreamGlobals();
wireRetrieve();
wireClearLibrary();
wireVotes();
wireLabels();
showVisit();
// Brought back by the browser's Back: its lock and its channel are gone.
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });

// ──── Boot ────
(async () => {
  await wallet.load();
  wireDeviceLink();

  if (savedNetwork !== 'testnet') {
    $('#networkBadge').textContent = savedNetwork.toUpperCase();
    $('#networkBadge').className = `network-badge ${savedNetwork}`;
    $('#btnTestnet').className = 'btn btn-outline';
    $('#btnMainnet').className = 'btn btn-primary';
  }

  // Disable node-dependent tabs on load (node is not running yet)
  setNodeDependentTabs(false);

  // Restore saved tab (skip disabled tabs)
  const savedTab = localStorage.getItem('neuronchain_tab');
  const disabledTabs = ['account', 'transfer', 'storage'];
  if (savedTab && !disabledTabs.includes(savedTab)) {
    const tabBtn = document.querySelector(`.tab-btn[data-tab="${savedTab}"]`) as HTMLButtonElement;
    if (tabBtn && !tabBtn.disabled) {
      $$('.tab-btn').forEach((b) => b.classList.remove('active'));
      $$('.tab-panel').forEach((p) => p.classList.remove('active'));
      tabBtn.classList.add('active');
      $(`#tab-${savedTab}`).classList.add('active');
    }
  }

  refreshTab();
  addLog('NeuronChain initialized (Block-Lattice DAG, Face-Locked Keys)', 'info');
  addLog(`Network: ${savedNetwork} | Loaded ${appState.localAccounts.length} account(s)`, 'info');
})();
