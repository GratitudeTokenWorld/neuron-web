import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createServer } from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { generateKeyPair, type KeyPair } from '../src/engine/core/keys.js';
import { signHubRegister } from '../src/network/smoke/hub-register.js';
import {
  attachSmokeHub, SmokeHubRegistry, MAX_SMOKE_ADDRESS_LEN, REFUSED_ADDRESS_IN_USE, REFUSED_UNPROVEN_ADDRESS,
} from './smoke-hub.js';

describe('SmokeHubRegistry — who holds an address', () => {
  const live = new Set<object>();
  const reg = () => new SmokeHubRegistry<object>(s => live.has(s));

  it('first live holder wins: a second socket cannot take the address over', () => {
    const r = reg(); const a = {}; const b = {};
    live.add(a); live.add(b);
    expect(r.register('addr', a)).toBe(true);
    expect(r.register('addr', b)).toBe(false);
    expect(r.get('addr')).toBe(a);
  });

  it("a non-holder's unregister does not remove the holder's entry", () => {
    const r = reg(); const a = {}; const b = {};
    live.add(a); live.add(b);
    r.register('addr', a);
    expect(r.unregister('addr', b)).toBe(false);
    expect(r.get('addr')).toBe(a);
    expect(r.unregister('addr', a)).toBe(true);
    expect(r.size).toBe(0);
  });

  it('a dead holder (closing, close event not yet fired) can be replaced, and its late close leaves the new entry', () => {
    const r = reg(); const a = {}; const b = {};
    live.add(b);                         // a is NOT live
    r.register('addr', a);
    expect(r.register('addr', b)).toBe(true);
    expect(r.unregister('addr', a)).toBe(false);
    expect(r.get('addr')).toBe(b);
  });

  it('refuses an empty or oversized address', () => {
    const r = reg(); const a = {}; live.add(a);
    expect(r.register('', a)).toBe(false);
    expect(r.register('x'.repeat(MAX_SMOKE_ADDRESS_LEN + 1), a)).toBe(false);
    expect(r.size).toBe(0);
  });
});

describe('/smoke-hub over real sockets', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = createServer((_req, res) => { res.writeHead(404); res.end(); });
    attachSmokeHub(server);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/smoke-hub`;
  });
  afterAll(async () => { await new Promise(r => server.close(r)); });

  interface Conn { ws: WebSocket; nonce: string; closed: Promise<number> }
  /** A socket and the hub's challenge for it ('' if none arrives). */
  const open = async (): Promise<Conn> => {
    const ws = new WebSocket(url);
    const closed = new Promise<number>(r => ws.once('close', code => r(code)));
    const nonce = new Promise<string>(resolve => {
      const t = setTimeout(() => resolve(''), 300);
      ws.once('message', d => { clearTimeout(t); resolve(String((JSON.parse(d.toString()) as { nonce?: unknown }).nonce ?? '')); });
    });
    await new Promise<void>((r, j) => { ws.once('open', () => r()); ws.once('error', j); });
    return { ws, nonce: await nonce, closed };
  };
  /** Register as `kp`'s address, proving it over this socket's challenge. */
  const register = (c: Conn, kp: KeyPair = generateKeyPair()) => {
    c.ws.send(JSON.stringify({ type: 'register', address: kp.pub, signature: signHubRegister(c.nonce, kp.priv) }));
    return kp;
  };
  const nextMessage = (ws: WebSocket, ms = 300) => new Promise<unknown>(resolve => {
    const t = setTimeout(() => resolve(undefined), ms);
    ws.once('message', d => { clearTimeout(t); resolve(JSON.parse(d.toString())); });
  });
  const settle = () => new Promise(r => setTimeout(r, 50));
  const stillOpen = (c: Conn) => Promise.race([c.closed.then(() => false), settle().then(() => true)]);

  it('a register without proof — the old unsigned shape — is closed', async () => {
    const c = await open();
    c.ws.send(JSON.stringify({ type: 'register', address: generateKeyPair().pub }));
    expect(await c.closed).toBe(REFUSED_UNPROVEN_ADDRESS);
  });

  it("a squatter cannot take another node's address: a signature by any other key is refused", async () => {
    const owner = generateKeyPair();
    const squatter = generateKeyPair();
    const c = await open();
    c.ws.send(JSON.stringify({ type: 'register', address: owner.pub, signature: signHubRegister(c.nonce, squatter.priv) }));
    expect(await c.closed).toBe(REFUSED_UNPROVEN_ADDRESS);
  });

  it("a register captured from another socket is refused (it signs that socket's nonce)", async () => {
    const victim = await open();
    const kp = generateKeyPair();
    const captured = { type: 'register', address: kp.pub, signature: signHubRegister(victim.nonce, kp.priv) };
    const thief = await open();
    thief.ws.send(JSON.stringify(captured));
    expect(await thief.closed).toBe(REFUSED_UNPROVEN_ADDRESS);
    victim.ws.close();
  });

  it('a proven register holds the address; signalling reaches it from the sender\'s proven address', async () => {
    const owner = await open(); const sender = await open();
    const ownerKp = register(owner); const senderKp = register(sender); await settle();
    expect(await stillOpen(owner)).toBe(true);
    const got = nextMessage(owner.ws);
    sender.ws.send(JSON.stringify({ to: ownerKp.pub, data: 'offer' }));
    expect(await got).toMatchObject({ to: ownerKp.pub, from: senderKp.pub, data: 'offer' });
    owner.ws.close(); sender.ws.close();
  });

  it('first holder wins: the same key on a second live socket is refused, and its close leaves the owner', async () => {
    const first = await open(); const second = await open(); const sender = await open();
    const kp = register(first); await settle();
    register(second, kp);
    expect(await second.closed).toBe(REFUSED_ADDRESS_IN_USE);
    await settle();
    register(sender); await settle();
    const got = nextMessage(first.ws);
    sender.ws.send(JSON.stringify({ to: kp.pub, data: 'still-here' }));
    expect(await got).toMatchObject({ data: 'still-here' });
    first.ws.close(); sender.ws.close();
  });

  it('once the owner leaves, the address is free to its key holder again — and to nobody else', async () => {
    const first = await open();
    const kp = register(first); await settle();
    first.ws.close(); await first.closed; await settle();

    const squatter = await open();
    squatter.ws.send(JSON.stringify({ type: 'register', address: kp.pub, signature: signHubRegister(squatter.nonce, generateKeyPair().priv) }));
    expect(await squatter.closed).toBe(REFUSED_UNPROVEN_ADDRESS);

    const back = await open(); const sender = await open();
    register(back, kp); register(sender); await settle();
    expect(await stillOpen(back)).toBe(true);
    const got = nextMessage(back.ws);
    sender.ws.send(JSON.stringify({ to: kp.pub, data: 'hi' }));
    expect(await got).toMatchObject({ data: 'hi' });
    back.ws.close(); sender.ws.close();
  });

  it('an oversized or malformed message from a stranger closes that socket and nothing else', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bystander = await open(); register(bystander); await settle();
    const big = await open(); big.ws.on('error', () => {});
    big.ws.send(new Uint8Array(17 * 1024 * 1024));   // the hub's limit is 16 MiB
    await big.closed;
    const bad = await open(); bad.ws.on('error', () => {});
    (bad.ws as unknown as { _socket: { write(b: Uint8Array): void } })._socket.write(Uint8Array.of(0xff, 0xff));   // reserved bits and opcode
    await bad.closed;
    // Without the relay's own 'error' listener this is an uncaught exception, which fails the run.
    expect(warn.mock.calls.filter(a => String(a[0]).includes('Socket error')).length).toBe(2);
    expect(await stillOpen(bystander)).toBe(true);
    bystander.ws.close(); warn.mockRestore();
  });
});
