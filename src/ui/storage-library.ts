/**
 * Content library actions: remove, distribute, replace, clear (inline onclick globals).
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { addToContentLibrary, loadContentLibrary, removeFromContentLibrary, saveContentLibrary } from './content-library';
import { $, toast } from './dom';
import { addLog } from './log';
import { requirePin } from './pin';
import { api, appState, node } from './state';
import { refreshStorage } from './storage-tab';

async function doRemoveFromLibrary(cid: string): Promise<void> {
  const record = loadContentLibrary().find(r => r.cid === cid);
  const owner = appState.localAccounts.find(a => a.pub === record?.ownerPub);
  if (owner && !await requirePin(owner)) return;
  removeFromContentLibrary(cid);
  refreshStorage();

  if (!node.store.isStarted() || !record) return;
  if (node.localKeys.has(record.ownerPub)) {
    await api.removeFile(cid, record.ownerPub).catch((e: Error) => addLog(`Remove: ${e.message}`, 'warn'));
  } else {
    // Its owner's key is gone from this device: only the bytes here.
    for (const c of [cid, ...node.storage.partsOf(cid) ?? []]) await node.store.deleteBlock(c).catch(() => {});
  }
}

let _pendingRemoveCid: string | null = null;

export function wireStorageLibrary(): void {
  (window as unknown as Record<string, unknown>)['removeFromLibraryAndRefresh'] = (cid: string) => {
    _pendingRemoveCid = cid;
    $('#removeFileDialog').classList.add('active');
  };
  $('#btnRemoveFileCancel')?.addEventListener('click', () => {
    _pendingRemoveCid = null;
    $('#removeFileDialog').classList.remove('active');
  });
  $('#btnRemoveFileConfirm')?.addEventListener('click', async () => {
    $('#removeFileDialog').classList.remove('active');
    if (_pendingRemoveCid) { await doRemoveFromLibrary(_pendingRemoveCid); _pendingRemoveCid = null; }
  });

  (window as unknown as Record<string, unknown>)['fillRetrieveCid'] = (cid: string) => {
    const el = $<HTMLInputElement>('#retrieveCid');
    el.value = cid;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  (window as unknown as Record<string, unknown>)['distributeFromLibrary'] = async (cid: string) => {
    const record = loadContentLibrary().find(r => r.cid === cid);
    if (!record) { toast('Record not found in library', 'error'); return; }
    if (!node.store.isStarted()) { toast('Node not started', 'error'); return; }
    const acc = appState.localAccounts.find(a => a.pub === record.ownerPub);
    if (!acc) { toast('Owner account not loaded in wallet', 'error'); return; }
    toast('Distributing…', 'info');
    try {
      const { sentTo, warning } = await api.redistributeFile(cid, record.ownerPub);
      if (warning) toast(`Distribution: ${warning}`, 'error');
      else toast(`Distributed to ${sentTo} provider(s)`, 'success');
    } catch (e) { toast(`Distribution: ${(e as Error).message}`, 'error'); }
    refreshStorage();
  };

  (window as unknown as Record<string, unknown>)['openReplaceModal'] = (cid: string) => {
    const record = loadContentLibrary().find(r => r.cid === cid);
    if (!record) { toast('Record not found in library', 'error'); return; }
    const modal = $('#replaceContentModal');
    ($('#replaceContentName') as HTMLElement).textContent = record.name || cid.slice(0, 16) + '…';
    ($('#replaceVisibilityLabel') as HTMLElement).textContent = record.encrypted ? 'Private' : 'Public';
    ($('#replaceContentFile') as HTMLInputElement).value = '';
    const status = $('#replaceContentStatus') as HTMLElement;
    status.style.display = 'none';
    status.textContent = '';
    modal.dataset.cid = cid;
    modal.classList.add('active');
  };

  $('#btnReplaceCancel')?.addEventListener('click', () => {
    $('#replaceContentModal').classList.remove('active');
  });

  $('#btnReplaceConfirm')?.addEventListener('click', async () => {
    const modal = $('#replaceContentModal');
    const cid = modal.dataset.cid ?? '';
    const record = loadContentLibrary().find(r => r.cid === cid);
    if (!record) { toast('Record not found', 'error'); return; }

    const file = $<HTMLInputElement>('#replaceContentFile').files?.[0];
    if (!file) { toast('Select a replacement file', 'error'); return; }

    const acc = appState.localAccounts.find(a => a.pub === record.ownerPub);
    if (!acc) { toast('Wallet not loaded for owner account', 'error'); return; }
    if (!node.store.isStarted()) { toast('Node not started', 'error'); return; }

    if (!await requirePin(acc)) return;   // it deletes the old version

    const statusEl = $('#replaceContentStatus') as HTMLElement;
    statusEl.textContent = 'Storing new content…';
    statusEl.style.display = 'block';
    const confirmBtn = $<HTMLButtonElement>('#btnReplaceConfirm');
    confirmBtn.disabled = true;

    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const mimeType = file.type || record.mimeType || 'application/octet-stream';
      const next = await api.replaceFile(cid, data, { owner: record.ownerPub, mimeType, name: record.name, visibility: record.encrypted ? 'private' : 'public' });
      if (next.warning) addLog(`Replace: ${next.warning}`, 'warn');
      else addLog(`Content replaced, distributed to ${next.sentTo} provider(s)`, 'success');

      removeFromContentLibrary(cid);
      addToContentLibrary({ ...record, cid: next.cid, sizeBytes: next.size, mimeType, timestamp: next.publishedAt });

      toast('Content replaced successfully', 'success');
      modal.classList.remove('active');
      refreshStorage();
    } catch (err) {
      statusEl.textContent = `Error: ${err}`;
      toast(`Replace failed: ${err}`, 'error');
    } finally {
      confirmBtn.disabled = false;
    }
  });
}

export function wireClearLibrary(): void {
  // Clear content library
  $('#btnClearLibrary')?.addEventListener('click', () => {
    saveContentLibrary([]);
    refreshStorage();
    toast('Content library cleared', 'info');
  });
}
