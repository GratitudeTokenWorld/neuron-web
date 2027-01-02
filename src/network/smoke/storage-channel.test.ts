import { describe, it, expect, vi } from 'vitest';
import { withStorageChannel, storageSignal, parseStorageSignal, MAX_STORAGE_MSG_BYTES, STORAGE_SIGNAL, type SignalHub } from './storage-channel';
import { MAX_REQUEST_CIDS } from '../storage/payloads';
import { MAX_OPEN_TEXT_CHARS } from '../../engine/core/open-identity';

/** A hub whose receive callback the test drives. */
function fakeHub() {
  let cb: ((m: { to: string; from: string; data: unknown }) => unknown) | undefined;
  const hub: SignalHub = {
    configuration: async () => ({}), address: async () => 'me',
    send: vi.fn(), dispose: vi.fn(),
    receive: (c) => { cb = c; },
  };
  return { hub, deliver: (data: unknown, from = 'peer') => cb!({ to: 'me', from, data }) };
}

describe('storage channel — storage messages on the signalling channel (D8)', () => {
  it('hands a storage message to the handler and keeps it from smoke; WebRTC signals pass through untouched', () => {
    const { hub, deliver } = fakeHub();
    const got: Array<[string, unknown]> = [];
    const smoke = vi.fn(() => 'smoke-result');
    withStorageChannel(hub, () => (k, m) => { got.push([k, m]); }).receive(smoke);
    expect(deliver(storageSignal('cache', { cid: 'c' }))).toBeUndefined();
    expect(got).toEqual([['cache', { cid: 'c' }]]);
    expect(smoke).not.toHaveBeenCalled();
    const offer = { type: 'description', description: { type: 'offer', sdp: 'x' } };
    expect(deliver(offer)).toBe('smoke-result');                  // smoke's promise is passed back (in-order delivery)
    expect(smoke).toHaveBeenCalledWith({ to: 'me', from: 'peer', data: offer });
  });

  it('drops a malformed or oversize storage message, and every one while no handler is set — smoke never sees them', () => {
    const { hub, deliver } = fakeHub();
    const got: unknown[] = [];
    let handler: ((k: string, m: unknown) => void) | undefined;
    const smoke = vi.fn();
    withStorageChannel(hub, () => handler).receive(smoke);
    deliver(storageSignal('cache', { cid: 'c' }));                 // no handler yet
    handler = (k, m) => got.push([k, m]);
    deliver({ type: STORAGE_SIGNAL, kind: 7, msg: {} });
    deliver({ type: STORAGE_SIGNAL, kind: 'cache', msg: 'not an object' });
    deliver({ type: STORAGE_SIGNAL, kind: 'x'.repeat(33), msg: {} });
    deliver({ type: STORAGE_SIGNAL, kind: 'cache', msg: { pad: 'x'.repeat(MAX_STORAGE_MSG_BYTES) } });
    expect(got).toEqual([]);
    expect(smoke).not.toHaveBeenCalled();
  });

  it('refuses to build a message past the cap', () => {
    expect(storageSignal('cache', { pad: 'x'.repeat(MAX_STORAGE_MSG_BYTES) })).toBeNull();
    expect(parseStorageSignal(storageSignal('receipt', { a: 1 }))).toEqual({ kind: 'receipt', msg: { a: 1 } });
    // The largest file a request may name, with the longest open text and thirty holders' addresses.
    const request = { additionalCids: Array.from({ length: MAX_REQUEST_CIDS }, (_, i) => `bafkrei${String(i).padStart(52, 'x')}`), ownerOpen: 'x'.repeat(MAX_OPEN_TEXT_CHARS), at: Array.from({ length: 60 }, () => 'a'.repeat(66)) };
    expect(parseStorageSignal(storageSignal('cache', request))).not.toBeNull();
  });

  it('sends, addresses and disposes through the hub it wraps', async () => {
    const { hub } = fakeHub();
    const w = withStorageChannel(hub, () => undefined);
    w.send({ to: 'p', data: 1 });
    w.dispose();
    expect(hub.send).toHaveBeenCalledWith({ to: 'p', data: 1 });
    expect(hub.dispose).toHaveBeenCalled();
    expect(await w.address()).toBe('me');
  });
});
