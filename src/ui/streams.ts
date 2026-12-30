/**
 * Stream helpers (large files > 8 MB) and the inline-onclick stream globals.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
import { escHtml, toast, trunc } from './dom';
import { fmtBytes } from './format';
import { addLog } from './log';
import { api, appState } from './state';

/** Collect all chunks from a ReadableStream into a single Uint8Array. */
export async function drainStream(
  stream: ReadableStream<Uint8Array>,
  onProgress?: (loaded: number) => void,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.byteLength;
    onProgress?.(loaded);
  }
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

/** Trigger a browser download from a ReadableStream, showing progress in statusEl. */
async function downloadFromStream(
  cid: string,
  owner: string | undefined,
  filename: string,
  statusEl: HTMLElement,
  totalBytes: number,
): Promise<void> {
  statusEl.innerHTML = `<span class="spinner"></span> Streaming… 0 / ${fmtBytes(totalBytes)}`;
  try {
    const { stream } = await api.openFile(cid, { owner });
    const data = await drainStream(stream, loaded => {
      statusEl.innerHTML = `<span class="spinner"></span> Streaming… ${fmtBytes(loaded)} / ${fmtBytes(totalBytes)}`;
    });
    // octet-stream: a blob: URL runs in our origin (see retrieve.ts).
    const blob = new Blob([data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    statusEl.innerHTML = `<span style="color:var(--success)">✓ Downloaded ${fmtBytes(data.byteLength)}</span>`;
  } catch (err) {
    statusEl.innerHTML = `<span style="color:var(--danger)">Error: ${escHtml(String(err))}</span>`;
  }
}

/** Load a large audio/video file via the Service Worker range-request proxy. Fully seekable. */
async function playFromStream(
  cid: string,
  owner: string | undefined,
  mime: string,
  mediaEl: HTMLVideoElement | HTMLAudioElement,
  statusEl: HTMLElement,
  totalBytes: number,
): Promise<void> {
  statusEl.innerHTML = `<span class="spinner"></span> Preparing stream…`;
  addLog(`Stream play: ${trunc(cid, 12)} ${mime} ${fmtBytes(totalBytes)}`, 'info');
  try {
    const { url, close } = await api.openStreamUrl(cid, { owner });
    mediaEl.src = url;
    mediaEl.style.display = 'block';
    mediaEl.play().catch(() => {});
    statusEl.innerHTML = '';
    mediaEl.addEventListener('emptied', close, { once: true });
  } catch (err) {
    statusEl.innerHTML = `<span style="color:var(--danger)">Error: ${escHtml(String(err))}</span>`;
  }
}

export function wireStreamGlobals(): void {
  // Expose stream actions as window globals so inline onclick handlers can call them
  (window as unknown as Record<string, unknown>)['ncDownloadStream'] = async (cid: string, ownerPub: string, _mime: string, filename: string, totalBytes: number, statusId: string) => {
    const acc = appState.localAccounts.find(a => a.pub === ownerPub);
    const statusEl = document.getElementById(statusId);
    if (!statusEl) return;
    await downloadFromStream(cid, acc?.pub, filename, statusEl, totalBytes);
  };

  (window as unknown as Record<string, unknown>)['ncPlayStream'] = async (cid: string, ownerPub: string, mime: string, totalBytes: number, mediaId: string, statusId: string) => {
    const acc = appState.localAccounts.find(a => a.pub === ownerPub);
    const mediaEl = document.getElementById(mediaId) as HTMLVideoElement | HTMLAudioElement | null;
    const statusEl = document.getElementById(statusId);
    if (!mediaEl || !statusEl) return;
    await playFromStream(cid, acc?.pub, mime, mediaEl, statusEl, totalBytes);
  };

  (window as unknown as Record<string, unknown>)['ncCopyToClip'] = (text: string, label = 'Copied') => {
    navigator.clipboard.writeText(text).then(() => toast(label, 'success')).catch(() => toast('Copy failed', 'error'));
  };
}
