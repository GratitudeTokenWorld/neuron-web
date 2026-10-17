/**
 * The local content library (localStorage): what this device published.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
export interface ContentRecord {
  cid: string;
  /** Inner content CID for small files (≤ 8 MB) */
  contentCid?: string;
  /** Chunk CIDs for large files (> 8 MB) stored in OPFS */
  chunkCids?: string[];
  /** true when the file uses the OPFS streaming path */
  isStream?: boolean;
  name: string;
  contentType: string;
  mimeType: string;
  sizeBytes: number;
  timestamp: number;
  ownerPub: string;
  encrypted: boolean;
}

const CONTENT_LIBRARY_KEY = 'neuronchain_content_library';

export function loadContentLibrary(): ContentRecord[] {
  try {
    const raw = localStorage.getItem(CONTENT_LIBRARY_KEY);
    return raw ? JSON.parse(raw) as ContentRecord[] : [];
  } catch { return []; }
}

export function saveContentLibrary(records: ContentRecord[]): void {
  try { localStorage.setItem(CONTENT_LIBRARY_KEY, JSON.stringify(records)); } catch {}
}

export function addToContentLibrary(record: ContentRecord): void {
  const records = loadContentLibrary();
  if (!records.find(r => r.cid === record.cid)) {
    records.unshift(record);
    if (records.length > 200) records.pop();
    saveContentLibrary(records);
  }
}

export function removeFromContentLibrary(cid: string): void {
  saveContentLibrary(loadContentLibrary().filter(r => r.cid !== cid));
}
