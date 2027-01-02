import './test-data-dir.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer } from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { readFileSync } from 'node:fs';
import { noteReached } from './day-over.js';
import { createRelayHttpServer, listenOrExit, openDoor, shutDoor } from './http.js';

vi.mock('./config.js', async (original) => ({ ...(await original<typeof import('./config.js')>()), PEER_RELAYS: ['/ip4/198.51.100.9/tcp/9091/p2p/x'] }));
vi.mock('./day-over.js', async (original) => ({ ...(await original<typeof import('./day-over.js')>()), noteReached: vi.fn() }));

const servers: Server[] = [];
const make = () => { const s = createServer(); servers.push(s); return s; };
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(s => new Promise(r => s.listening ? s.close(r) : r(undefined))));
});

describe('listenOrExit — an HTTP bind failure is fatal and says why', () => {
  it('on EADDRINUSE logs a FATAL line naming the port and the likely cause, then exits 1', async () => {
    const holder = make();
    await new Promise<void>(r => holder.listen(0, r));
    const port = (holder.address() as AddressInfo).port;

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exited = new Promise<number>(resolve => {
      // Without the handler this 'error' event is unhandled and kills the test process.
      listenOrExit(make(), port, () => { throw new Error('must not report listening'); }, resolve);
    });
    expect(await exited).toBe(1);
    const line = String(err.mock.calls[0]?.[0] ?? '');
    expect(line).toContain('FATAL');
    expect(line).toContain(`port ${port}`);
    expect(line).toContain('EADDRINUSE');
    expect(line).toMatch(/another relay instance/);
  });

  it('on success calls onListening and never exits', async () => {
    const exit = vi.fn();
    const s = make();
    await new Promise<void>(r => listenOrExit(s, 0, r, exit));
    expect(s.listening).toBe(true);
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('the port is held while nobody is answered (before the stores are read, and while they are written at the end)', () => {
  it('hangs up when shut, answers when open, hangs up again, and no second relay gets the port meanwhile', async () => {
    const s = make();
    shutDoor(s);
    await new Promise<void>(r => listenOrExit(s, 0, r, () => {}));
    const port = (s.address() as AddressInfo).port;
    const ask = () => fetch(`http://127.0.0.1:${port}/nothing`).then(async r => { await r.arrayBuffer(); return r.status; }, () => 'hung up');
    expect(await ask()).toBe('hung up');
    createRelayHttpServer({} as Parameters<typeof createRelayHttpServer>[0], s);
    expect(await ask()).toBe('hung up');
    openDoor(s);
    expect(await ask()).toBe(404);
    shutDoor(s);   // also ends the connection `fetch` keeps for its next request
    expect(await ask()).toBe('hung up');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await new Promise(r => listenOrExit(make(), port, () => r('took it'), r))).toBe(1);
  });
});

describe('a browser may post to every relay, not only the one its page came from', () => {
  // From the code: a new route that is left off the list is caught here, where an app sees only "failed to fetch".
  const routes = [...readFileSync(new URL('./http.ts', import.meta.url), 'utf8').matchAll(/req\.method === 'POST' && req\.url(?:\?\.startsWith\(| === )'(\/[a-z-]+)'/g)].map(m => m[1]!)
    .filter(r => r !== '/log-reload');   // the page's own relay only
  it('asks first, and each route says yes', async () => {
    const s = createRelayHttpServer({} as Parameters<typeof createRelayHttpServer>[0]);
    servers.push(s);
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`, no: string[] = [];
    expect(routes).toEqual(expect.arrayContaining(['/vote', '/link', '/label', '/own-', '/recovery-share']));
    for (const r of routes) {
      const pre = await fetch(`${base}${r}`, { method: 'OPTIONS' });
      await pre.arrayBuffer();
      if (pre.status !== 204 || !/Content-Type/.test(pre.headers.get('access-control-allow-headers') ?? '')) no.push(r);
    }
    expect(no).toEqual([]);
  });
});

describe('who shows that this relay can be reached (day-over.ts)', () => {
  it('an app, whatever it asks; not another relay', async () => {
    const s = createRelayHttpServer({} as Parameters<typeof createRelayHttpServer>[0]), noted = vi.mocked(noteReached);
    servers.push(s);
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
    const from = async (ip?: string, path = '/none') => {
      noted.mockClear();
      await (await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}${path}`, { headers: ip ? { 'x-forwarded-for': ip } : {} })).arrayBuffer();
      return noted.mock.calls.length;
    };
    expect([await from('203.0.113.5'), await from('203.0.113.5', '/check-result'), await from('198.51.100.9'), await from()]).toEqual([1, 1, 0, 1]);
  });
});
