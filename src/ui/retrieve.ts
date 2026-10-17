/**
 * Retrieve content by CID.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { loadContentLibrary } from './content-library';
import { $, escHtml, toast } from './dom';
import { fmtBytes, mimeToExt, mimeTypeIcon } from './format';
import { appState, node } from './state';

export function wireRetrieve(): void {
  $('#btnRetrieveContent')?.addEventListener('click', async () => {
    const cid = $<HTMLInputElement>('#retrieveCid').value.trim();
    if (!cid) { toast('Enter a CID', 'error'); return; }

    const pub = $<HTMLSelectElement>('#retrieveContentFrom').value;
    const acc = appState.localAccounts.find(a => a.pub === pub);
    if (!node.store.isStarted()) { toast('Node not started', 'error'); return; }

    const resultEl = $('#retrieveResult');
    resultEl.style.display = 'block';
    resultEl.innerHTML = `<span class="spinner"></span> Checking…`;

    const knownRecord = loadContentLibrary().find(r => r.cid === cid);
    const hintKeys = knownRecord?.encrypted !== false ? acc?.keys : undefined;

    // ── Step 1: fast availability check ─────────────────────────────────────
    let avail: Awaited<ReturnType<typeof node.store.checkAvailability>>;
    try {
      avail = await node.store.checkAvailability(cid, hintKeys);
    } catch (err) {
      resultEl.innerHTML = `<span style="color:var(--danger)">Error: ${escHtml(String(err))}</span>`;
      return;
    }

    // A failed read is the cheapest liveness evidence, so it triggers repair. Keyed
    // on `available`: a lost file is usually a readable manifest pointing at
    // content nobody serves. For non-owners repairOnReadFailure only drops stale hints.
    if (!avail.available) node.storage.reportReadFailure(cid);

    if (!avail.available && !avail.meta) {
      const owned = node.storage.getFileIndex().has(cid);
      resultEl.innerHTML = owned
        ? `<span style="color:var(--warning)">No holder answered. Re-placing it on the network now — try again shortly.</span>`
        : `<span style="color:var(--danger)">Content not found. Ensure the uploader's node is online.</span>`;
      return;
    }

    // ── Step 2a: large file — show placeholder with download / play ──────────
    if (avail.isStream && avail.meta) {
      const meta = avail.meta;
      const mime = meta.mimeType || 'application/octet-stream';
      const sizeStr = fmtBytes(meta.size);
      const icon = mimeTypeIcon(mime);
      const visLabel = meta.encrypted ? 'private / encrypted' : 'public / unencrypted';
      const visColor = meta.encrypted ? 'var(--warning)' : 'var(--accent)';
      const displayName = escHtml(meta.name || cid.slice(0, 16) + '…');
      const safeCid = escHtml(cid);
      const safeMime = escHtml(mime);
      const statusId = `streamStatus_${cid.slice(0, 8)}`;
      const mediaId  = `streamMedia_${cid.slice(0, 8)}`;
      const ownerPub = knownRecord?.ownerPub ?? pub;
      const ext = mimeToExt(mime) || (mime.includes('json') ? '.json' : '');
      const dlFilename = escHtml((meta.name || cid.slice(0, 12)) + ext);

      const isVideo = mime.startsWith('video/');
      const isAudio = mime.startsWith('audio/');
      const mediaEl = isVideo
        ? `<video id="${mediaId}" controls muted style="display:none;max-width:100%;border-radius:var(--radius);margin: 0 auto;margin-bottom:8px;"></video>`
        : isAudio
          ? `<audio id="${mediaId}" controls style="display:none;width:100%;margin-bottom:8px;"></audio>`
          : '';
      const playBtn = (isVideo || isAudio)
        ? `<button class="btn btn-outline" style="font-size:12px;padding:6px 14px;" onclick="ncPlayStream('${safeCid}','${escHtml(ownerPub)}','${safeMime}',${meta.size},'${mediaId}','${statusId}')">▶ Play</button>`
        : '';

      resultEl.innerHTML = `
      <div style="text-align:center;padding:20px 16px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface2);">
        <div style="font-size:48px;margin-bottom:8px;line-height:1;">${icon}</div>
        <div style="font-size:15px;font-weight:600;margin-bottom:4px;">${displayName}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px;">
          ${escHtml(mime)} &nbsp;·&nbsp; ${sizeStr} &nbsp;·&nbsp;
          <strong style="color:${visColor}">${visLabel}</strong> &nbsp;·&nbsp;
          ${meta.streamChunks?.length ?? 0} chunks
        </div>
        ${mediaEl}
        <div id="${statusId}" style="font-size:12px;margin:8px 0;min-height:18px;"></div>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:8px;">
          ${playBtn}
          <button class="btn btn-primary" style="font-size:12px;padding:6px 14px;"
            onclick="ncDownloadStream('${safeCid}','${escHtml(ownerPub)}','${safeMime}','${dlFilename}',${meta.size},'${statusId}')">⬇ Download</button>
        </div>
      </div>`;
      return;
    }

    // ── Step 2b: small file — full retrieve and inline preview ───────────────
    resultEl.innerHTML = `<span class="spinner"></span> Retrieving…`;
    let result: Awaited<ReturnType<typeof node.store.retrieveAuto>> = undefined;
    let lastErr: unknown;
    try {
      result = await node.store.retrieveAuto(cid, hintKeys);
    } catch (err) { lastErr = err; }

    try {
      if (!result) {
        const errMsg = lastErr instanceof Error ? escHtml(lastErr.message) : '';
        resultEl.innerHTML = `<span style="color:var(--danger)">Content not found. Ensure the uploader's node is online. ${errMsg}</span>`;
        return;
      }

      const { data, meta, wasEncrypted } = result;
      const visLabel = wasEncrypted ? 'private / encrypted' : 'public / unencrypted';
      const mime = meta.mimeType || 'application/octet-stream';
      const sizeStr = fmtBytes(data.length);

      let preview = '';
      const dataBuf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
      if (mime.startsWith('image/')) {
        const url = URL.createObjectURL(new Blob([dataBuf], { type: mime }));
        preview = `<img src="${url}" alt="${escHtml(meta.name || '')}" style="max-width:100%;max-height:300px;border-radius:var(--radius);display:block;margin-bottom:8px;" />`;
      } else if (mime.startsWith('video/')) {
        const url = URL.createObjectURL(new Blob([dataBuf], { type: mime }));
        preview = `<video src="${url}" controls muted style="max-width:100%;max-height:300px;border-radius:var(--radius);display:block;margin-bottom:8px;"></video>`;
      } else if (mime.startsWith('audio/')) {
        const url = URL.createObjectURL(new Blob([dataBuf], { type: mime }));
        preview = `<audio src="${url}" controls style="width:100%;margin-bottom:8px;"></audio>`;
      } else if (mime.startsWith('text/') || mime.includes('json') || mime.includes('javascript') || mime.includes('neuron')) {
        let text = new TextDecoder().decode(data);
        if (mime.includes('json') || mime.includes('neuron')) {
          try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep raw */ }
        }
        const displayText = text.length > 5000 ? text.slice(0, 5000) + '\n\n[...truncated]' : text;
        preview = `<pre style="background:var(--surface2);padding:12px;border-radius:var(--radius);overflow:auto;max-height:340px;font-size:12px;font-family:var(--mono);white-space:pre-wrap;word-break:break-word;">${escHtml(displayText)}</pre>`;
      } else {
        preview = `<div style="color:var(--text-dim);font-size:13px;margin-bottom:8px;">Binary content — use the download button to save.</div>`;
      }

      const downloadUrl = URL.createObjectURL(new Blob([dataBuf], { type: mime }));
      const ext = mimeToExt(mime) || (mime.includes('json') || mime.includes('neuron') ? '.json' : '');
      const filename = escHtml((meta.name || cid.slice(0, 12)) + ext);

      resultEl.innerHTML = `
      ${preview}
      <div style="font-size:12px;color:var(--text-muted);margin-top:10px;margin-bottom:8px;line-height:1.8;">
        Visibility: <strong style="color:${wasEncrypted ? 'var(--warning)' : 'var(--accent)'}">${visLabel}</strong>
        &nbsp;|&nbsp; MIME: ${escHtml(mime)} &nbsp;|&nbsp; Size: ${sizeStr}${meta.name ? ` &nbsp;|&nbsp; Name: ${escHtml(meta.name)}` : ''}
      </div>
      <a href="${downloadUrl}" download="${filename}" class="btn btn-outline" style="font-size:12px;padding:6px 14px;text-decoration:none;">Download</a>
    `;
    } catch (err) {
      resultEl.innerHTML = `<span style="color:var(--danger)">Error: ${escHtml(String(err))}</span>`;
    }
  });
}
