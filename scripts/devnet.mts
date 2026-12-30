/**
 * `npm run devnet`: a network on this computer alone, for people who build apps. One relay, test persons without a camera, short storage
 * clocks, the signer and two example apps. Its relay's key is outside the trusted set, so the real network refuses everything made here.
 * `--clean` starts it empty; `--data <dir>` keeps it elsewhere than `.devnet/`.
 */
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1] ?? ''; };
const PORT = 5173, own = resolve(import.meta.dirname, '..', '.devnet'), dir = arg('--data') ? resolve(arg('--data')!) : own;

if (process.argv.includes('--clean') && existsSync(dir)) {
  // Only what this script made is ever deleted.
  if (dir !== own && !existsSync(join(dir, '.relay-attester-key.json'))) { console.error(`${dir} is not a local network's directory: nothing deleted`); process.exit(1); }
  rmSync(dir, { recursive: true });
}

// Before Vite reads its configuration, which bakes them into the pages and hands them to the relay (vite.config.ts, relay/vite-plugin.ts).
Object.assign(process.env, { LOCAL_ONLY: '1', TEST_FACE: '1', STORAGE_TIMING: 'fast', RELAY_DATA_DIR: dir, RELAY_LISTEN: '127.0.0.1' });
for (const k of ['BOOTSTRAP_ADDRS', 'REQUIRED_ATTESTERS', 'RECALL_AFTER_MS', 'ATTESTER_KEY_FILE']) delete process.env[k];

const { createServer } = await import('vite');
const server = await createServer({ server: { host: '127.0.0.1', port: PORT, strictPort: true } });
await server.listen();
console.log(`
  A local network. Nothing here reaches the real one.

  Start here     http://localhost:${PORT}/examples/
  The app        http://localhost:${PORT}/
  The signer     http://localhost:${PORT}/connect.html
  For your app   import { NeuronChainAPI } from 'http://localhost:${PORT}/src/lib/api.ts'
                 (the package is built for the real network and refuses this one; its neuron-web/connect works here)

  Data in ${dir}. Ctrl+C ends it.
`);
