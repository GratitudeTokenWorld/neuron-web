/**
 * UDP forwarders between Windows and a mirrored WSL, which reach each other's UDP only on 127.0.0.1.
 * A browser needs neither to see: Chromium takes a 127.0.0.1 server, Firefox neither dials one nor accepts
 * an answer that says it was seen there. So: browser → LAN address (run.mts, delay here) → 127.0.0.1 →
 * LAN address again (a process beside the server) → server. Each side sees an ordinary address, as behind NAT.
 */
import { createSocket, type Socket } from 'node:dgram';

export const PORTS = 100;
/** Port ranges: what browsers are told, the loopback leg, the server itself. */
export const PUBLIC_PORT = 41_000; export const LOOP_PORT = 40_000; export const SERVER_PORT = 42_000;
const BUFFER = 4 * 1024 * 1024;

/** `listen`:from+i ⇄ `target`:to+i for every port, each way after `delayMs`; `target` sees `source`. */
export function forward(listen: string, from: number, target: string, to: number, source: string, delayMs = 0): void {
  const queue: { due: number; go: () => void }[] = []; let running = false;
  const run = () => {
    const now = performance.now(); let n = 0;
    while (n < queue.length && queue[n]!.due <= now) queue[n++]!.go();
    if (n) queue.splice(0, n);
    if (queue.length) setImmediate(run); else running = false;   // spins: Windows timers are 15 ms apart
  };
  const later = delayMs === 0 ? (go: () => void) => go()
    : (go: () => void) => { queue.push({ due: performance.now() + delayMs, go }); if (!running) { running = true; setImmediate(run); } };
  const open = (address: string, port: number) => {
    const s = createSocket('udp4'); s.on('error', (e) => { if (port) console.error('forward', e.message); });
    s.bind(port, address, () => { s.setRecvBufferSize(BUFFER); s.setSendBufferSize(BUFFER); }); return s;
  };
  for (let i = 0; i < PORTS; i++) {
    const front = open(listen, from + i); const clients = new Map<string, { back: Socket; used: number }>();
    front.on('message', (m, peer) => {
      const key = `${peer.address}:${peer.port}`; let c = clients.get(key);
      if (!c) {
        c = { back: open(source, 0), used: 0 }; clients.set(key, c);
        c.back.on('message', (r) => later(() => front.send(r, peer.port, peer.address)));
      }
      c.used = Date.now(); const { back } = c;
      later(() => back.send(m, to + i, target));
    });
    setInterval(() => { for (const [k, c] of clients) if (Date.now() - c.used > 60_000) { c.back.close(); clients.delete(k); } }, 30_000).unref();
  }
}

// Beside the server, and gone with it: node forward.mjs <LAN address>
if (process.argv[1]?.endsWith('forward.mjs')) {
  const parent = process.ppid; setInterval(() => { if (process.ppid !== parent) process.exit(); }, 100);
  forward('127.0.0.1', LOOP_PORT, process.argv[2]!, SERVER_PORT, process.argv[2]!);
}
