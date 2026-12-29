/**
 * Tab switching and the per-tab refresh dispatcher.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { refreshAccount } from './account-tab';
import { refreshDevices } from './devices';
import { refreshChain } from './chain-tab';
import { refreshContracts } from './contracts';
import { $, $$ } from './dom';
import { refreshExplorer } from './explorer';
import { refreshNode } from './node-tab';
import { node } from './state';
import { refreshArchiveFileCount, refreshStorage, refreshStoragePay } from './storage-tab';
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
      if (['explorer', 'account', 'transfer', 'contracts'].includes(tabId)) {
        node.requestResync();
      }
      refreshTab();
    });
  });
}

export function setNodeDependentTabs(enabled: boolean) {
  // Contracts stay deferred (no VM by design). Storage needs a running node:
  // registering checks the store is started and the block must reach peers.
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

export function refreshTab() {
  switch (activeTab()) {
    case 'chain': refreshChain(); break;
    case 'node': refreshNode(); break;
    case 'account': refreshAccount(); refreshDevices(); break;
    case 'transfer': refreshTransfer(); break;
    case 'explorer': refreshExplorer(); break;
    case 'contracts': refreshContracts(); break;
    // Re-ask the archives when the tab is opened, so looking at the list is
    // itself a refresh rather than a view of whenever the last poll happened.
    case 'storage':
      refreshStorage();
      void node.refreshStorageProviders();
      void refreshArchiveFileCount();
      void refreshStoragePay();
      break;
  }
}
