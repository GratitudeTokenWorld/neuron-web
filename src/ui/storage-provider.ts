/**
 * Storage provider actions: serve, adjust capacity, stop, clear cache.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { $, escHtml, toast } from './dom';
import { addLog } from './log';
import { requirePin } from './pin';
import { appState, node } from './state';
import { refreshStorage } from './storage-tab';

export function wireStorageProvider(): void {
  $('#btnServeStorage')?.addEventListener('click', async () => {
    const pub = $<HTMLSelectElement>('#storageProviderAccount').value;
    const capacityGB = parseFloat($<HTMLInputElement>('#storageCapacityGB').value);

    if (!pub) { toast('Select an account', 'error'); return; }
    if (!capacityGB || capacityGB <= 0) { toast('Enter a valid capacity in GB', 'error'); return; }

    const acc = appState.localAccounts.find(a => a.pub === pub);
    if (!acc) { toast('Account not found', 'error'); return; }
    if (!node.store.isStarted()) { toast('Start the node first', 'error'); return; }

    const result = await node.registerStorage(pub, capacityGB, acc.keys);
    if (result.success) {
      toast(`Registered as storage provider: ${capacityGB} GB`, 'success');
      addLog(`Storage registered: ${capacityGB} GB for ${acc.username}`, 'success');
      refreshStorage();

      // Announce presence after a short delay so the register block has time to
      // propagate to peers before the smoke address is announced.
      const statusEl = document.getElementById('serveStorageStatus');
      const DELAY = 8;
      let remaining = DELAY;
      if (statusEl) statusEl.innerHTML = `<span class="spinner"></span> Announcing presence in ${remaining}s…`;
      const ticker = setInterval(() => {
        remaining--;
        if (remaining > 0) {
          if (statusEl) statusEl.innerHTML = `<span class="spinner"></span> Announcing presence in ${remaining}s…`;
        } else {
          clearInterval(ticker);
          node.storage.broadcastStorageStats(pub, acc.keys).then(() => {
            if (statusEl) statusEl.innerHTML =
              `<span style="color:var(--success)">&#10003; Announced — you are now discoverable to peers.</span>`;
            addLog(`Presence announced for ${acc.username}`, 'success');
            setTimeout(() => { if (statusEl) statusEl.innerHTML = ''; }, 5000);
          }).catch((e: unknown) => {
            if (statusEl) statusEl.innerHTML =
              `<span style="color:var(--warning)">Announcement failed: ${escHtml(String(e))}</span>`;
          });
        }
      }, 1000);
    } else {
      toast(`Error: ${result.error}`, 'error');
    }
  });

  $('#btnAdjustCapacity')?.addEventListener('click', async () => {
    const servingAcc = appState.localAccounts.find(a => node.storage.isServing(a.pub));
    if (!servingAcc) { toast('Not currently serving storage', 'error'); return; }

    const newGB = parseInt($<HTMLInputElement>('#adjustCapacityGB').value, 10);
    if (!newGB || newGB <= 0) { toast('Enter a valid capacity in GB', 'error'); return; }

    const result = await node.registerStorage(servingAcc.pub, newGB, servingAcc.keys);
    if (result.success) { toast(`Capacity updated to ${newGB} GB`, 'success'); refreshStorage(); }
    else { toast(`Error: ${result.error}`, 'error'); }
  });

  $('#btnStopServing')?.addEventListener('click', async () => {
    const servingAcc = appState.localAccounts.find(a => node.storage.isServing(a.pub));
    if (!servingAcc) { toast('Not currently serving storage', 'error'); return; }
    if (!await requirePin(servingAcc)) return;

    const result = await node.deregisterStorage(servingAcc.pub, servingAcc.keys);
    if (result.success) { toast('Deregistered from storage network', 'info'); refreshStorage(); }
    else { toast(`Error: ${result.error}`, 'error'); }
  });



  $('#btnClearCache')?.addEventListener('click', () => {
    $('#clearCacheDialog').classList.add('active');
  });
  $('#btnClearCacheCancel')?.addEventListener('click', () => {
    $('#clearCacheDialog').classList.remove('active');
  });
  $('#btnClearCacheConfirm')?.addEventListener('click', async () => {
    $('#clearCacheDialog').classList.remove('active');
    if (!node.store.isStarted()) { toast('Start the node first', 'error'); return; }
    const btn = $<HTMLButtonElement>('#btnClearCache');
    btn.disabled = true;
    const count = await node.store.clearCached().catch(() => 0);
    btn.disabled = false;
    toast(`Cleared ${count} cached file${count !== 1 ? 's' : ''}`, 'success');
    node.storage.broadcastStorageStatsForLocalProviders().catch(() => {});
    refreshStorage();
  });
}
