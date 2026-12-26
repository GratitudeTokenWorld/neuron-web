/**
 * Smoke Hub: the `/smoke-hub` WebSocket signalling relay for the smoke-store
 * CDN (src/network/smoke-store). Attached to the HTTP server's upgrade event;
 * every other upgrade path is refused.
 *
 * An address is a key the client mints per connection (src/network/smoke/hubs.ts
 * → RelayHub). Each socket gets a fresh nonce; a register is accepted only
 * signed by the address's own key over THAT nonce (smoke/hub-register.ts), so
 * nobody can squat or take over an address they hold no key for — before its
 * owner registers, while it is live, or after it leaves — and a register seen
 * on the wire proves nothing on another socket. Then:
 *   - FIRST HOLDER WINS. An address held by a live socket is refused to any
 *     other socket (closed with REFUSED_ADDRESS_IN_USE) — the key holder's own
 *     second connection included.
 *   - A socket's close removes the entry ONLY if it still points at that
 *     socket — otherwise the loser of a race deleted the winner's entry.
 *   - The map is bounded by live sockets (each entry is removed on its own
 *     socket's close), and an address is length-capped.
 */

import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { randomBytes } from 'crypto';
import { verifyHubRegister } from '../src/network/smoke/hub-register.js';

/** An honest address is a 66-char compressed P-256 key; anything far longer is refused. */
export const MAX_SMOKE_ADDRESS_LEN = 128;
/** Close code for a register refused because the address is held (4000–4999: application). */
export const REFUSED_ADDRESS_IN_USE = 4409;
/** Close code for a register not signed by its address's key over this socket's nonce. */
export const REFUSED_UNPROVEN_ADDRESS = 4401;

/**
 * address → socket. Pure bookkeeping, separated so the ownership rules are
 * testable without a socket (smoke-hub.test.ts drives both).
 */
export class SmokeHubRegistry<S extends object = WebSocket> {
  readonly #peers = new Map<string, S>();

  constructor(private readonly isLive: (s: S) => boolean) {}

  get size() { return this.#peers.size; }
  get(address: string) { return this.#peers.get(address); }

  /** true = `socket` now holds `address`. false = another live socket does. */
  register(address: string, socket: S): boolean {
    if (address.length === 0 || address.length > MAX_SMOKE_ADDRESS_LEN) return false;
    const holder = this.#peers.get(address);
    if (holder && holder !== socket && this.isLive(holder)) return false;
    this.#peers.set(address, socket);
    return true;
  }

  /** Remove `address` only if `socket` is still its holder. */
  unregister(address: string, socket: S): boolean {
    if (this.#peers.get(address) !== socket) return false;
    this.#peers.delete(address);
    return true;
  }
}

/**
 * `otherUpgrade`: the relay's other WebSocket endpoints (the D14 judge); it
 * returns true when it took the socket. Anything nobody claims is destroyed.
 */
export function attachSmokeHub(
  httpServer: Server,
  otherUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean = () => false,
) {
  // 16 MiB: above a JSON-wrapped 8 MiB stream chunk (~11 MiB), far below ws's 100 MiB default.
  const smokeHubWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const registry = new SmokeHubRegistry<WebSocket>(ws => ws.readyState === 1);

  smokeHubWss.on('connection', (ws) => {
    // Without a listener one oversized or malformed message from anyone ends the whole relay; ws closes the socket itself.
    ws.on('error', (e) => console.warn(`[SmokeHub] Socket error: ${e.message}`));
    let address: string | null = null;
    // This socket's challenge: single-use, since only the first register counts.
    const nonce = randomBytes(16).toString('hex');
    ws.send(JSON.stringify({ type: 'challenge', nonce }));
    const keepAlive = setInterval(() => { if (ws.readyState === 1) ws.ping(); }, 15_000);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: unknown; address?: unknown; signature?: unknown; to?: unknown };
        if (!address && msg.type === 'register') {
          if (typeof msg.address !== 'string' || typeof msg.signature !== 'string'
            || !verifyHubRegister(msg.address, nonce, msg.signature)) {
            console.warn('[SmokeHub] Refused register: address not proven by its key');
            ws.close(REFUSED_UNPROVEN_ADDRESS, 'address not proven');
            return;
          }
          if (!registry.register(msg.address, ws)) {
            // Closed rather than left unregistered: a socket that cannot
            // register can only ever be a sink.
            console.warn(`[SmokeHub] Refused register for ${msg.address.slice(0, 8)}... (address in use or invalid)`);
            ws.close(REFUSED_ADDRESS_IN_USE, 'address in use');
            return;
          }
          address = msg.address;
          console.log(`[SmokeHub] Peer registered: ${address.slice(0, 8)}...`);
          return;
        }
        if (address && typeof msg.to === 'string') {
          const target = registry.get(msg.to);
          if (target && target.readyState === 1) target.send(JSON.stringify({ ...msg, from: address }));
        }
      } catch { /* ignore malformed */ }
    });
    ws.on('close', () => {
      clearInterval(keepAlive);
      if (address && registry.unregister(address, ws)) {
        console.log(`[SmokeHub] Peer disconnected: ${address.slice(0, 8)}...`);
      }
      address = null;
    });
  });

  httpServer.on('upgrade', (req, socket, head) => {
    if (req.url === '/smoke-hub') {
      smokeHubWss.handleUpgrade(req, socket, head, (ws) => { smokeHubWss.emit('connection', ws, req); });
    } else if (!otherUpgrade(req, socket, head)) {
      socket.destroy();
    }
  });
}
