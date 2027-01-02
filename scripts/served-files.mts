/**
 * Does each relay serve exactly the app built here?
 *
 *   npm run build && npx tsx scripts/served-files.mts [dist folder]
 *
 * Build at the commit that is live (docs/CLOUD.md → Relay boxes). Every file is fetched from every relay the app knows
 * and compared with the local one, so a relay that hands out a changed app is seen from outside. What it cannot see: a
 * relay that serves a changed app to some people only, and a fault in the source both were built from.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PRODUCTION_RELAYS } from '../src/storage-node/headless-constants.js';

const dist = path.resolve(process.argv[2] ?? 'dist');
const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
  .map(f => path.relative(dist, path.join(f.parentPath, f.name)).split(path.sep).join('/')).sort();
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const local = new Map(files.map(f => [f, sha(readFileSync(path.join(dist, f)))]));
console.log(`${files.length} files in ${dist}, all together ${sha(Buffer.from([...local].map(([f, h]) => `${h}  ${f}\n`).join('')))}`);

const hosts = PRODUCTION_RELAYS.map(a => /^\/dns4\/([^/]+)\//.exec(a)?.[1]).filter((h): h is string => !!h);
let bad = 0;
await Promise.all(hosts.map(async host => {
  for (const f of files) {
    const said = await fetch(`https://${host}/${f === 'index.html' ? '' : f}`, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
      .then(async r => (!r.ok ? `status ${r.status}` : sha(new Uint8Array(await r.arrayBuffer())) === local.get(f) ? '' : 'DIFFERENT'), e => `no answer (${(e as Error).message})`);
    if (said) { bad++; console.log(`FAIL  ${host}  ${f}: ${said}`); }
  }
  console.log(`${host}: compared`);
}));
console.log(bad || !hosts.length ? `${bad} of ${files.length * hosts.length} differ` : `PASS  ${hosts.length} relays serve these files`);
process.exit(bad || !hosts.length ? 1 : 0);
