/**
 * Node events → log lines and refreshes; the background refresh interval.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { formatUNIT } from '../core/dag-block';
import { writeReloadLog } from '../core/reload-monitor';
import { type AnyBlock, blockAccount } from './blocks';
import { refreshContracts } from './contracts';
import { toast, trunc } from './dom';
import { refreshExplorer } from './explorer';
import { addLog } from './log';
import { resolveNamePlain } from './names';
import { refreshNode, refreshRelays } from './node-tab';
import { wipeLocalDeviceState } from './reset';
import { appState, node } from './state';
import { refreshStorage } from './storage-tab';
import { activeTab, refreshTab } from './tabs';
import { refreshTransfer } from './transfer-view';

let nodeEventsWired = false;
let visibilityWired = false;
/**
 * Every UI handler, on every emitter (node, net, storage, ledger): removed one
 * by one on unwire. The net, storage and ledger also carry the node's OWN
 * listeners, so removeAllListeners there would strip the node's internals, and
 * leaving UI handlers behind made every Stop/Start add another copy.
 * Pinned by events.test.ts.
 */
const uiHandlers: Array<{ off: () => void }> = [];
function uiOn(em: { on(e: string, h: (...a: unknown[]) => void): void; off(e: string, h: (...a: unknown[]) => void): void },
  event: string, handler: (...a: unknown[]) => void): void {
  em.on(event, handler);
  uiHandlers.push({ off: () => em.off(event, handler) });
}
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
  uiOn(node, 'block:confirmed', (b: unknown) => {
    const block = b as AnyBlock;
    addLog(`Confirmed: ${String(block.type)} by ${resolveNamePlain(blockAccount(block))}`, 'success');
    debouncedRefreshTab();
    // Storage blocks need an immediate refresh so provider stats stay current even
    // when the confirmed block arrives while the user is on another tab.
    if (String(block.type).startsWith('storage-')) refreshStorage();
  });
  uiOn(node, 'block:conflict', (b: unknown) => {
    const block = b as AnyBlock;
    addLog(`CONFLICT: fork detected for ${String(block.type)} by ${resolveNamePlain(blockAccount(block))} - voting started`, 'warn');
    debouncedRefreshTab();
  });
  uiOn(node, 'block:rejected', (b: unknown) => {
    const block = b as { hash: string; type: string };
    addLog(`Rejected: ${block.type ?? 'block'} ${trunc(block.hash, 12)}`, 'error');
    debouncedRefreshTab();
  });
  uiOn(node, 'storage:settled', (d: unknown) => {
    const { pub, amount, readers } = d as { pub: string; amount: number; readers: number };
    addLog(`Settled: +${formatUNIT(amount)} UNIT for ${resolveNamePlain(pub)}`
      + ` (attested by ${readers} reader${readers === 1 ? '' : 's'})`, 'success');
    refreshStorage();
  });
  uiOn(node, 'storage:cached', (d: unknown) => {
    const { pub, cid } = d as { pub: string; cid: string };
    addLog(`Cached ${trunc(cid, 12)} for ${resolveNamePlain(pub)}`, 'info');
    refreshStorage();
  });
  uiOn(node, 'storage:replaced', (d: unknown) => {
    const { pub, oldCid, newCid } = d as { pub: string; oldCid: string; newCid: string };
    addLog(`Replaced ${trunc(oldCid, 12)} → ${trunc(newCid, 12)} for ${resolveNamePlain(pub)}`, 'info');
    refreshStorage();
  });
  uiOn(node.storage, 'file:index-updated', () => { refreshStorage(); });
  uiOn(node.storage, 'storage:providers-updated', () => { refreshStorage(); });
  // Discovery emits on the NODE, not on StorageManager — listening only on the
  // latter meant the Storage tab never re-rendered when providers were found.
  uiOn(node, 'storage:providers-updated', () => { refreshStorage(); });
  uiOn(node.ledger, 'storage:deregistered', () => { refreshStorage(); });
  uiOn(node, 'peer:connected', () => { refreshNode(); });
  uiOn(node, 'peer:disconnected', () => { refreshNode(); });
  uiOn(node, 'auto:received', (data: unknown) => {
    const d = data as { from: string; amount: number };
    addLog(`Auto-received: +${formatUNIT(d.amount)} UNIT`, 'success');
    refreshTab();
  });
  uiOn(node, 'nft:received', (data: unknown) => {
    const d = data as { from: string; tokenId?: string };
    addLog(`NFT received from ${resolveNamePlain(d.from)}`, 'success');
    refreshTab();
  });
  uiOn(node, 'inbox:signal', (data: unknown) => {
    const sig = data as { sender: string; amount: number };
    // NFT transfers signal the inbox too, and carry no amount — don't claim
    // "incoming 0 UNIT" for them.
    const what = sig.amount > 0 ? `${formatUNIT(sig.amount)} UNIT` : 'transfer';
    addLog(`Inbox: incoming ${what} from ${resolveNamePlain(sig.sender)}`, 'info');
  });
  uiOn(node, 'contract:deployed', (data: unknown) => {
    addLog(`Contract: ${(data as { name: string }).name}`, 'success');
    refreshContracts();
  });
  uiOn(node, 'contract:executed', () => {
    refreshTransfer();
  });
  uiOn(node, 'contract:error', (data: unknown) => {
    addLog(`Contract error: ${(data as { error: string }).error}`, 'error');
  });
  uiOn(node, 'account:synced', () => {
    debouncedRefreshTab();
  });
  uiOn(node, 'resync', (data: unknown) => {
    const d = data as { newAccounts: number; newBlocks: number };
    if (d.newAccounts > 0 || d.newBlocks > 0) {
      addLog(`Resync: +${d.newAccounts} accounts, +${d.newBlocks} blocks`, 'info');
      refreshTab();
    }
  });
  uiOn(node, 'generation:reset', () => {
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
      void node.broadcastLocalState().catch(() => {});
      // A long pause may have let leases lapse; re-read the provider set rather
      // than trusting whatever the throttled timers last saw.
      void node.refreshStorageProviders();
    });
  }

  uiOn(node.net, 'peer:connected', (url: unknown) => {
    addLog(`Relay connected: ${url}`, 'success');
  });
  uiOn(node.net, 'peer:disconnected', (url: unknown) => {
    addLog(`Relay disconnected: ${url}`, 'warn');
  });
  // Here, not in node-control: unwire clears node.net, so a one-time listener
  // there died on the first Stop and the relay table stopped refreshing.
  uiOn(node.net, 'relays:updated', () => { if (document.getElementById('tab-node')?.classList.contains('active')) refreshRelays(); });
}

export function unwireNodeEvents() {
  if (!nodeEventsWired) return;
  nodeEventsWired = false;
  // Only what the UI added: removeAllListeners would also strip listeners the
  // node or any other consumer registered on the same emitters.
  for (const h of uiHandlers.splice(0)) h.off();
}

let refreshInterval: ReturnType<typeof setInterval> | null = null;

export function startRefreshInterval() {
  stopRefreshInterval();
  refreshInterval = setInterval(() => {
    refreshTab();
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
