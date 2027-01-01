/**
 * Node events → log lines and refreshes; the background refresh interval.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { type ApiEvents, formatUNIT } from '../api/neuronchain-api';
import { writeReloadLog } from '../core/reload-monitor';
import { noticeDevices } from './devices';
import { toast, trunc } from './dom';
import { refreshExplorer } from './explorer';
import { addLog } from './log';
import { resolveNamePlain } from './names';
import { refreshNode, refreshRelays } from './node-tab';
import { wipeLocalDeviceState } from './reset';
import { api, appState } from './state';
import { refreshStorage } from './storage-tab';
import { activeTab, refreshTab } from './tabs';
import { refreshTransfer } from './transfer-view';

let nodeEventsWired = false;
let visibilityWired = false;
/** What takes each UI handler off again: leaving them behind made every Stop/Start add another copy. Pinned by events.test.ts. */
const uiHandlers: Array<() => void> = [];
function uiOn<E extends keyof ApiEvents>(event: E, handler: (data: ApiEvents[E]) => void): void { uiHandlers.push(api.on(event, handler)); }
// Debounce for high-frequency events (block:received, account:synced) so they
// don't cause continuous DOM mutations that interfere with native select pickers on mobile.
let _refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;
function debouncedRefreshTab() {
  if (_refreshDebounceTimer) return; // already queued
  _refreshDebounceTimer = setTimeout(() => {
    _refreshDebounceTimer = null;
    refreshTab();
  }, 800);
}

export function wireNodeEvents() {
  if (nodeEventsWired) return;
  nodeEventsWired = true;
  uiOn('block:confirmed', block => {
    addLog(`Confirmed: ${block.type} by ${resolveNamePlain(block.accountId)}`, 'success');
    debouncedRefreshTab();
    // Storage blocks need an immediate refresh so provider stats stay current even
    // when the confirmed block arrives while the user is on another tab.
    if (block.type.startsWith('storage-')) refreshStorage();
  });
  uiOn('block:added', block => { if (block.type === 'sub-open') noticeDevices(); });
  uiOn('block:rejected', ({ hash }) => {
    addLog(`Rejected: ${api.getBlock(hash)?.type ?? 'block'} ${trunc(hash, 12)}`, 'error');
    debouncedRefreshTab();
  });
  uiOn('storage:cached', ({ pub, cid }) => {
    addLog(`Cached ${trunc(cid, 12)} for ${resolveNamePlain(pub)}`, 'info');
    refreshStorage();
  });
  uiOn('storage:replaced', ({ pub, oldCid, newCid }) => {
    addLog(`Replaced ${trunc(oldCid, 12)} → ${trunc(newCid, 12)} for ${resolveNamePlain(pub)}`, 'info');
    refreshStorage();
  });
  for (const e of ['file:index-updated', 'storage:providers-updated', 'storage:deregistered'] as const) uiOn(e, () => { refreshStorage(); });
  uiOn('peer:connected', ({ peerId }) => { addLog(`Relay connected: ${peerId}`, 'success'); refreshNode(); });
  uiOn('peer:disconnected', ({ peerId }) => { addLog(`Relay disconnected: ${peerId}`, 'warn'); refreshNode(); });
  uiOn('auto:received', ({ amount }) => {
    addLog(`Auto-received: +${formatUNIT(amount)} UNIT`, 'success');
    refreshTab();
  });
  uiOn('nft:received', ({ from }) => {
    addLog(`NFT received from ${resolveNamePlain(from)}`, 'success');
    refreshTab();
  });
  uiOn('inbox:signal', ({ from, amount }) => {
    // NFT transfers signal the inbox too, and carry no amount — don't claim
    // "incoming 0 UNIT" for them.
    const what = amount > 0 ? `${formatUNIT(amount)} UNIT` : 'transfer';
    addLog(`Inbox: incoming ${what} from ${resolveNamePlain(from)}`, 'info');
  });
  uiOn('account:synced', () => {
    debouncedRefreshTab();
  });
  uiOn('resync', d => {
    if (d.newAccounts > 0 || d.newBlocks > 0) {
      addLog(`Resync: +${d.newAccounts} accounts, +${d.newBlocks} blocks`, 'info');
      refreshTab();
    }
  });
  uiOn('generation:reset', () => {
    // A network reset (gossip, the 2-min poll, or offline catch-up): clear exactly
    // what the button clears. Mid-recovery, defer only the reload so the face
    // scan is not lost; the wipe still runs.
    void wipeLocalDeviceState().catch(() => {}).finally(() => {
      if (appState.isRecovering) {
        appState.pendingGenerationReset = true;
        toast('Network generation updated - will reload after recovery', 'info');
        return;
      }
      toast('Network reset received - reloading...', 'info');
      writeReloadLog('generation:reset from network peer');
      setTimeout(() => location.reload(), 800);
    });
  });
  // ── Catch up after the tab was backgrounded ────────────────────────────────
  // A hidden mobile tab's timers stall the 20 s re-publish — the only backstop
  // for a gossip message that raced the mesh (a phone's register block never
  // reached any archive). On return, re-assert everything; bounded by own blocks.
  let hiddenSince = 0;
  if (!visibilityWired) {
    visibilityWired = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') { hiddenSince = Date.now(); return; }
      // Ignore a flick to another tab and back; only a real pause can have
      // stalled a 20 s timer.
      if (hiddenSince === 0 || Date.now() - hiddenSince < 10_000) { hiddenSince = 0; return; }
      const awayMs = Date.now() - hiddenSince;
      hiddenSince = 0;
      addLog(`Foreground after ${Math.round(awayMs / 1000)}s — re-publishing local state`, 'info');
      void api.republish().catch(() => {});
      // A long pause may have let leases lapse; re-read the provider set rather
      // than trusting whatever the throttled timers last saw.
      void api.lookupStorageProviders();
    });
  }

  uiOn('relays:updated', () => { if (document.getElementById('tab-node')?.classList.contains('active')) refreshRelays(); });
}

export function unwireNodeEvents() {
  if (!nodeEventsWired) return;
  nodeEventsWired = false;
  for (const off of uiHandlers.splice(0)) off();
}

let refreshInterval: ReturnType<typeof setInterval> | null = null;

export function startRefreshInterval() {
  stopRefreshInterval();
  refreshInterval = setInterval(() => {
    refreshTab();
    noticeDevices();
    // Always keep explorer current in the background so it's ready when switched to
    if (activeTab() !== 'explorer') refreshExplorer();
  }, 60000);
}

export function stopRefreshInterval() {
  if (refreshInterval) {
    clearInterval(refreshInterval);
    refreshInterval = null;
  }
}
