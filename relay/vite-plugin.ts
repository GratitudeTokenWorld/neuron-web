/**
 * Vite plugin: runs relay/server.ts as a child of the dev server, restarting it
 * on exit. A relay/ edit needs a dev-server restart to take effect. Production:
 * `npm run relay` (pm2: relay/ecosystem.config.cjs).
 */

import type { Plugin, ViteDevServer } from 'vite';
import { spawn, ChildProcess } from 'child_process';
import { createServer } from 'http';
import { join } from 'path';

export function libp2pRelay(): Plugin {
  let relayProcess: ChildProcess | null = null;
  let stopping = false;

  function startRelay(relayPath: string) {
    if (stopping) return;
    // Through tsx, so the relay can import the engine's TypeScript directly.
    relayProcess = spawn(process.execPath, ['--import', 'tsx', relayPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PORT: '9090',
        // LOCAL_ONLY=1 → no peer relays. Else PEER_RELAYS, falling back to the
        // cloudify relays (deleted 2026-09-23; a rebuild changes these IPs — CLOUD.md).
        // Keep in sync with __BOOTSTRAP_ADDRS__ in vite.config.ts.
        PEER_RELAYS: process.env.LOCAL_ONLY ? '' : (process.env.PEER_RELAYS
          || '/ip4/81.181.166.215/tcp/9091/p2p/12D3KooWA72kZDiP46qWmggSmwbm4PSFcou36uGzRPkyRePgg8dn,'
           + '/ip4/80.97.27.220/tcp/9091/p2p/12D3KooWF1y2FfHpkhs4samCdtWFV2RfiZjvAuJ4oV3pUvkwUPbC,'
           + '/ip4/80.97.27.187/tcp/9091/p2p/12D3KooWKE1LeYgrwDq2FtNuAcdVRH3QyoNsquE2BCntKpgk1tZV'),
      },
    });

    relayProcess.stdout?.on('data', (d: Buffer) => {
      process.stdout.write(`\x1b[36m[relay]\x1b[0m ${d.toString()}`);
    });
    relayProcess.stderr?.on('data', (d: Buffer) => {
      process.stderr.write(`\x1b[31m[relay]\x1b[0m ${d.toString()}`);
    });
    relayProcess.on('exit', (code) => {
      relayProcess = null;
      if (stopping) return;
      console.warn(`\x1b[31m[libp2p-relay]\x1b[0m Relay exited (code ${code}) — restarting in 2s`);
      setTimeout(() => startRelay(relayPath), 2_000);
    });
  }

  return {
    name: 'libp2p-relay',

    configureServer(server: ViteDevServer) {
      const relayPath = join(process.cwd(), 'relay', 'server.ts');
      stopping = false;
      startRelay(relayPath);

      // Proxy /relay-info to the relay's info HTTP endpoint (port 9092)
      server.middlewares.use('/relay-info', (_req, res) => {
        const proxyReq = createServer().listen(); // leftover no-op; the proxy is the get() below
        proxyReq.close();
        import('http').then(({ get }) => {
          get('http://localhost:9092/relay-info', (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
            proxyRes.pipe(res);
          }).on('error', () => {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Relay not ready yet' }));
          });
        });
      });

      // Forward the /log-reload beacon best-effort; not server.proxy, so a relay
      // that has not bound 9092 yet does not spam ECONNREFUSED — always 204.
      server.middlewares.use('/log-reload', (req, res) => {
        if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
        import('http').then(({ request }) => {
          const fwd = request(
            { host: 'localhost', port: 9092, path: '/log-reload', method: 'POST', headers: req.headers },
            (proxyRes) => { proxyRes.resume(); res.writeHead(204); res.end(); },
          );
          fwd.on('error', () => { res.writeHead(204); res.end(); });
          req.pipe(fwd);
        });
      });

      console.log('  libp2p relay: starting on port 9090');

      server.httpServer?.on('close', () => {
        stopping = true;
        if (relayProcess) {
          relayProcess.kill('SIGTERM');
          relayProcess = null;
        }
      });
    },
  };
}
