import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatPause, type Pause } from './program-account.js';

/** Since when the account's reads have been stopped, on this machine's clock: kept beside the index, so a restart does not start the lease again. */
export const PAUSED_FILE = 'paused-since.json';

/**
 * What the node's beacons say (D33.3, `ServerNode.setPaused`): a time when blocks only the account holds cannot be
 * read (downloads or read requests used up), so that past a lease owners stop counting them; 'full' when all of it is
 * served and only new blocks are refused (the disk, the write limit), which must never cost a copy its place.
 */
export type SaidPause = number | 'full' | undefined;

function readSince(file: string): number | undefined {
  try {
    const since = (JSON.parse(readFileSync(file, 'utf8')) as { since?: unknown } | null)?.since;
    return Number.isSafeInteger(since) && (since as number) >= 0 ? since as number : undefined;
  } catch { return undefined; }   // only delays the lease by the time already passed
}

/** Re-reads the pause every `everyMs` and says it to the node; `say` ignores what it has said already. Returns the stop. */
export function watchPause(o: {
  pause: () => Pause; say: (p: SaidPause) => void; dir: string; log: (m: string) => void; now?: () => number; everyMs?: number;
}): () => void {
  const file = join(o.dir, PAUSED_FILE), now = o.now ?? Date.now;
  let since = readSince(file);
  let logged = 'no';
  const check = () => {
    const p = o.pause();
    const unread = p.reasons.some(r => r.why === 'budget' && r.counter !== 'writes');
    try {
      if (unread && (since === undefined || since > now())) {
        since = now();
        writeFileSync(`${file}.tmp`, JSON.stringify({ since }), { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
      } else if (!unread && since !== undefined) {
        since = undefined;
        rmSync(file, { force: true });
      }
    } catch (e) { o.log(`the start of the pause could not be written (${(e as Error).message})`); }
    o.say(unread ? since : p.paused ? 'full' : undefined);
    const text = formatPause(p);
    if (text !== logged) o.log(`taking in nothing new: ${text}`);
    logged = text;
  };
  check();
  const t = setInterval(check, o.everyMs ?? 30_000);
  t.unref();
  return () => clearInterval(t);
}
