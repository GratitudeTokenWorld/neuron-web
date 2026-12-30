/**
 * One page per browser profile runs the node: two would race for the same chains and IndexedDB, and two blocks for one place freeze an
 * account. A Web Lock: the browser gives it to one page at a time and takes it back when that page ends, however it ends. NOT a Sybil
 * control: another profile or browser skips it entirely.
 */
const LOCK = 'neuronchain-node';
/** A page that is loaded again asks before its old self has let go. ASSUMED. */
const WAIT_MS = 1_500;

const hold = () => new Promise<never>(() => {});

/** True if this page may run the node; it then holds the lock until it ends. */
export async function acquireTabLock(waitMs = WAIT_MS): Promise<boolean> {
  const { locks } = navigator as Partial<Navigator>;
  if (!locks) return oldLock();
  return new Promise(ok => {
    locks.request(LOCK, { signal: AbortSignal.timeout(waitMs) }, () => { ok(true); return hold(); }).catch(() => ok(false));
  });
}

/** Resolves once the page that has it is gone. */
export function tabLockFree(): Promise<void> {
  const { locks } = navigator as Partial<Navigator>;
  return locks ? locks.request(LOCK, async () => {}).then(() => {}) : hold();
}

// Web Locks need https or localhost. A page over plain http in a home network has only this, which two pages opened at one moment both pass.
const KEY = 'neuronchain_tab_lock', BEAT_MS = 2_000, STALE_MS = 5_000;

function oldLock(): boolean {
  const id = crypto.getRandomValues(new Uint32Array(2)).join('-');
  const held = () => { try { return JSON.parse(localStorage.getItem(KEY) ?? 'null') as { id: string; ts: number } | null; } catch { return null; } };
  const now = held();
  if (now && Date.now() - now.ts < STALE_MS) return false;
  const beat = () => { try { localStorage.setItem(KEY, JSON.stringify({ id, ts: Date.now() })); } catch { /* full */ } };
  beat();
  const timer = setInterval(beat, BEAT_MS);
  window.addEventListener('beforeunload', () => { clearInterval(timer); if (held()?.id === id) localStorage.removeItem(KEY); });
  return true;
}
