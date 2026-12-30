import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../public/sw.js?raw';

/** The page and the real public/sw.js, joined by hand. */
function browser() {
  const inWorker = new Map<string, (e: never) => void>(), inPage = new Set<(e: { data: unknown }) => void>();
  const client = { postMessage: (data: unknown) => { for (const h of inPage) h({ data }); } };
  const self = { addEventListener: (e: string, h: (e: never) => void) => { inWorker.set(e, h); }, skipWaiting() {}, clients: { claim: async () => {}, get: async () => client } };
  new Function('self', worker)(self);
  const container = {
    controller: { postMessage: (data: unknown) => { inWorker.get('message')!({ data, source: { id: 'page' } } as never); } },
    register: vi.fn(async () => {}), addEventListener: (e: string, h: never) => { if (e === 'message') inPage.add(h); },
  };
  const get = async (url: string, range?: string): Promise<Response | undefined> => {
    let answer: Promise<Response> | undefined;
    inWorker.get('fetch')!({ request: { url: `https://app${url}`, headers: new Headers(range ? { Range: range } : {}) }, respondWith: (p: Promise<Response>) => { answer = p; } } as never);
    return answer;
  };
  return { container, get };
}

const SIZE = 9 * 1024 * 1024, file = new Uint8Array(SIZE).map((_, i) => i % 251);
const store = { getChunkBytes: vi.fn(async (_cid: string, start: number, end: number) => file.slice(start, end + 1)) };
let b: ReturnType<typeof browser>, openStreamUrl: typeof import('./stream-sw.js')['openStreamUrl'];
beforeEach(async () => {
  b = browser();
  store.getChunkBytes.mockClear();
  vi.stubGlobal('navigator', { serviceWorker: b.container });
  vi.resetModules();
  ({ openStreamUrl } = await import('./stream-sw.js'));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('playing a large file from its address', () => {
  it('a range gives those bytes, asked of the store and nothing more', async () => {
    const { url } = await openStreamUrl(store, 'cid', { size: SIZE, mimeType: 'video/mp4' });
    const r = (await b.get(url, 'bytes=1000-1999'))!;
    expect([r.status, r.headers.get('Content-Range'), r.headers.get('Content-Type')]).toEqual([206, `bytes 1000-1999/${SIZE}`, 'video/mp4']);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(file.slice(1000, 2000));
    expect(store.getChunkBytes.mock.calls.map(c => c.slice(0, 3))).toEqual([['cid', 1000, 1999]]);
  });

  it('"the rest", which a player asks for first, is given in parts: a film would not fit in memory', async () => {
    const { url } = await openStreamUrl(store, 'cid', { size: SIZE, mimeType: 'video/mp4' });
    let at = 0, answers = 0;
    while (at < SIZE) {
      const n = (await (await b.get(url, `bytes=${at}-`))!.arrayBuffer()).byteLength;
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThanOrEqual(4 * 1024 * 1024);
      at += n; answers++;
    }
    expect([at, answers]).toEqual([SIZE, 3]);
  });

  it('a file cannot run as this app: its publisher\'s type counts only for sound and film, and the browser may not guess', async () => {
    for (const mimeType of ['text/html', 'image/svg+xml', 'video/mp4\r\nX: 1', 'video/', 'application/xhtml+xml']) {
      const { url } = await openStreamUrl(store, 'cid', { size: SIZE, mimeType });
      const r = (await b.get(url, 'bytes=0-9'))!;
      expect([r.headers.get('Content-Type'), r.headers.get('X-Content-Type-Options')], mimeType).toEqual(['application/octet-stream', 'nosniff']);
    }
  });

  it('closing one opening ends that one only', async () => {
    const o = { size: SIZE, mimeType: 'video/mp4' }, one = await openStreamUrl(store, 'cid', o), two = await openStreamUrl(store, 'cid', o);
    one.close(); one.close();
    expect(await b.get(one.url, 'bytes=0-9')).toBeUndefined();   // the worker does not know it: an ordinary 404 of the server
    expect((await b.get(two.url, 'bytes=0-9'))!.status).toBe(206);
  });

  it('bytes that do not come are an error of the player, not silence', async () => {
    const { url } = await openStreamUrl({ getChunkBytes: async () => undefined }, 'cid', { size: SIZE, mimeType: 'video/mp4' });
    expect((await b.get(url, 'bytes=0-9'))!.status).toBe(500);
  });

  it('a worker that failed to start is tried again', async () => {
    b.container.register.mockRejectedValueOnce(new Error('no'));
    const o = { size: SIZE, mimeType: 'video/mp4' };
    await expect(openStreamUrl(store, 'cid', o)).rejects.toThrow('no');
    expect((await openStreamUrl(store, 'cid', o)).url).toMatch(/^\/__nc_stream__\//);
  });
});
