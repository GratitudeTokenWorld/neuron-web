/**
 * Storage publish form: type fields, visibility, previews, JSON validate, store.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { addToContentLibrary } from './content-library';
import { $, cpBtn, escHtml, toast } from './dom';
import { addLog } from './log';
import { appState, node } from './state';
import { refreshStorage, setStorageTypeFields } from './storage-tab';

export function wirePublishForm(): void {
  // Content type field switching
  $('#storageContentType')?.addEventListener('change', () => {
    setStorageTypeFields($<HTMLSelectElement>('#storageContentType').value);
  });
  setStorageTypeFields($<HTMLSelectElement>('#storageContentType').value);

  // "Your Storage" shows the account chosen here.
  $('#storageContentFrom')?.addEventListener('change', () => refreshStorage());
  $('#storageVisibility')?.addEventListener('change', updateVisibilityBadge);
  updateVisibilityBadge();

  // Media preview handlers
  $('#imageFile')?.addEventListener('change', () => {
    const file = $<HTMLInputElement>('#imageFile').files?.[0];
    const preview = $('#imagePreview');
    const previewEl = $<HTMLImageElement>('#imagePreviewEl');
    if (file) {
      previewEl.src = URL.createObjectURL(file);
      preview.style.display = 'block';
      $('#imagePreviewInfo').textContent = `${file.name} - ${(file.size / 1024).toFixed(1)} KB - ${file.type || 'unknown'}`;
    } else { preview.style.display = 'none'; }
  });

  $('#videoFile')?.addEventListener('change', () => {
    const file = $<HTMLInputElement>('#videoFile').files?.[0];
    const preview = $('#videoPreview');
    if (file) {
      $<HTMLVideoElement>('#videoPreviewEl').src = URL.createObjectURL(file);
      preview.style.display = 'block';
      $('#videoPreviewInfo').textContent = `${file.name} - ${(file.size / 1024 / 1024).toFixed(2)} MB - ${file.type || 'unknown'}`;
    } else { preview.style.display = 'none'; }
  });

  $('#audioFile')?.addEventListener('change', () => {
    const file = $<HTMLInputElement>('#audioFile').files?.[0];
    const preview = $('#audioPreview');
    if (file) {
      $<HTMLAudioElement>('#audioPreviewEl').src = URL.createObjectURL(file);
      preview.style.display = 'block';
      $('#audioPreviewInfo').textContent = `${file.name} - ${(file.size / 1024).toFixed(1)} KB - ${file.type || 'unknown'}`;
    } else { preview.style.display = 'none'; }
  });

  $('#otherFile')?.addEventListener('change', () => {
    const file = $<HTMLInputElement>('#otherFile').files?.[0];
    $('#otherFileInfo').textContent = file
      ? `${file.name} - ${(file.size / 1024).toFixed(1)} KB - ${file.type || 'unknown type'}`
      : '';
  });

  // JSON validate
  $('#btnValidateJson')?.addEventListener('click', () => {
    const content = $<HTMLTextAreaElement>('#jsonContent').value.trim();
    const result = $('#jsonValidationResult');
    try {
      JSON.parse(content);
      result.innerHTML = '<span style="color:var(--success)">Valid JSON</span>';
    } catch (err) {
      result.innerHTML = `<span style="color:var(--danger)">${escHtml(String(err))}</span>`;
    }
  });
}

// Visibility badge
function updateVisibilityBadge(): void {
  const vis = $<HTMLSelectElement>('#storageVisibility').value;
  const badge = $('#visibilityBadge');
  if (!badge) return;
  if (vis === 'private') {
    badge.style.cssText = 'padding:10px 14px;border-radius:var(--radius);border:1px solid rgba(245,158,11,0.4);font-size:12px;font-weight:600;text-align:center;background:rgba(245,158,11,0.08);color:var(--warning);';
    badge.textContent = 'Private - AES-256-GCM';
  } else {
    badge.style.cssText = 'padding:10px 14px;border-radius:var(--radius);border:1px solid rgba(34,211,238,0.3);font-size:12px;font-weight:600;text-align:center;background:rgba(34,211,238,0.07);color:var(--accent);';
    badge.textContent = 'Public - unencrypted';
  }
}

export function wireStoreContent(): void {
  $('#btnStoreContent')?.addEventListener('click', async () => {
    const pub = $<HTMLSelectElement>('#storageContentFrom').value;
    const acc = appState.localAccounts.find(a => a.pub === pub);
    if (!acc) { toast('Select an account', 'error'); return; }
    if (!node.store.isStarted()) { toast('Node not started', 'error'); return; }

    const contentType = $<HTMLSelectElement>('#storageContentType').value;
    const contentName = $<HTMLInputElement>('#storageContentName').value.trim() || contentType;

    let data: Uint8Array;
    let mimeType: string;

    switch (contentType) {
      case 'image': {
        const file = $<HTMLInputElement>('#imageFile').files?.[0];
        if (!file) { toast('Select an image file', 'error'); return; }
        const caption = $<HTMLInputElement>('#imageCaption').value.trim();
        data = new Uint8Array(await file.arrayBuffer());
        mimeType = file.type || 'image/jpeg';
        if (caption && !contentName) $<HTMLInputElement>('#storageContentName').value = caption;
        break;
      }
      case 'video': {
        const file = $<HTMLInputElement>('#videoFile').files?.[0];
        if (!file) { toast('Select a video file', 'error'); return; }
        data = new Uint8Array(await file.arrayBuffer());
        mimeType = file.type || 'video/mp4';
        break;
      }
      case 'audio': {
        const file = $<HTMLInputElement>('#audioFile').files?.[0];
        if (!file) { toast('Select an audio file', 'error'); return; }
        data = new Uint8Array(await file.arrayBuffer());
        mimeType = file.type || 'audio/mpeg';
        break;
      }
      case 'html': {
        const content = $<HTMLTextAreaElement>('#htmlContent').value.trim();
        if (!content) { toast('Enter HTML content', 'error'); return; }
        data = new TextEncoder().encode(content);
        mimeType = 'text/html';
        break;
      }
      case 'css': {
        const content = $<HTMLTextAreaElement>('#cssContent').value.trim();
        if (!content) { toast('Enter CSS content', 'error'); return; }
        data = new TextEncoder().encode(content);
        mimeType = 'text/css';
        break;
      }
      case 'js': {
        const content = $<HTMLTextAreaElement>('#jsContent').value.trim();
        if (!content) { toast('Enter JavaScript content', 'error'); return; }
        data = new TextEncoder().encode(content);
        mimeType = 'application/javascript';
        break;
      }
      case 'json': {
        const content = $<HTMLTextAreaElement>('#jsonContent').value.trim();
        if (!content) { toast('Enter JSON content', 'error'); return; }
        try { JSON.parse(content); } catch { toast('Invalid JSON - fix errors before storing', 'error'); return; }
        data = new TextEncoder().encode(content);
        mimeType = 'application/json';
        break;
      }
      case 'other': {
        const file = $<HTMLInputElement>('#otherFile').files?.[0];
        if (!file) { toast('Select a file', 'error'); return; }
        data = new Uint8Array(await file.arrayBuffer());
        mimeType = file.type || 'application/octet-stream';
        break;
      }
      default: { toast('Unknown content type', 'error'); return; }
    }

    try {
      const finalName = $<HTMLInputElement>('#storageContentName').value.trim() || contentType;
      const visibility = $<HTMLSelectElement>('#storageVisibility').value;
      const isEncrypted = visibility === 'private';

      // D6: warn if the network lacks enough free capacity for 2-node redundancy
      const feasibility = node.ledger.checkPublishFeasibility(data.length);
      if (!feasibility.feasible) {
        addLog(feasibility.warning!, 'warn');
        toast(feasibility.warning!, 'info');
      }

      const storeResult = isEncrypted
        ? await node.store.storeWithMeta(data, { mimeType, name: finalName }, acc.keys)
        : await node.store.storeWithMetaPublic(data, { mimeType, name: finalName });

      const { cid } = storeResult;
      const metaObj = storeResult.meta as { contentCid?: string; streamChunks?: { cid: string }[] };
      const contentCid = metaObj.contentCid;
      const chunkCids = metaObj.streamChunks?.map(c => c.cid);
      const isStreamFile = !!chunkCids?.length;
      const visLabel = isEncrypted ? 'private' : 'public';

      // Distribute: for large files pass all chunk CIDs so providers cache every chunk.
      const cidsToDistribute = isStreamFile
        ? [cid, ...(chunkCids ?? [])]
        : (contentCid ? [cid, contentCid] : [cid]);
      const distResult = await node.distributeContent(cidsToDistribute, pub, acc.keys);
      const distInfo = distResult.error
        ? `<span style="color:var(--warning);font-size:11px;">⚠ ${escHtml(distResult.error)}</span>`
        : `<span style="color:var(--success);font-size:11px;">✓ Sent to ${distResult.providers.length} provider(s)</span>`;
      if (distResult.error) addLog(`Storage distribution: ${distResult.error}`, 'warn');
      else addLog(`Content distributed to ${distResult.providers.length} provider(s)`, 'success');

      const streamBadge = isStreamFile
        ? ` <span style="color:var(--accent);font-size:11px;">OPFS stream (${chunkCids!.length} chunks)</span>`
        : '';
      const resultEl = $('#storageCidResult');
      resultEl.style.display = 'block';
      resultEl.innerHTML = `<strong>Stored!</strong> (${visLabel})${streamBadge}&nbsp; CID: <span>${escHtml(cid)}</span> ${cpBtn(cid)}<br>${distInfo}`;

      addToContentLibrary({ cid, contentCid, chunkCids, isStream: isStreamFile, name: finalName, contentType, mimeType, sizeBytes: data.length, timestamp: Date.now(), ownerPub: pub, encrypted: isEncrypted });
      node.storage.announceFile(cid, data.length, mimeType, pub, acc.keys, !isEncrypted).catch(() => {});
      toast(`Content stored (${visLabel})`, 'success');
      refreshStorage();
    } catch (err) {
      toast(`Error: ${err}`, 'error');
    }
  });
}
