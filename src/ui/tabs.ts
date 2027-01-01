/**
 * Tab switching and the per-tab refresh dispatcher.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { refreshAccount } from './account-tab';
import { refreshDevices } from './devices';
import { refreshChain } from './chain-tab';
import { $, $$ } from './dom';
import { refreshExplorer } from './explorer';
import { refreshNode } from './node-tab';
import { api } from './state';
import { refreshArchiveFileCount, refreshDeviceSpace, refreshLeaving, refreshStorage, refreshStoragePay } from './storage-tab';
import { refreshTransfer } from './transfer-view';

export function wireTabs(): void {
  $$('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if ((btn as HTMLButtonElement).disabled) return;
      $$('.tab-btn').forEach((b) => b.classList.remove('active'));
      $$('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      const tabId = btn.getAttribute('data-tab')!;
      $(`#tab-${tabId}`).classList.add('active');
      localStorage.setItem('neuronchain_tab', tabId);
      if (['explorer', 'account', 'transfer'].includes(tabId)) {
        api.resync();
      }
      if (tabId === 'storage') storageAskedAt = -Infinity;
      refreshTab();
    });
  });
}

export function setNodeDependentTabs(enabled: boolean) {
  // Storage needs a running node: registering checks the store is started and the block must reach peers.
  const tabs = ['account', 'transfer', 'storage'];
  tabs.forEach((t) => {
    const btn = document.querySelector(`.tab-btn[data-tab="${t}"]`) as HTMLButtonElement;
    if (btn) btn.disabled = !enabled;
  });
  // If the active tab just got disabled, fall back to the node tab.
  if (!enabled && tabs.includes(activeTab())) {
    $$('.tab-btn').forEach((b) => b.classList.remove('active'));
    $$('.tab-panel').forEach((p) => p.classList.remove('active'));
    document.querySelector('.tab-btn[data-tab="node"]')?.classList.add('active');
    $('#tab-node').classList.add('active');
  }
}

export function activeTab(): string {
  return document.querySelector('.tab-btn.active')?.getAttribute('data-tab') || 'node';
}

/**
 * What the Storage tab asks the relays: when it is opened, and every few minutes while it stays open. `refreshTab` also runs on every
 * event, several a second in a busy network, and each answer brings more: asked there, one open tab sent 130 questions a minute (S89).
 */
export const STORAGE_ASK_MS = 5 * 60_000;
let storageAskedAt = -Infinity;
function askForStorage(): void {
  const now = performance.now();
  if (now - storageAskedAt < STORAGE_ASK_MS) return;
  storageAskedAt = now;
  void api.lookupStorageProviders();
  void refreshArchiveFileCount();
  void refreshStoragePay();
  void refreshLeaving();
  void refreshDeviceSpace();
}

export function refreshTab() {
  switch (activeTab()) {
    case 'chain': refreshChain(); break;
    case 'node': refreshNode(); break;
    case 'account': refreshAccount(); refreshDevices(); break;
    case 'transfer': refreshTransfer(); break;
    case 'explorer': refreshExplorer(); break;
    case 'storage':
      refreshStorage();
      askForStorage();
      break;
  }
}
