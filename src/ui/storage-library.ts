/**
 * Content library actions: remove, distribute, replace, clear (inline onclick globals).
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { addToContentLibrary, loadContentLibrary, removeFromContentLibrary, saveContentLibrary } from './content-library';
import { $, toast } from './dom';
import { addLog } from './log';
import { appState, node } from './state';
import { refreshStorage } from './storage-tab';

async function doRemoveFromLibrary(cid: string): Promise<void> {
  const record = loadContentLibrary().find(r => r.cid === cid);
  removeFromContentLibrary(cid);
  refreshStorage();

  if (node.store.isStarted() && record) {
    const cids = [cid, ...(record.contentCid ? [record.contentCid] : [])];
    const keys = node.localKeys.get(record.ownerPub);
    if (keys) {
      await node.deleteContent(cids, record.ownerPub, keys).catch(() => {});
      await node.storage.removeFileAnnouncement(cid, record.ownerPub, keys).catch(() => {});
    } else {
      for (const c of cids) await node.store.deleteBlock(c).catch(() => {});
    }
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
    const cids = record.isStream
      ? [cid, ...(record.chunkCids ?? [])]
      : [cid, ...(record.contentCid ? [record.contentCid] : [])];
    const result = await node.distributeContent(cids, record.ownerPub, acc.keys);
    if (result.error) toast(`Distribution: ${result.error}`, 'error');
    else toast(`Distributed to ${result.providers.length} provider(s)`, 'success');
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

    const statusEl = $('#replaceContentStatus') as HTMLElement;
    statusEl.textContent = 'Storing new content…';
    statusEl.style.display = 'block';
    const confirmBtn = $<HTMLButtonElement>('#btnReplaceConfirm');
    confirmBtn.disabled = true;

    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const mimeType = file.type || record.mimeType || 'application/octet-stream';
      const name = record.name;

      const storeResult = record.encrypted
        ? await node.store.storeWithMeta(data, { mimeType, name }, acc.keys)
        : await node.store.storeWithMetaPublic(data, { mimeType, name });

      const newCid = storeResult.cid;
      const newMeta = storeResult.meta as { contentCid?: string; streamChunks?: { cid: string }[] };
      const newContentCid = newMeta.contentCid;
      const newChunkCids = newMeta.streamChunks?.map(c => c.cid);
      const newIsStream = !!newChunkCids?.length;

      const oldCids = record.isStream
        ? [cid, ...(record.chunkCids ?? [])]
        : [cid, ...(record.contentCid ? [record.contentCid] : [])];
      const newCids = newIsStream
        ? [newCid, ...(newChunkCids ?? [])]
        : [newCid, ...(newContentCid ? [newContentCid] : [])];

      statusEl.textContent = 'Broadcasting replace request…';
      const result = await node.replaceContent(oldCids, newCids, record.ownerPub, acc.keys);
      if (result.error) addLog(`Replace: ${result.error}`, 'warn');
      else addLog(`Content replaced, distributed to ${result.providers.length} provider(s)`, 'success');

      removeFromContentLibrary(cid);
      addToContentLibrary({ ...record, cid: newCid, contentCid: newContentCid, chunkCids: newChunkCids, isStream: newIsStream, sizeBytes: data.length, mimeType, timestamp: Date.now() });

      // Update global file index: remove old, announce new
      await node.storage.removeFileAnnouncement(cid, record.ownerPub, acc.keys).catch(() => {});
      node.storage.announceFile(newCid, data.length, mimeType, record.ownerPub, acc.keys).catch(() => {});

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
