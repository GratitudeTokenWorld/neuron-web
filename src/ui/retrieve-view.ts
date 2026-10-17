/**
 * Pure builders for the Retrieve panel. A manifest is JSON fetched by CID from
 * whoever published it — name, MIME type and size are ATTACKER-CHOSEN for any
 * CID a user is handed — so every field is coerced here before it reaches
 * markup, and anything that lands inside an inline onclick goes through jsArg
 * (escHtml alone is decoded back by the HTML parser before the JS runs).
 * Pinned by retrieve-view.test.ts.
 */
import { escHtml, jsArg } from './dom';
import { finiteNum, fmtBytes, mimeToExt, mimeTypeIcon } from './format';

/** The manifest fields the panel renders, coerced to their declared types. */
export interface ManifestView {
  name: string;
  mime: string;
  /** Declared byte size; undefined when the manifest's value is not a number. */
  size: number | undefined;
  chunks: number;
  encrypted: boolean;
}

export function manifestView(meta: Record<string, unknown> | undefined): ManifestView {
  const m = meta ?? {};
  const name = typeof m.name === 'string' ? m.name : '';
  const mime = typeof m.mimeType === 'string' && m.mimeType ? m.mimeType : 'application/octet-stream';
  const size = finiteNum(m.size);
  return {
    name, mime,
    size: size !== undefined && size >= 0 ? size : undefined,
    chunks: Array.isArray(m.streamChunks) ? m.streamChunks.length : 0,
    encrypted: !!m.encrypted,
  };
}

/** The download file name (unescaped): the manifest name, else a CID prefix, plus an extension for the MIME type. */
export function downloadFilename(name: string, cid: string, mime: string): string {
  const ext = mimeToExt(mime) || (mime.includes('json') || mime.includes('neuron') ? '.json' : '');
  return (name || cid.slice(0, 12)) + ext;
}

/** A DOM-id-safe slug from a CID prefix (a typed CID can hold anything). Identity on alphanumerics. */
export function cidSlug(cid: string): string {
  return cid.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '_');
}

/** The large-file (streamed) card: name, type, size, chunk count, Play/Download. */
export function streamCardHtml(cid: string, meta: ManifestView, ownerPub: string): string {
  const mime = meta.mime;
  const sizeStr = meta.size === undefined ? '—' : fmtBytes(meta.size);
  // The handlers take a number; an unknown size is passed as 0, never as text.
  const sizeArg = meta.size ?? 0;
  const icon = mimeTypeIcon(mime);
  const visLabel = meta.encrypted ? 'private / encrypted' : 'public / unencrypted';
  const visColor = meta.encrypted ? 'var(--warning)' : 'var(--accent)';
  const displayName = escHtml(meta.name || cid.slice(0, 16) + '…');
  const statusId = `streamStatus_${cidSlug(cid)}`;
  const mediaId = `streamMedia_${cidSlug(cid)}`;
  const ext = mimeToExt(mime) || (mime.includes('json') ? '.json' : '');
  const dlFilename = (meta.name || cid.slice(0, 12)) + ext;

  const isVideo = mime.startsWith('video/');
  const isAudio = mime.startsWith('audio/');
  const mediaEl = isVideo
    ? `<video id="${mediaId}" controls muted style="display:none;max-width:100%;border-radius:var(--radius);margin: 0 auto;margin-bottom:8px;"></video>`
    : isAudio
      ? `<audio id="${mediaId}" controls style="display:none;width:100%;margin-bottom:8px;"></audio>`
      : '';
  const playBtn = (isVideo || isAudio)
    ? `<button class="btn btn-outline" style="font-size:12px;padding:6px 14px;" onclick="ncPlayStream('${jsArg(cid)}','${jsArg(ownerPub)}','${jsArg(mime)}',${sizeArg},'${mediaId}','${statusId}')">▶ Play</button>`
    : '';

  return `
      <div style="text-align:center;padding:20px 16px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface2);">
        <div style="font-size:48px;margin-bottom:8px;line-height:1;">${icon}</div>
        <div style="font-size:15px;font-weight:600;margin-bottom:4px;">${displayName}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px;">
          ${escHtml(mime)} &nbsp;·&nbsp; ${sizeStr} &nbsp;·&nbsp;
          <strong style="color:${visColor}">${visLabel}</strong> &nbsp;·&nbsp;
          ${meta.chunks} chunks
        </div>
        ${mediaEl}
        <div id="${statusId}" style="font-size:12px;margin:8px 0;min-height:18px;"></div>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:8px;">
          ${playBtn}
          <button class="btn btn-primary" style="font-size:12px;padding:6px 14px;"
            onclick="ncDownloadStream('${jsArg(cid)}','${jsArg(ownerPub)}','${jsArg(mime)}','${jsArg(dlFilename)}',${sizeArg},'${statusId}')">⬇ Download</button>
        </div>
      </div>`;
}
