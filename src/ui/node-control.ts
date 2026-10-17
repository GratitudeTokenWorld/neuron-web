/**
 * Node start/stop, the restart watchdog, and relay announcement.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { AccountWithKeys } from '../core/account';
import { startKeepAlive, stopKeepAlive } from '../core/keepalive';
import { markNodeStopped } from '../core/reload-monitor';
import { TEST_FACE_BUILD, testFaceSeed } from '../core/test-face';
import { MAX_OFFLINE_MS, STORAGE_EPOCH_MS, STORAGE_TICK_MS, storageTiming } from '../engine/content/provider-ledger';
import type { Block as EngineBlock } from '../engine/core/block';
import { loadContentLibrary } from './content-library';
import { $, toast } from './dom';
import { startRefreshInterval, stopRefreshInterval, unwireNodeEvents, wireNodeEvents } from './events';
import { resetExplorerSyncTracking } from './explorer';
import { addLog } from './log';
import { refreshNode, refreshRelays } from './node-tab';
import { sweepShareRedundancy } from './share-redundancy';
import { appState, node } from './state';
import { refreshTab, setNodeDependentTabs } from './tabs';
import { registerLocalKeys } from './wallet';

let nodeStarting = false;

export async function startNode() {
  if (nodeStarting || node.net.running) return;
  nodeStarting = true;
  try {
    // Log the storage clock unconditionally, in-app too (readable on a phone): a
    // compressed profile is a CONSENSUS input and a mismatch is otherwise silent.
    {
      const t = storageTiming();
      const mins = (ms: number) => `${Math.round(ms / 60_000)}min`;
      const detail = `${mins(STORAGE_TICK_MS)} tick / ${mins(STORAGE_EPOCH_MS)} epoch / ${mins(MAX_OFFLINE_MS)} lease`;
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
    await node.start();
    registerLocalKeys();
    // Announce any library entries never announced.
    setTimeout(async () => {
      const fileIndex = node.storage.getFileIndex();
      for (const rec of loadContentLibrary()) {
        if (fileIndex.has(rec.cid)) continue;
        const acc = appState.localAccounts.find(a => a.pub === rec.ownerPub);
        if (!acc) continue;
        await node.storage.announceFile(rec.cid, rec.sizeBytes, rec.mimeType, rec.ownerPub, acc.keys).catch(() => {});
      }
    }, 6_000);
    // Heal share custody once the relay set is actually reachable. Delayed so
    // relay discovery has settled: probing too early would see a thin fleet,
    // and the expand-only rule would (correctly) decline the repair we want.
    setTimeout(() => { void sweepShareRedundancy(); }, 8_000);
    // Report whether our lease lapsed while away. Nothing is deleted for being
    // away: lapsed copies stop COUNTING, not existing (custody.ts → planRejoin).
    await node.storage.reclaimLapsedLeases();
    // Drop foreign file records an older build persisted (the O(N) global index).
    // Here because "ours" is only decidable once keys are registered.
    await node.storage.pruneForeignFileIndex();
    // And drop anything whose owner withdrew it while this device was away —
    // the delete gossip is not replayed, so without this the bytes stay forever.
    void node.sweepWithdrawnContent().catch(() => {});
    for (const acc of appState.localAccounts) {
      if (node.ledger.getAccountHead(acc.pub)) continue;
      const stored = (acc as AccountWithKeys & { openBlock?: EngineBlock }).openBlock;
      try {
        if (stored) {
          // Replay the original signed engine open block verbatim (carries its
          // attestations + accumulator root) — re-creating it would fork the chain.
          await node.submitBlock(stored);
        } else {
          // No stored open block (e.g. legacy/imported): can't re-open without a fresh
          // attestation; the ledger will sync it from the network. Don't abort startup.
          addLog(`Account ${acc.username}: no stored open block; will sync from network`, 'warn');
        }
      } catch (e) {
        addLog(`Account ${acc.username}: open block not replayed (${(e as Error).message}); will sync from network`, 'warn');
      }
    }
    node.publishLocalData();

    $('#btnStopNode').removeAttribute('disabled');
    $('#statusDot').classList.add('active');
    setNodeDependentTabs(true);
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
    if (!node.net.running && !nodeStarting) {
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

    await node.stop();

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
    const acc = appState.localAccounts.find(a => a.pub === pub);
    if (!acc) { toast('Account not found', 'error'); return; }
    if (node.getStats().status === 'stopped') { toast('Start the node first', 'error'); return; }
    const origText = btn.innerHTML;
    btn.innerHTML = '<span class="spinner"></span>';
    btn.setAttribute('disabled', '');
    try {
      await node.announceRelay(addr, acc.keys);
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

  node.net.on('relays:updated', () => { if (document.getElementById('tab-node')?.classList.contains('active')) refreshRelays(); });
}
