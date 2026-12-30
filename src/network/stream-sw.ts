/**
 * A large file as an address a media element can seek in: the Service Worker (public/sw.js) turns each Range request into
 * a question to this page, which reads and decrypts only those bytes. Keys stay in the page.
 */
import type { KeyPair } from '../core/crypto';
import type { SmokeStore } from './smoke-store';

type Source = Pick<SmokeStore, 'getChunkBytes'>;
const open = new Map<string, { store: Source; cid: string; keys?: KeyPair }>();

const WORKER_WAIT_MS = 10_000;
let starting: Promise<ServiceWorkerContainer> | null = null;

/** The type is the publisher's word and the address is of our own origin: as text/html it would run as this app. */
export const streamType = (mime: string): string => /^(video|audio)\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream';

async function start(): Promise<ServiceWorkerContainer> {
  const sw = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker;
  if (!sw) throw new Error('This browser cannot play a file while it arrives');
  await sw.register('/sw.js');
  // A page loaded past the worker (a forced reload) is never controlled by it.
  if (!sw.controller) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Reload the page and try again')), WORKER_WAIT_MS);
      sw.addEventListener('controllerchange', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }
  sw.addEventListener('message', (event: MessageEvent) => { void answer(event.data as ChunkRequest); });
  return sw;
}

interface ChunkRequest { type?: string; metaCid?: string; start?: number; end?: number; port?: MessagePort }

async function answer({ type, metaCid: id, start, end, port }: ChunkRequest): Promise<void> {
  if (type !== 'NC_CHUNK_REQUEST' || !id || start === undefined || end === undefined || !port) return;
  try {
    const s = open.get(id);
    if (!s) throw new Error('This stream was closed');
    const bytes = await s.store.getChunkBytes(s.cid, start, end, s.keys);
    if (!bytes) throw new Error(`No data for ${s.cid} [${start}-${end}]`);
    port.postMessage({ bytes }, [bytes.buffer]);
  } catch (err) { port.postMessage({ error: String(err) }); }
}

/** An address of its own for each opening, so that closing one does not end another of the same file. */
export async function openStreamUrl(store: Source, cid: string, o: { size: number; mimeType: string; keys?: KeyPair }): Promise<{ url: string; close(): void }> {
  const sw = await (starting ??= start().catch(e => { starting = null; throw e; }));
  const id = crypto.randomUUID();
  open.set(id, { store, cid, keys: o.keys });
  sw.controller?.postMessage({ type: 'NC_REGISTER_STREAM', metaCid: id, totalSize: o.size, mimeType: streamType(o.mimeType) });
  return {
    url: `/__nc_stream__/${id}`,
    close: () => { if (open.delete(id)) sw.controller?.postMessage({ type: 'NC_UNREGISTER_STREAM', metaCid: id }); },
  };
}
