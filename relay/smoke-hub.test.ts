import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createServer } from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { attachSmokeHub, SmokeHubRegistry, MAX_SMOKE_ADDRESS_LEN, REFUSED_ADDRESS_IN_USE } from './smoke-hub.js';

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

  const open = async () => {
    const ws = new WebSocket(url);
    await new Promise<void>((r, j) => { ws.once('open', () => r()); ws.once('error', j); });
    return ws;
  };
  const register = (ws: WebSocket, address: string) => ws.send(JSON.stringify({ type: 'register', address }));
  const nextMessage = (ws: WebSocket, ms = 300) => new Promise<unknown>(resolve => {
    const t = setTimeout(() => resolve(undefined), ms);
    ws.once('message', d => { clearTimeout(t); resolve(JSON.parse(d.toString())); });
  });
  const settle = () => new Promise(r => setTimeout(r, 50));

  it('a hijacker registering a held address is closed, and signalling still reaches the real owner', async () => {
    const owner = await open(); const hijacker = await open(); const sender = await open();
    register(owner, 'victim-addr'); await settle();
    const closed = new Promise<number>(r => hijacker.once('close', code => r(code)));
    register(hijacker, 'victim-addr');
    expect(await closed).toBe(REFUSED_ADDRESS_IN_USE);

    register(sender, 'sender-addr'); await settle();
    const got = nextMessage(owner);
    sender.send(JSON.stringify({ to: 'victim-addr', data: 'offer' }));
    expect(await got).toMatchObject({ to: 'victim-addr', from: 'sender-addr', data: 'offer' });
    owner.close(); sender.close();
  });

  it("the refused socket's close does not delete the owner's entry (it used to)", async () => {
    const owner = await open(); const other = await open(); const sender = await open();
    register(owner, 'kept-addr'); await settle();
    const closed = new Promise(r => other.once('close', r));
    register(other, 'kept-addr');
    await closed; await settle();

    register(sender, 'sender-2'); await settle();
    const got = nextMessage(owner);
    sender.send(JSON.stringify({ to: 'kept-addr', data: 'still-here' }));
    expect(await got).toMatchObject({ data: 'still-here' });
    owner.close(); sender.close();
  });

  it('once the owner disconnects the address is released and can be registered again', async () => {
    const first = await open();
    register(first, 'reused'); await settle();
    const gone = new Promise(r => first.once('close', r));
    first.close(); await gone; await settle();

    const second = await open(); const sender = await open();
    let refused = false;
    second.once('close', () => { refused = true; });
    register(second, 'reused'); register(sender, 'sender-3'); await settle();
    expect(refused).toBe(false);
    const got = nextMessage(second);
    sender.send(JSON.stringify({ to: 'reused', data: 'hi' }));
    expect(await got).toMatchObject({ data: 'hi' });
    second.close(); sender.close();
  });
});
