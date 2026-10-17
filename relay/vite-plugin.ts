/**
 * Vite plugin: starts the libp2p relay server (relay/server.ts) as a
 * child process alongside the Vite dev server, then stops it on close.
 *
 * In production, run the relay separately: `npm run relay`
 * (pm2 config: relay/ecosystem.config.cjs).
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
    // Run the (TypeScript) relay/attester through the tsx loader so it can import
    // the engine's attestation code directly.
    relayProcess = spawn(process.execPath, ['--import', 'tsx', relayPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PORT: '9090',
        // LOCAL_ONLY=1 → don't dial any peer relay (isolated local stack).
        // Otherwise PEER_RELAYS env wins, falling back to the three cloudify dev
        // super-nodes (keep in sync with __BOOTSTRAP_ADDRS__ in vite.config.ts).
        PEER_RELAYS: process.env.LOCAL_ONLY ? '' : (process.env.PEER_RELAYS
          || '/ip4/80.97.27.224/tcp/9091/p2p/12D3KooWQdg5zSBAJrUmxVReJ4WkhRjCw7LQudL3PosBH7R21dUh,'
           + '/ip4/80.97.27.112/tcp/9091/p2p/12D3KooWBmGKkfC9C9fGLhdCn7uSVGMcfD2urSpnULbWe7vuVymU,'
           + '/ip4/81.181.166.215/tcp/9091/p2p/12D3KooWSibFRXUPy3nGmisaBsPhz21enj572wcR5bguLs8ceRzh'),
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
        const proxyReq = createServer().listen(); // dummy - use http.get instead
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

      // Forward the /log-reload debug beacon to the relay best-effort. Handled
      // here instead of via server.proxy so that a relay which hasn't bound port
      // 9092 yet (startup race) doesn't spam the Vite console with ECONNREFUSED —
      // we just swallow the error and 204. The client fetch is already fire-and-forget.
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
