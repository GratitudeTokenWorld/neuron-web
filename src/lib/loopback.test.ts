// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NeuronChainAPI, NeuronError } from '../api/neuronchain-api';
import { API_CALLS, API_NOT_OFFERED, serveLoopback, type Loopback } from './loopback';
import type { AppNode } from './node';

const dir = mkdtempSync(join(tmpdir(), 'neuron-loopback-'));
const listeners = new Map<string, (d: unknown) => void>();
let sent: unknown[] = [], unsubscribed = 0;
const api = {
  recallAfterMs: 5,
  getAccount: (pub: string) => ({ pub, known: true, balance: 7n }),
  send: async (o: { amount: number }) => { sent.push(o); if (o.amount > 100) throw new NeuronError('INSUFFICIENT_BALANCE', 'too much', 9); return { hash: 'h' }; },
  publishFile: async (data: Uint8Array, o: unknown) => ({ size: data.length, first: data[0], isBytes: data instanceof Uint8Array, o }),
  readFile: async () => ({ data: new Uint8Array([1, 2, 255]) }),
  openFile: async (cid: string, o: { owner?: string }) => {
    if (cid === 'none') throw new NeuronError('NOT_FOUND', 'nobody');
    return { stream: new Response(`bytes of ${cid} for ${o.owner}`).body!, mimeType: 'text/html\r\nX-Evil: 1', size: 3, visibility: 'public', name: 'ü' };
  },
  getBlock: (x: { $base64?: unknown }) => ({ meta: { $base64: 'AP8=', name: 'x' }, asked: x, isText: typeof x.$base64 === 'string' }),
  getStats: () => { throw new Error('broken'); },
  on: (event: string, fn: (d: unknown) => void) => { listeners.set(event, fn); return () => { unsubscribed++; }; },
};
const node = { api, pub: 'me', code: '12', joined: () => false, joinRequest: (l: string) => `req ${l}`, join: async () => {}, stop: async () => {} } as unknown as AppNode;

let door: Loopback;
beforeAll(async () => { door = await serveLoopback(node, { dataDir: dir }); });
afterAll(async () => { await door.close(); rmSync(dir, { recursive: true, force: true }); });

const call = async (name: string, args: unknown = [], headers: Record<string, string> = {}) => {
  const r = await fetch(`${door.url}/v1/${name}`, { method: 'POST', body: JSON.stringify(args), headers: { Authorization: `Bearer ${door.token}`, ...headers } });
  return { status: r.status, ...(await r.json() as { result?: unknown; error?: { code: string; retryAfterMs?: number } }) };
};
/** fetch sets Host itself. */
const raw = (headers: Record<string, string>) => new Promise<number>((ok, no) => {
  const r = request(`${door.url}/v1/getAccount`, { method: 'POST', headers: { Authorization: `Bearer ${door.token}`, ...headers } }, res => { res.resume(); ok(res.statusCode!); });
  r.once('error', no);
  r.end('["a"]');
});

describe('the API for programs in other languages', () => {
  it('calls a method, reads a value, and gives bytes and large numbers as text', async () => {
    expect((await call('getAccount', ['a'])).result).toEqual({ pub: 'a', known: true, balance: '7' });
    expect((await call('recallAfterMs')).result).toBe(5);
    expect((await call('publishFile', [{ $base64: 'AP8=' }, { visibility: 'public' }])).result).toEqual({ size: 2, first: 0, isBytes: true, o: { visibility: 'public' } });
    expect((await call('readFile', ['x'])).result).toEqual({ data: { $base64: 'AQL/' } });
    expect((await call('joinRequest', ['shop'])).result).toBe('req shop');
    // What a stranger wrote never reads as bytes, and goes both ways unchanged.
    expect((await call('getBlock', [{ $$base64: 'AP8=' }])).result).toEqual({ meta: { $$base64: 'AP8=', name: 'x' }, asked: { $$base64: 'AP8=' }, isText: true });
    expect((await call('join', ['answer'])).result).toBe(null);
  });

  it('an error keeps its code and its wait; one nobody foresaw is INTERNAL', async () => {
    expect(await call('send', [{ amount: 101 }])).toEqual({ status: 400, error: { code: 'INSUFFICIENT_BALANCE', message: 'too much', retryAfterMs: 9 } });
    expect(await call('getStats')).toMatchObject({ status: 500, error: { code: 'INTERNAL' } });
    expect(await call('getAccount', { a: 1 })).toMatchObject({ status: 400, error: { code: 'INVALID_INPUT' } });
  });

  it('without the token, from a web page, or under another name, nothing is done', async () => {
    sent = [];
    for (const h of [{ Authorization: '' }, { Authorization: `Bearer ${'0'.repeat(64)}` }, { Authorization: door.token }]) expect((await call('send', [{ amount: 1 }], h)).status).toBe(401);
    expect(await raw({ Origin: 'https://evil.example' })).toBe(403);
    expect(await raw({ Origin: 'null' })).toBe(403);
    expect(await raw({ Origin: door.url })).toBe(403);
    expect(await raw({ Host: `evil.example:${new URL(door.url).port}` })).toBe(403);
    expect(await raw({ Host: '127.0.0.1' })).toBe(403);
    expect(await raw({})).toBe(200);
    expect(sent).toEqual([]);
  });

  it('only what is listed can be reached', async () => {
    for (const name of ['registerKey', 'start', 'stop', 'constructor', 'node', 'toString', '__proto__', 'hasOwnProperty', '']) expect((await call(name)).status, name).toBe(404);
  });

  it('every public method is offered, or left out with a reason', () => {
    const all = Object.getOwnPropertyNames(NeuronChainAPI.prototype).filter(n => !['constructor', 'readKeys', 'provider'].includes(n));
    expect([...API_CALLS, ...Object.keys(API_NOT_OFFERED)].sort()).toEqual(all.sort());
  });

  it('streams a file; what its publisher wrote cannot add a header', async () => {
    const r = await fetch(`${door.url}/v1/files/c1?owner=me`, { headers: { Authorization: `Bearer ${door.token}` } });
    expect(await r.text()).toBe('bytes of c1 for me');
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
    expect(r.headers.get('x-evil')).toBe(null);
    expect(decodeURIComponent(r.headers.get('x-file-name')!)).toBe('ü');
    expect((await fetch(`${door.url}/v1/files/none`, { headers: { Authorization: `Bearer ${door.token}` } })).status).toBe(400);
  });

  it('passes events on until the listener leaves', async () => {
    const stop = new AbortController();
    const r = await fetch(`${door.url}/v1/events`, { headers: { Authorization: `Bearer ${door.token}` }, signal: stop.signal });
    const reader = r.body!.getReader();
    listeners.get('auto:received')!({ from: 'a', to: 'me', amount: 3 });
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"event":"auto:received","data":{"from":"a","to":"me","amount":3}}\n');
    stop.abort();
    await expect.poll(() => unsubscribed).toBe(listeners.size);
  });

  it('the token is in a file of this user, new at each start and gone after the end', async () => {
    const other = mkdtempSync(join(tmpdir(), 'neuron-loopback-')), d = await serveLoopback(node, { dataDir: other });
    expect(JSON.parse(readFileSync(join(other, 'api.json'), 'utf8'))).toEqual({ url: d.url, token: d.token });
    expect(d.token).not.toBe(door.token);
    await d.close();
    expect(existsSync(join(other, 'api.json'))).toBe(false);
    rmSync(other, { recursive: true, force: true });
  });
});
