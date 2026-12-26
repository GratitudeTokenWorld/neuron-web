import { constants, promises as fs } from 'node:fs';

/** A new or renamed file's NAME is durable only once its directory is flushed. Windows has no such call. */
export async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  const d = await fs.open(dir, constants.O_RDONLY);
  try { await d.sync(); } finally { await d.close(); }
}
