import { defineConfig } from 'vite';
import { libp2pRelay } from './relay/vite-plugin';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { generateKeyPair, publicKeyFromPrivate } from './src/engine/core/keys';

/**
 * The bootstrap relays baked into the client (see `__BOOTSTRAP_ADDRS__` below).
 * The two cloudify boxes (docs/CLOUD.md → *Relay boxes*) behind TLS: the client
 * derives `https://<host>` for their HTTP API from the same address
 * (account-resolver.ts → relayHttpBase). A rebuild changes them (CLOUD.md →
 * *Baked addresses*). LOCAL_ONLY=1 drops them.
 */
const BOOTSTRAP_ADDRS = [
  ...(process.env.LOCAL_ONLY ? [] : [
    '/dns4/185-104-183-48.nip.io/tcp/443/wss/http-path/relay-ws/p2p/12D3KooWEuyNR7DkZiP5Li7CBtnhBBiHBfnU2YpBAS3h6Rw3sZEW',
    '/dns4/185-104-181-133.nip.io/tcp/443/wss/http-path/relay-ws/p2p/12D3KooWPwJt9efkgxNH4SCoWdqqWkez7PebEiZW9sGk5rL6kS4Y',
    '/dns4/185-104-181-67.nip.io/tcp/443/wss/http-path/relay-ws/p2p/12D3KooWFb6H4auzkQYNpZQG4ycAs9iyLaYicCkymAG7USKqrzuu',
  ]),
  ...(process.env.BOOTSTRAP_ADDRS || '').split(',').filter(Boolean),
];

/** Attester quorum: env may lower it on the dev server only; a build floors at 2. */
function requiredAttesters(isServe: boolean): number {
  const asked = Number(process.env.REQUIRED_ATTESTERS);
  const n = Number.isInteger(asked) && asked >= 1 ? asked : (process.env.LOCAL_ONLY ? 1 : 2);
  return isServe ? n : Math.max(2, n);
}

/**
 * ⚠ DEV SERVER ONLY — the local relay's engine attester key, for a LOCAL_ONLY
 * stack whose only attester is that relay (D0: consensus trusts the baked set
 * only). Read from, or created at, the path the relay loads it from
 * (relay/config.ts → ATTESTER_KEY_FILE), so both agree before the relay starts.
 */
function localAttesterPub(): string {
  const file = process.env.ATTESTER_KEY_FILE
    || join(process.env.RELAY_DATA_DIR || '.relay-data', '.relay-attester-key.json');
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ priv: generateKeyPair().priv }), { mode: 0o600 });
  }
  return publicKeyFromPrivate(JSON.parse(readFileSync(file, 'utf8')).priv);
}

export default defineConfig(({ command }) => {
  // ⚠ DEV SERVER ONLY — a trusted attester outside the baked set; the throw is the guard.
  const devAttesters = command === 'serve' && process.env.LOCAL_ONLY ? [localAttesterPub()] : [];
  if (command !== 'serve' && devAttesters.length > 0) {
    throw new Error('a dev attester must never be baked into a build — see vite.config.ts → localAttesterPub');
  }

  return {
  root: '.',
  publicDir: 'public',
  plugins: [libp2pRelay()],
  server: {
    host: '0.0.0.0',
    allowedHosts: true,
    watch: {
      // Relay runtime state lives in .relay-data/ — never restart Vite over it.
      // E2E browser profiles are ignored for a harder reason: a live Chrome
      // holds `Default/Network/Cookies` locked, and watching it throws EBUSY
      // from the watcher's error event, which takes the whole dev server down
      // mid-test. Every later navigation then fails with ERR_CONNECTION_RESET,
      // which reads like a network fault rather than a file-watch one.
      // `profileDir()` keeps them in the OS temp dir so this never applies;
      // this is the guard for a profile pointed somewhere else by hand.
      ignored: ['**/.relay-data/**', '**/.devnet/**', '**/.relay-*.json', '**/e2e/.profiles/**', '**/e2e/.sessions/**'],
    },
    proxy: {
      // Proxy relay WebSocket through Vite so the tunnel URL (port 5173/443)
      // can reach the relay (port 9090).  Mobile browsers connect to:
      //   wss://tunnel-url/relay-ws  →  Vite proxy  →  ws://localhost:9090
      '/relay-ws': {
        target: 'ws://localhost:9090',
        ws: true,
        rewrite: (path) => path.replace(/^\/relay-ws/, '') || '/',
        // Disable proxy timeouts so the WebSocket is never torn down by Vite
        // for being idle — the libp2p ping keepalive handles NAT, not Vite.
        timeout: 0,
        proxyTimeout: 0,
      },
      '/smoke-hub': {
        target: 'ws://localhost:9092',
        ws: true,
      },
      // NOTE: /log-reload is handled by a dev middleware in libp2pRelay() (not
      // proxied here) so a not-yet-started relay doesn't spam ECONNREFUSED.
      // D14 judge: tickets over HTTP, the judged session and the spot-check over websockets.
      '/judge': {
        target: 'http://localhost:9092',
        ws: true,
      },
      // G1 on-demand account resolution against the same-origin dev relay.
      '/resolve': {
        target: 'http://localhost:9092',
      },
      // v3 custody: recovery-share store/release + targeted key-blob store/fetch
      // against the same-origin dev relay (same pattern as /resolve).
      '/recovery-share': {
        target: 'http://localhost:9092',
      },
      '/keyblob': {
        target: 'http://localhost:9092',
      },
      // The rest of the archive API against the same-origin dev relay. These
      // were missing, so `relayResolveBases()`'s same-origin base ('') hit the
      // Vite dev server instead of the relay and got index.html back with a 200
      // — `res.json()` then threw and the base failed silently inside
      // `Promise.allSettled`. The local relay's archive was therefore invisible
      // for provider discovery, file lookups and every G2 proof, on BOTH the
      // desktop and the phone. `/resolve` was proxied; nothing else was, and
      // `/files` inherited the gap when it landed.
      '/providers': { target: 'http://localhost:9092' },
      '/turn-credentials': { target: 'http://localhost:9092' },
      '/files': { target: 'http://localhost:9092' },
      '/holders': { target: 'http://localhost:9092' },
      '/presence': { target: 'http://localhost:9092' },
      '/calibration': { target: 'http://localhost:9092' },
      '/pending-sends': { target: 'http://localhost:9092' },
      '/claims': { target: 'http://localhost:9092' },
      '/head-proof': { target: 'http://localhost:9092' },
      '/checkpoint': { target: 'http://localhost:9092' },
      '/recall': { target: 'http://localhost:9092' },
      '/sub-cut': { target: 'http://localhost:9092' },
      '/outcome': { target: 'http://localhost:9092' },
      '/link': { target: 'http://localhost:9092' },
      '/vote': { target: 'http://localhost:9092' },
      '/label': { target: 'http://localhost:9092' },
      '/my-labels': { target: 'http://localhost:9092' },
      '/open-log': { target: 'http://localhost:9092' },
      '/token': { target: 'http://localhost:9092' },
      '/block': { target: 'http://localhost:9092' },
      // Storage pay and the daily checks (relay/dev-proxy.test.ts fails on a path that is missing here).
      '/my-pay': { target: 'http://localhost:9092' },
      '/lines': { target: 'http://localhost:9092' },
      '/shelf': { target: 'http://localhost:9092' },
      '/seats': { target: 'http://localhost:9092' },
      '/check-result': { target: 'http://localhost:9092' },
      '/own-check': { target: 'http://localhost:9092' },
      '/own-answer': { target: 'http://localhost:9092' },
      '/own-proof': { target: 'http://localhost:9092' },
    },
  },
  build: {
    outDir: 'dist',
    target: 'esnext',
    // connect.html: the window in which a person answers other people's apps (src/connect/page.ts).
    rolldownOptions: { input: { index: 'index.html', connect: 'connect.html' } },
  },
  define: {
    'process.env': {},
    global: 'globalThis',
    // Bake bootstrap relay multiaddresses into the build.
    // Format: JSON array of multiaddr strings with /p2p/<peerId> suffix, e.g.:
    //   __BOOTSTRAP_ADDRS__: JSON.stringify([
    //     '/dns4/relay1.example.com/tcp/443/wss/http-path/relay-ws/p2p/<peerId1>',
    //     '/dns4/relay2.example.com/tcp/443/wss/http-path/relay-ws/p2p/<peerId2>',
    //   ])
    // The localStorage key 'neuronchain_bootstrap' always takes priority over this list.
    // LOCAL_ONLY=1 omits the neuronweb.org bootstrap so a local dev stack is fully
    // isolated (no production/stale state leaks in). Clients still find the local
    // relay via /relay-info.
    // Current default relays: the two cloudify.ro dev super-nodes (archive + attester
    // each — docs/CLOUD.md), wss/https behind Caddy, so https pages reach them too.
    // A raw-IP `/ip4/…/ws` entry (BOOTSTRAP_ADDRS) is reachable from http pages only.
    __BOOTSTRAP_ADDRS__: JSON.stringify(BOOTSTRAP_ADDRS),
    // k: trusted personhood attesters an open needs — the client's CONSENSUS
    // quorum (D0). 1 for an isolated LOCAL_ONLY dev stack (single local relay),
    // 2 in production (two super-nodes).
    // Override with REQUIRED_ATTESTERS=<n>. A build never goes below 2 — until
    // 2026-10-17 `LOCAL_ONLY=1 npm run build` shipped a single-attester client,
    // the same unguarded-env shape as STORAGE_TIMING (SCREENING.md §14).
    __REQUIRED_ATTESTERS__: JSON.stringify(requiredAttesters(command === 'serve')),
    // ⚠ DEV SERVER ONLY, REMOVE BEFORE PRODUCTION — the LOCAL_ONLY relay's
    // attester key, trusted beside the baked set (src/ledger/engine/types.ts →
    // DEV_ATTESTERS). `[]` in every build (the throw above).
    __DEV_ATTESTERS__: JSON.stringify(devAttesters),
    // ⚠ DEV SERVER ONLY, REMOVE BEFORE PRODUCTION — `RECALL_AFTER_MS` shortens
    // D21's 360-day recall horizon for a LOCAL_ONLY stack (the relay plugin
    // passes the same env to the relay, server.ts). A consensus input: both
    // devices and the relay must agree — restart all after changing it. Any
    // build bakes undefined (= the decided 360 days).
    __RECALL_AFTER_MS__: command === 'serve' && process.env.LOCAL_ONLY && Number(process.env.RECALL_AFTER_MS) > 0
      ? String(Number(process.env.RECALL_AFTER_MS)) : 'undefined',
    // ⚠ DEV SERVER ONLY, REMOVE BEFORE PRODUCTION — `STORAGE_TIMING=fast`
    // compresses every storage duration by 120× (2-min tick, 12-min epoch,
    // 6-min lease) so the lease/repair/settlement cycle is testable in a sitting
    // instead of a day. Ratios are unchanged, so the rules under test are the
    // rules that ship. See provider-ledger.ts → StorageTimingProfile.
    //
    // `command === 'serve'` is the structural guard, the same one TEST_FACE and
    // the dev relay proxy use: any build bakes 'normal' whatever the env says.
    // Until 2026-09-23 this read the env var unguarded, so
    // `STORAGE_TIMING=fast npm run build` shipped a 6-minute lease.
    //
    // It is a CONSENSUS input (settlement periods), so every client must agree —
    // restart the dev server for BOTH devices after changing it, wipe first
    // (period numbering changes), and check the badge on the Storage tab.
    __STORAGE_TIMING__: JSON.stringify(command === 'serve' ? (process.env.STORAGE_TIMING || 'normal') : 'normal'),
    // ⚠ DEV SERVER ONLY, REMOVE BEFORE PRODUCTION — `TEST_FACE=1` lets a
    // browser profile set `localStorage.neuron_test_face` and create accounts
    // from a SYNTHETIC face descriptor, with no camera and no liveness check.
    // It exists because account creation otherwise needs a human per account,
    // and specs that need three accounts needed three enrolments.
    //
    // `command === 'serve'` is the structural guard, the same one the dev relay
    // proxy uses: any build bakes `false`, so every branch in test-face.ts and
    // the synthetic-face guards in face-verify.ts are dead-code eliminated. Verify with
    // `grep -r neuron_test_face dist/` — it must find nothing.
    __TEST_FACE__: JSON.stringify(command === 'serve' && process.env.TEST_FACE === '1'),
  },
  resolve: {
    alias: {
      // Node.js Buffer polyfill for libp2p dependencies
      buffer: 'buffer/',
      // As the examples/ would import the package (npm run build:lib) outside this repository.
      'neuron-web/api': fileURLToPath(new URL('src/lib/api.ts', import.meta.url)),
      'neuron-web/connect': fileURLToPath(new URL('src/lib/connect.ts', import.meta.url)),
    },
  },
  optimizeDeps: {
    include: [
      '@tensorflow/tfjs',
      '@vladmandic/face-api',
      'libp2p',
      '@libp2p/websockets',
      '@libp2p/webrtc',
      '@libp2p/circuit-relay-v2',
      '@chainsafe/libp2p-gossipsub',
      '@libp2p/kad-dht',
      '@chainsafe/libp2p-noise',
      '@libp2p/yamux',
      '@libp2p/identify',
      '@libp2p/ping',
      '@libp2p/bootstrap',
      '@sinclair/smoke',
      'idb',
      'multiformats',
      '@multiformats/multiaddr-matcher',
      '@multiformats/multiaddr',
      '@libp2p/peer-id',
      '@libp2p/utils',
      'buffer',
    ],
  },
}
});
