/**
 * The local content library (localStorage): what this device published.
 *
 * Shared mutable state has one owner: src/ui/state.ts.
 */
export interface ContentRecord {
  cid: string;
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

/** A file that nobody was sent yet, and nothing went wrong (app/files.ts → sentTo). */
export const SENDING = 'Being prepared and sent out. Keep this page open until enough people keep it.';
