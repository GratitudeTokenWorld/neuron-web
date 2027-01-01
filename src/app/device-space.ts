/**
 * What this device's browser does with what is stored here (D36.1). It may delete it all when the disk gets tight, unless it was asked to keep it
 * and agreed; Chromium decides by itself, Firefox asks the person. How much it lets an app use it does not really say: to stop tracking, Chromium
 * answers about 10 GB more than is used, whatever the disk has. So its number refuses nobody and proves nothing; the truth is a write that fails
 * (network/storage/room.ts). Outside a browser the operator's own limit holds, and every figure here is null.
 */
export interface DeviceSpace {
  /** Has the browser agreed to keep what is stored? Null: it does not say. */
  kept: boolean | null;
  /** GB it says this app may still use; about 10 often means "I do not tell". Null: it does not say. */
  leftGB: number | null;
  /** GB kept for others when a write last failed because this device had no more room, within the last day. Null: none failed. */
  fullAtGB: number | null;
  /** A sensible number of GB to offer; 0: this device has too little. The person decides. */
  suggestedGB: number;
}

const GB = 1024 ** 3;
/** The least that gives back what one stored gigabyte takes, with room to spare (docs/research/2027-01-01/more-space.md §1), whole. */
const USEFUL_GB = 13;
/** A suggestion, not a limit. ASSUMED: more than this should be somebody's own idea. */
const SUGGEST_MOST_GB = 50;

/** Half of a small space, a quarter of a large one. 10 GB or more may be Chromium's fixed answer, so there it is the useful least. */
export function suggestOfferGB(leftGB: number | null): number {
  if (leftGB === null) return USEFUL_GB;
  if (leftGB < 9) return Math.floor(leftGB / 2);
  return Math.max(USEFUL_GB, Math.min(SUGGEST_MOST_GB, Math.floor(leftGB / 4)));
}

const browserStorage = (): StorageManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.storage);

/** Asks the browser to keep what is stored here. Best from a click: Firefox shows the person a question. True: it will. */
export async function askToKeep(): Promise<boolean> {
  try { return await browserStorage()?.persist?.() ?? false; } catch { return false; }
}

export async function readDeviceSpace(fullAtBytes: number | undefined): Promise<DeviceSpace> {
  const s = browserStorage();
  const kept = await s?.persisted?.().catch(() => null) ?? null;
  const e = await s?.estimate?.().catch(() => null) ?? null;
  const left = e && Number.isFinite(e.quota) && Number.isFinite(e.usage) ? Math.max(0, (e.quota! - e.usage!) / GB) : null;
  return { kept, leftGB: left, fullAtGB: fullAtBytes === undefined ? null : fullAtBytes / GB, suggestedGB: suggestOfferGB(left) };
}
