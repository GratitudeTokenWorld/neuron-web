/**
 * Crash-safe persistence for every relay store. One writer, so the `.bak` +
 * fsync + rename discipline cannot drift between files.
 */

import { promises as fs } from 'fs';

/**
 * Crash-safe write: temp file + fsync, previous copy to `.bak`, atomic rename.
 * Owner-only (0o600) by default: the face DB (biometric descriptors), usernames
 * (nids) and key blobs were world-readable under the old 0o644 default, and no
 * relay state needs another user to read it. Throws if the data is not durable.
 */
export async function writeDurably(file: string, data: string | Uint8Array, mode = 0o600) {
  const tmp = `${file}.tmp`;
  const fh = await fs.open(tmp, 'w', mode);
  try {
    await fh.writeFile(data);
    await fh.chmod(mode);   // enforce perms even if tmp pre-existed from a prior crash
    await fh.sync();        // fsync: durably flush before the rename
  } finally {
    await fh.close();
  }
  await fs.copyFile(file, `${file}.bak`).catch(() => {}); // rollback point (best-effort; absent on first write)
  await fs.rename(tmp, file);
}

/**
 * A store's parsed JSON, or null when there is no file yet. Any other failure THROWS and stops the
 * relay: a loader that starts empty instead has its next save overwrite faces, shares or keys — what
 * an update with a read bug would do to all of them (S61).
 */
export async function readStored(file: string): Promise<unknown> {
  let text: string;
  try { text = await fs.readFile(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try { return JSON.parse(text); } catch { throw new Error(`${file} is unreadable: restore it from ${file}.bak, or move it away to start without it`); }
}

/** {@link readStored} for a list; no file = empty. */
export async function readStoredList<T>(file: string): Promise<T[]> {
  const v = await readStored(file);
  if (v !== null && !Array.isArray(v)) throw new Error(`${file} is not a list`);
  return (v ?? []) as T[];
}

/** {@link writeDurably} for state a later save repairs: a failure is logged, not thrown. */
export async function atomicWrite(file: string, data: string | Uint8Array, mode = 0o600) {
  try { await writeDurably(file, data, mode); } catch (e) {
    console.error(`[Relay] FAILED to persist ${file}: ${(e as { message?: unknown } | null | undefined)?.message ?? e}`);
  }
}

/**
 * Saves of one file, serialised: `save()` resolves only once everything marked
 * before the call is on disk and REJECTS if it could not be written — what a
 * referee awaits before its signature leaves. Clearing the flag before an
 * unawaited write let a second request sign while the first was in flight.
 */
export function durableSaver(defaultFile: string, snapshot: () => string): { mark(): void; save(file?: string): Promise<void> } {
  let dirty = false;
  let last: Promise<void> = Promise.resolve();
  return {
    mark() { dirty = true; },
    save(file = defaultFile) {
      const run = last.catch(() => {}).then(async () => {
        if (!dirty) return;
        dirty = false;
        try { await writeDurably(file, snapshot()); } catch (e) { dirty = true; throw e; }
      });
      last = run;
      run.catch(() => {});   // each caller sees its own rejection; the chain itself must not go unhandled
      return run;
    },
  };
}
