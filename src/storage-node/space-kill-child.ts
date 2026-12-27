// Run by space.test.ts and killed at a random moment: takes in blocks, leases, releases and lapses until it dies.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { computeCID } from '../network/smoke/cid.js';
import { FileSystemBackend } from '../storage/fs-backend.js';
import { PackBackend } from '../storage/pack-backend.js';
import { BlockStore } from './block-store.js';
import { SpaceKeeper } from './space.js';

const [dir, kind] = process.argv.slice(2) as [string, string];
const backend = kind === 'pack' ? await PackBackend.open(join(dir, 'blocks')) : new FileSystemBackend(join(dir, 'blocks'));
const keeper = await SpaceKeeper.open(new BlockStore(backend), { dir: join(dir, 'index'), limitBytes: 1_500_000 });
const recent: string[] = [];
for (let i = 0; ; i++) {
  const bytes = new Uint8Array(randomBytes(1 + Math.floor(Math.random() * 200_000)));
  const name = await computeCID(bytes);
  async function* chunks() { for (let at = 0; at < bytes.length; at += 16_384) yield bytes.subarray(at, at + 16_384); }
  try { await keeper.intake(name, chunks(), 1_048_576); recent.push(name); } catch { /* no room: leased blocks fill it */ }
  if (recent.length >= 3 && Math.random() < 0.5) await keeper.lease(`f${i}`, recent.splice(0, 3)).catch(() => {});
  if (Math.random() < 0.2) await keeper.release(`f${i - 2}`);
  if (Math.random() < 0.2) await keeper.lapse(`f${i - 4}`);
  if (Math.random() < 0.05) await keeper.setLimit(1_000_000 + Math.floor(Math.random() * 1_000_000));
  process.stdout.write('.');
}
