/** Real sockets on 127.0.0.1, where all come from one address, as all do behind the relay's TLS proxy. */
import { afterEach, describe, expect, it } from 'vitest';
import { connect, type Socket } from 'node:net';
import { createLibp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@libp2p/yamux';
import { RELAY_DOOR } from './door.js';
import { RELAY_MESH } from '../src/network/gossip-hub.js';

type Node = Awaited<ReturnType<typeof createLibp2p>>;
const nodes: Node[] = [], silent: Socket[] = [];
afterEach(async () => { for (const s of silent.splice(0)) s.destroy(); await Promise.all(nodes.splice(0).map(n => n.stop())); });
async function node(listen: string[], connectionManager = {}): Promise<Node> {
  const n = await createLibp2p({ transports: [webSockets()], connectionEncrypters: [noise()], streamMuxers: [yamux()], addresses: { listen },
    connectionManager, connectionGater: { denyDialMultiaddr: () => false } } as Parameters<typeof createLibp2p>[0]);
  nodes.push(n);
  return n;
}
/** Opens `n` WebSockets that never say another word. */
async function occupy(relay: Node, n: number): Promise<void> {
  const port = Number(/tcp\/(\d+)/.exec(relay.getMultiaddrs()[0]!.toString())![1]);
  await Promise.all(Array.from({ length: n }, () => new Promise<void>((ok) => {
    const s = connect(port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    silent.push(s);
    s.once('data', () => ok()); s.on('error', () => ok()); s.once('close', () => ok());
  })));
}

describe('what one address can hold open', () => {
  it('as many silent connections as the firewall leaves one address keep nobody out', async () => {
    const relay = await node(['/ip4/127.0.0.1/tcp/0/ws'], RELAY_DOOR);
    await occupy(relay, 128);
    const joined = await Promise.all(Array.from({ length: 10 }, async () => (await node([])).dial(relay.getMultiaddrs()[0]!).then(() => true, () => false)));
    expect(joined).toEqual(Array(10).fill(true));
  }, 30_000);

  it('and with libp2p\'s own limits ten do (the test can fail)', async () => {
    const relay = await node(['/ip4/127.0.0.1/tcp/0/ws']);
    await occupy(relay, 10);
    expect(await (await node([])).dial(relay.getMultiaddrs()[0]!).then(() => true, () => false)).toBe(false);
  }, 30_000);

  it('every connection the relay takes fits in its mesh', () => {
    expect(RELAY_MESH.D).toBeGreaterThanOrEqual(RELAY_DOOR.maxConnections);
  });
});
