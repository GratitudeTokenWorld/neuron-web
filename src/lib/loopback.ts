/**
 * The API for programs in other languages, on this machine only:
 *
 *   POST /v1/<method>   body: a JSON list of the arguments. Answer: {"result": …} or {"error": {code, message, retryAfterMs?}}
 *   GET  /v1/events     one JSON line for each event: {"event": name, "data": …}
 *   GET  /v1/files/<cid>?owner=<pub>   the bytes of a file, as they arrive
 *
 * each with the header `Authorization: Bearer <token>`. Bytes are {"$base64": "…"}; any other name that begins with $ gets one more, whole numbers too large for JSON are text.
 * The address and the token are in `api.json` in the data directory. On Linux and macOS only this
 * user can read it; on Windows the directory's own rights decide: keep it inside your user folder.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { NeuronError, type ErrorCode, type NeuronChainAPI } from '../api/neuronchain-api';
import { API_EVENTS } from '../api/events';
import type { AppNode } from './node';

/** Of NeuronChainAPI, by name: nothing is reachable because it happens to exist. */
export const API_CALLS = [
  'network', 'recallAfterMs', 'storageClock',
  'getStats', 'getLedgerStats', 'listRelays', 'announceRelay', 'forgetRelay', 'resync', 'republish',
  'getAccount', 'resolveAccount', 'listDevices',
  'send', 'listWaitingSends', 'checkWaitingSends', 'recallPayment', 'listIncoming',
  'mintNft', 'transferNft', 'burnNft', 'claimNft', 'listNfts', 'listPendingNfts',
  'publishFile', 'replaceFile', 'removeFile', 'dropLocalCopy', 'redistributeFile', 'estimatePublish', 'waitUntilSafe', 'listMyFiles', 'getMyFile',
  'readFile', 'checkFile', 'lookupFiles', 'countFiles', 'getLabels',
  'serveStorage', 'announceStorage', 'leaveStorage', 'getStorageCounted', 'stopServing', 'getStorageOffer', 'getStorageSpace', 'listStorageProviders', 'lookupStorageProviders', 'clearCache', 'getStorageAccount', 'getStoragePay',
  'getBlock', 'lookupBlock', 'getBlockStatus', 'getChain', 'getRecentBlocks',
] as const satisfies readonly (keyof NeuronChainAPI)[];

/** Not offered, with the reason (loopback.test.ts fails on a method that is in neither list). */
export const API_NOT_OFFERED: Readonly<Partial<Record<keyof NeuronChainAPI, string>>> = {
  start: 'the program that opened the node does it', stop: 'the program that opened the node does it',
  registerKey: 'keys do not travel: this device has its own', createDeviceKey: 'joinRequest', joinAsDevice: 'join', on: 'GET /v1/events', openFile: 'GET /v1/files/<cid>', openStreamUrl: 'for a page',
  getDeviceSpace: 'what a browser says', askToKeepStorage: 'asks a browser',
};

const NODE_CALLS = ['pub', 'code', 'joined', 'joinRequest', 'join'] as const satisfies readonly (keyof AppNode)[];

/** A body as large as a file of some 45 MB. */
const BODY_MAX = 64 * 1024 * 1024;
const STREAMS_MAX = 16;
/** A listener that does not read is let go, rather than kept for in memory. */
const UNREAD_MAX = 1024 * 1024;

const write = (v: unknown): string => JSON.stringify(v, function (key, x: unknown) {
  const raw: unknown = (this as Record<string, unknown>)[key];
  if (typeof x === 'bigint') return x.toString();
  if (raw instanceof Uint8Array) return { $base64: Buffer.from(raw).toString('base64') };
  // The details of an NFT are a stranger's: a name of theirs must not read as bytes.
  return x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).some(k => k.startsWith('$')) ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k.startsWith('$') ? `$${k}` : k, y])) : x;
});
const read = (s: string): unknown => JSON.parse(s, (_, v: unknown) => {
  const text = (v as { $base64?: unknown } | null)?.$base64;
  if (typeof text === 'string') return new Uint8Array(Buffer.from(text, 'base64'));
  return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some(k => k.startsWith('$$')) ? Object.fromEntries(Object.entries(v).map(([k, y]) => [k.startsWith('$$') ? k.slice(1) : k, y])) : v;
});

const digest = (s: string) => createHash('sha256').update(s).digest();

export interface Loopback { url: string; token: string; close(): Promise<void> }

export async function serveLoopback(n: AppNode, o: { dataDir: string; port?: number }): Promise<Loopback> {
  const token = randomBytes(32).toString('hex'), expected = digest(`Bearer ${token}`), file = join(o.dataDir, 'api.json');
  let hosts: string[] = [], streams = 0;

  const say = (res: ServerResponse, status: number, body: unknown) => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(status, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
    res.end(write(body));
  };
  const fail = (res: ServerResponse, status: number, code: ErrorCode, message: string) => say(res, status, { error: { code, message } });

  const body = async (req: IncomingMessage): Promise<string | null> => {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const c of req) { size += (c as Buffer).length; if (size > BODY_MAX) return null; parts.push(c as Buffer); }
    return Buffer.concat(parts).toString('utf8');
  };

  /** One of the few long answers at a time each; false: there are too many. */
  const long = (res: ServerResponse): boolean => {
    if (streams >= STREAMS_MAX) { fail(res, 429, 'BUSY', 'Too many open answers'); return false; }
    streams++;
    res.once('close', () => { streams--; });
    return true;
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A web page can reach a local address, also under a name of its own that points here. No page has business here at all.
    if (req.headers.origin !== undefined || !hosts.includes(req.headers.host ?? '')) return fail(res, 403, 'NOT_PERMITTED', 'Only programs on this machine');
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) return fail(res, 401, 'NOT_PERMITTED', 'The token is in api.json in the data directory');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const [, v, name = '', cid] = url.pathname.split('/');
    if (v !== 'v1') return fail(res, 404, 'NOT_FOUND', 'Paths begin with /v1/');

    if (req.method === 'GET' && name === 'events') {
      if (!long(res)) return;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.flushHeaders();
      const stops = API_EVENTS.map(event => n.api.on(event, data => {
        if (res.writableLength > UNREAD_MAX) res.destroy(); else res.write(`${write({ event, data })}\n`);
      }));
      res.once('close', () => { for (const stop of stops) stop(); });
      return;
    }
    if (req.method === 'GET' && name === 'files' && cid) {
      if (!long(res)) return;
      const f = await n.api.openFile(cid, { owner: url.searchParams.get('owner') ?? undefined });
      // Type and name are the publisher's words: as headers only in a form that cannot say anything else.
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-File-Type': encodeURIComponent(f.mimeType), 'X-File-Size': f.size, 'X-File-Visibility': f.visibility, ...(f.name ? { 'X-File-Name': encodeURIComponent(f.name) } : {}) });
      const out = Readable.fromWeb(f.stream as import('node:stream/web').ReadableStream);
      out.once('error', () => res.destroy());
      res.once('close', () => out.destroy());
      out.pipe(res);
      return;
    }
    const target: object | undefined = (API_CALLS as readonly string[]).includes(name) ? n.api : (NODE_CALLS as readonly string[]).includes(name) ? n : undefined;
    if (req.method !== 'POST' || !target) return fail(res, 404, 'NOT_FOUND', `There is no ${req.method} ${name}`);
    const text = await body(req);
    if (text === null) return fail(res, 413, 'INVALID_INPUT', 'The body is too large');
    let args: unknown;
    try { args = text.trim() ? read(text) : []; } catch { args = null; }
    if (!Array.isArray(args)) return fail(res, 400, 'INVALID_INPUT', 'The body is a JSON list of the arguments');
    const member = (target as Record<string, unknown>)[name];
    say(res, 200, { result: (typeof member === 'function' ? await (member as (...a: unknown[]) => unknown).apply(target, args) : member) ?? null });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (e instanceof NeuronError) say(res, 400, { error: { code: e.code, message: e.message, retryAfterMs: e.retryAfterMs } });
      // An argument of the wrong shape: the methods are typed, and a caller in another language is not.
      else fail(res, e instanceof TypeError ? 400 : 500, e instanceof TypeError ? 'INVALID_INPUT' : 'INTERNAL', (e as Error)?.message ?? 'failed');
    });
  });
  await new Promise<void>((ok, no) => { server.once('error', no); server.listen(o.port ?? 0, '127.0.0.1', ok); });
  const { port } = server.address() as AddressInfo, url = `http://127.0.0.1:${port}`;
  hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  rmSync(`${file}.new`, { force: true });
  writeFileSync(`${file}.new`, JSON.stringify({ url, token }), { mode: 0o600, flag: 'wx' });
  renameSync(`${file}.new`, file);
  return {
    url, token,
    close: () => new Promise<void>(ok => { rmSync(file, { force: true }); server.close(() => ok()); server.closeAllConnections(); }),
  };
}
