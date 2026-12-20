/**
 * App entry. The UI lives in src/ui/ — one module per area, each exporting its
 * functions plus `wire*()` initialisers that register its listeners. Importing a
 * ui module has NO side effects; everything runs from here, in the order the
 * single-script version ran it (listener registration order and the moment
 * startNode() fires are both observable, so keep this sequence when editing).
 * Shared mutable state has one owner: src/ui/state.ts.
 */
// Library modules first, in the order the single-script main.ts imported them,
// so module evaluation order is unchanged by the split. (Its type-only imports —
// core/dag-ledger, engine/core/attestation, core/recovery-challenge (deleted with D14 recovery) — were
// elided by the compiler and are deliberately absent here.)
import './network/node';
import './core/account';
import './core/crypto';
import './core/keepalive';
import './core/reload-monitor';
import './core/dag-block';
import './network/libp2p-network';
import './core/face-verify';
import './core/face-store';
import './network/recovery-share';
import './core/tab-lock';
import './ledger/key-bridge';
import './network/dev-relay-proxy';
import './engine/core/keys';
import './network/account-resolver';
import './ledger/engine-ledger';
import './core/attester-candidates';
import './core/test-face';
import './engine/content/provider-ledger';
import './engine/core/block';
import './engine/core/hash';
import './network/stream-sw';
import './core/pin-crypto';
import { initReloadMonitor } from './core/reload-monitor';
import { acquireTabLock } from './core/tab-lock';
import { initStreamSW } from './network/stream-sw';
import { $, $$ } from './ui/dom';
import { appState, initState, node, savedNetwork } from './ui/state';
import { addLog, installConsoleCapture, wireLogPanel } from './ui/log';
import { loadWallet } from './ui/wallet';
import { refreshTab, setNodeDependentTabs, wireTabs } from './ui/tabs';
import { wireMintNft } from './ui/transfer-view';
import { wireNetworkSwitch } from './ui/network';
import { wireReset } from './ui/reset';
import { startNode, startWatchdog, wireNodeControls } from './ui/node-control';
import { wireAccountCreate, wireCameraModalClose } from './ui/account-create';
import { wireFaceRecovery } from './ui/recovery';
import { wireKeyRecovery } from './ui/key-recovery';
import { wireUpdatePin } from './ui/update-pin';
import { wireUpdateFace } from './ui/update-face';
import { wireTransfer } from './ui/transfer';
import { wireDevices } from './ui/devices';
import { wireExplorer } from './ui/explorer';
import { wireContracts, wireContractTemplates } from './ui/contracts';
import { wireClearLibrary, wireStorageLibrary } from './ui/storage-library';
import { wirePublishForm, wireStoreContent } from './ui/storage-publish';
import { wireStorageProvider } from './ui/storage-provider';
import { wireStreamGlobals } from './ui/streams';
import { wireRetrieve } from './ui/retrieve';

// ──── Single-tab lock ────
if (!acquireTabLock()) {
  document.body.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:center;height:100vh;background:#0a0e17;color:#e2e8f0;font-family:system-ui;text-align:center;padding:24px;">
      <div>
        <div style="font-size:48px;margin-bottom:16px;">&#128683;</div>
        <h2 style="margin-bottom:8px;">NeuronChain is already running in another tab</h2>
        <p style="color:#94a3b8;font-size:14px;">Only one tab per browser profile runs a node, so two tabs cannot race to write the same chains and local storage.<br>Close the other tab first, then refresh this page.</p>
      </div>
    </div>`;
  throw new Error('Tab locked - another NeuronChain tab is active');
}

initReloadMonitor();

// ──── State ────
initState();
// Register Service Worker for seekable video/audio streaming (range-request proxy)
initStreamSW(node.store);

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
wireFaceRecovery();
wireKeyRecovery();
wireUpdatePin();
wireUpdateFace();
wireTransfer();
wireDevices();
wireExplorer();
wireContracts();

wireStorageLibrary();
wirePublishForm();
wireStorageProvider();
wireStoreContent();
wireStreamGlobals();
wireRetrieve();
wireClearLibrary();
wireContractTemplates();

// ──── Boot ────
(async () => {
  await loadWallet();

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
  const disabledTabs = ['account', 'transfer', 'contracts', 'storage'];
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
