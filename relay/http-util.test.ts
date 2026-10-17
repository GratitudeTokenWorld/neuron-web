import './test-data-dir.js';
import { describe, it, expect } from 'vitest';
import { PassThrough } from 'stream';
import type { IncomingMessage } from 'http';
import { readJsonBody, networkParam, networkHeader, MAX_JSON_BODY } from './http-util.js';

/** A request stream that delivers `chunks` then ends. */
function body(...chunks: string[]) {
  const s = new PassThrough();
  queueMicrotask(() => { for (const c of chunks) s.write(c); s.end(); });
  return s as unknown as IncomingMessage;
}

describe('readJsonBody', () => {
  it('resolves a JSON object, across chunks', async () => {
    await expect(readJsonBody(body('{"a":', '1}'))).resolves.toEqual({ a: 1 });
  });

  it('rejects every valid-JSON NON-object — null threw in the handlers and surfaced as a 500', async () => {
    for (const text of ['null', '[]', '[1,2]', '42', '"str"', 'true', 'false']) {
      await expect(readJsonBody(body(text)), text).rejects.toThrow('JSON body must be an object');
    }
  });

  it('rejects invalid JSON and an empty body', async () => {
    await expect(readJsonBody(body('{nope'))).rejects.toThrow('Invalid JSON');
    await expect(readJsonBody(body())).rejects.toThrow('Invalid JSON');
  });

  it('rejects a body over the limit, and stops buffering it', async () => {
    const big = 'x'.repeat(MAX_JSON_BODY);
    await expect(readJsonBody(body('{"a":"', big, big, '"}'))).rejects.toThrow('Request too large');
  });

  it('accepts a body exactly at the limit', async () => {
    const pad = 'x'.repeat(MAX_JSON_BODY - '{"a":""}'.length);
    await expect(readJsonBody(body(`{"a":"${pad}"}`))).resolves.toEqual({ a: pad });
  });
});

describe('network selection', () => {
  it('is mainnet only when asked exactly; anything else is testnet', () => {
    expect(networkParam(new URLSearchParams('network=mainnet'))).toBe('mainnet');
    for (const q of ['', 'network=testnet', 'network=MAINNET', 'network=mainnet2', 'network=']) {
      expect(networkParam(new URLSearchParams(q)), q).toBe('testnet');
    }
    expect(networkHeader({ headers: { 'x-network': 'mainnet' } })).toBe('mainnet');
    expect(networkHeader({ headers: {} })).toBe('testnet');
    expect(networkHeader({ headers: { 'x-network': ['mainnet'] as unknown as string } })).toBe('testnet');
  });
});
