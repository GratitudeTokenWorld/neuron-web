/**
 * Smoke Hub: the `/smoke-hub` WebSocket signalling relay for the smoke-store
 * CDN (src/network/smoke-store). Attached to the HTTP server's upgrade event;
 * every other upgrade path is refused.
 */

import type { Server } from 'http';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';

export function attachSmokeHub(httpServer: Server) {
  const smokeHubWss = new WebSocketServer({ noServer: true });
  const smokeHubPeers = new Map<string, WebSocket>();

  smokeHubWss.on('connection', (ws) => {
    let address: string | null = null;
    const keepAlive = setInterval(() => { if (ws.readyState === 1) ws.ping(); }, 15_000);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: unknown; address?: unknown; to?: unknown };
        if (!address && msg.type === 'register' && typeof msg.address === 'string') {
          address = msg.address;
          smokeHubPeers.set(address, ws);
          console.log(`[SmokeHub] Peer registered: ${address.slice(0, 8)}...`);
          return;
        }
        if (address && typeof msg.to === 'string' && smokeHubPeers.has(msg.to)) {
          const target = smokeHubPeers.get(msg.to)!;
          if (target.readyState === 1) target.send(JSON.stringify({ ...msg, from: address }));
        }
      } catch { /* ignore malformed */ }
    });
    ws.on('close', () => {
      clearInterval(keepAlive);
      if (address) { smokeHubPeers.delete(address); console.log(`[SmokeHub] Peer disconnected: ${address.slice(0, 8)}...`); address = null; }
    });
  });

  httpServer.on('upgrade', (req, socket, head) => {
    if (req.url === '/smoke-hub') {
      smokeHubWss.handleUpgrade(req, socket, head, (ws) => { smokeHubWss.emit('connection', ws, req); });
    } else {
      socket.destroy();
    }
  });
}
