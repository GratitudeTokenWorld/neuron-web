/**
 * Crash-safe persistence for every relay store. One writer, so the `.bak` +
 * fsync + rename discipline cannot drift between files.
 */

import { promises as fs } from 'fs';

/**
 * Crash-safe write: temp file + fsync, previous copy to `.bak`, atomic rename.
 * Owner-only (0o600) by default: the face DB (biometric descriptors), usernames
 * (nids) and key blobs were world-readable under the old 0o644 default, and no
 * relay state needs another user to read it. Failures are logged, never swallowed.
 */
export async function atomicWrite(file: string, data: string | Uint8Array, mode = 0o600) {
  const tmp = `${file}.tmp`;
  try {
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
  } catch (e) {
    console.error(`[Relay] FAILED to persist ${file}: ${(e as { message?: unknown } | null | undefined)?.message ?? e}`);
  }
}
