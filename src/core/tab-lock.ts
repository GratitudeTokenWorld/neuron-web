/**
 * Single-tab lock: one node per browser profile. A localStorage record
 * refreshed every HEARTBEAT_MS; one older than STALE_MS counts as released.
 * It stops two tabs of one profile racing the same chain and IndexedDB; it is
 * NOT a Sybil control — another profile or browser skips it entirely.
 */

const LOCK_KEY = 'neuronchain_tab_lock';
const HEARTBEAT_MS = 2000;
const STALE_MS = 5000;

let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
let tabId: string = '';

function generateTabId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** True if this tab may run, false if another tab holds a fresh lock. */
export function acquireTabLock(): boolean {
  tabId = generateTabId();

  try {
    const raw = localStorage.getItem(LOCK_KEY);
    if (raw) {
      const lock = JSON.parse(raw) as { id: string; ts: number };
      if (lock.id !== tabId && Date.now() - lock.ts < STALE_MS) {
        return false;
      }
    }
  } catch { /* corrupt lock data */ }

  writeLock();

  heartbeatInterval = setInterval(() => {
    writeLock();
  }, HEARTBEAT_MS);

  window.addEventListener('beforeunload', releaseTabLock);

  return true;
}

function writeLock(): void {
  try {
    localStorage.setItem(LOCK_KEY, JSON.stringify({ id: tabId, ts: Date.now() }));
  } catch { /* localStorage full or unavailable */ }
}

/** Release the tab lock (on tab close or manual release). */
export function releaseTabLock(): void {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  try {
    const raw = localStorage.getItem(LOCK_KEY);
    if (raw) {
      const lock = JSON.parse(raw) as { id: string };
      if (lock.id === tabId) {
        localStorage.removeItem(LOCK_KEY);
      }
    }
  } catch { /* ignore */ }
}
