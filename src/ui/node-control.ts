/**
 * Node start/stop, the restart watchdog, and relay announcement.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { startKeepAlive, stopKeepAlive } from '../core/keepalive';
import { markNodeStopped } from '../core/reload-monitor';
import { TEST_FACE_BUILD, testFaceSeed } from '../core/test-face';
import { $, toast } from './dom';
import { startRefreshInterval, stopRefreshInterval, unwireNodeEvents, wireNodeEvents } from './events';
import { resetExplorerSyncTracking } from './explorer';
import { addLog } from './log';
import { refreshNode, refreshRelays } from './node-tab';
import { api, appState, isRunning, wallet } from './state';
import { refreshTab, setNodeDependentTabs } from './tabs';
import { openForVisit } from './visit-bar';

let nodeStarting = false;

export async function startNode() {
  if (nodeStarting || isRunning()) return;
  nodeStarting = true;
  try {
    // Log the storage clock unconditionally, in-app too (readable on a phone): a
    // compressed profile is a CONSENSUS input and a mismatch is otherwise silent.
    {
      const t = api.storageClock;
      const mins = (ms: number) => `${Math.round(ms / 60_000)}min`;
      const detail = `${mins(t.tickMs)} tick / ${mins(t.epochMs)} epoch / ${mins(t.leaseMs)} lease`;
      // BOTH profiles: a marker only in the abnormal case cannot be told from no
      // logging at all (the E2E smoke spec reads this line).
      console.log(`[Storage] timing profile = ${t.name} — ${detail}`);
      if (t.name === 'normal') {
        addLog(`Storage timing: production (${detail})`, 'info');
      } else {
        addLog(`⚠ Storage timing: ${t.name.toUpperCase()} (${detail}) — dev only, must match on every device`, 'warn');
        console.warn(`[Storage] timing profile = ${t.name} — DEV ONLY, must match on every device`);
      }
    }
    // ⚠ DEV ONLY — a synthetic face bypasses the liveness gate. Announced on every
    // start and pinned as a banner: afterwards such an account is
    // indistinguishable from a real one.
    if (TEST_FACE_BUILD) {
      const seed = testFaceSeed();
      if (seed) {
        console.warn(`[face] ⚠ SYNTHETIC FACE MODE — seed "${seed}". No liveness check. Dev builds only.`);
        addLog(`⚠ Synthetic face mode (seed "${seed}") — liveness is NOT checked`, 'warn');
        const banner = document.createElement('div');
        banner.id = 'testFaceBanner';
        banner.textContent = `⚠ SYNTHETIC FACE MODE — seed "${seed}" — accounts created here are NOT liveness-checked`;
        // `pointer-events:none` and bottom-anchored are load-bearing: a bar over
        // the tab strip swallowed the clicks the E2E automation needs.
        banner.style.cssText = 'position:fixed;bottom:0;left:0;right:0;z-index:99999;pointer-events:none;'
          + 'background:var(--danger,#c0392b);color:#fff;font-size:12px;font-weight:600;text-align:center;'
          + 'padding:4px 8px;letter-spacing:0.3px;';
        document.body.appendChild(banner);
      }
    }
    await wallet.start();

    $('#btnStopNode').removeAttribute('disabled');
    $('#statusDot').classList.add('active');
    setNodeDependentTabs(true);
    openForVisit();
    startKeepAlive(() => refreshTab());
    wireNodeEvents();
    startRefreshInterval();
    resetExplorerSyncTracking();
    addLog('Node started', 'success');
    toast('Node started', 'success');
    refreshTab();
  } finally {
    nodeStarting = false;
  }
}

export function startWatchdog(): void {
  // Watchdog: restart every minute if the node is not running
  setInterval(() => {
    if (!isRunning() && !nodeStarting) {
      addLog('Node not running — restarting...', 'warn');
      startNode();
    }
  }, 60_000);
}

export function wireNodeControls(): void {
  $('#btnStopNode').addEventListener('click', async () => {
    const btn = $('#btnStopNode');
    const origText = btn.innerHTML;
    btn.innerHTML = '<span class="spinner"></span> Stopping...';
    btn.setAttribute('disabled', '');

    await wallet.stop();

    btn.innerHTML = origText;
    $('#statusDot').classList.remove('active');
    setNodeDependentTabs(false);
    stopKeepAlive();
    stopRefreshInterval();
    unwireNodeEvents();
    markNodeStopped();
    addLog('Node stopped', 'warn');
    refreshNode();
  });

  $('#btnAnnounceRelay').addEventListener('click', async () => {
    const btn = $('#btnAnnounceRelay') as HTMLButtonElement;
    const addrInput = $('#relayAddrInput') as HTMLInputElement;
    const sel = $('#relayAccountSelect') as HTMLSelectElement;
    const addr = addrInput.value.trim();
    const pub = sel.value;
    if (!addr) { toast('Enter a relay multiaddr', 'error'); return; }
    if (!addr.includes('/p2p/')) { toast('Address must include /p2p/<peerId> suffix', 'error'); return; }
    if (!pub) { toast('Select an account to sign with', 'error'); return; }
    if (!isRunning()) { toast('Start the node first', 'error'); return; }
    const origText = btn.innerHTML;
    btn.innerHTML = '<span class="spinner"></span>';
    btn.setAttribute('disabled', '');
    try {
      await api.announceRelay({ address: addr, by: pub });
      addrInput.value = '';
      toast('Relay announced to the network', 'success');
      refreshRelays();
    } catch (e: unknown) {
      toast((e as Error).message || 'Failed to announce relay', 'error');
    } finally {
      btn.innerHTML = origText;
      btn.removeAttribute('disabled');
    }
  });

}
