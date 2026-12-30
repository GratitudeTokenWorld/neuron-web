import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeuronConnect } from './client';

/** The app's side, with a made-up browser: what a window that closes means. */
const SIGNER = 'https://signer.example/connect.html';
let win: { closed: boolean; close(): void; focus(): void; postMessage(m: { id: string }): void }, asked: { id: string }[], hear: (e: unknown) => void, c: NeuronConnect;
const says = (data: object, from: unknown = win, origin = 'https://signer.example') => hear({ source: from, origin, data: { v: 1, ...data } });
const outcome = (p: Promise<unknown>) => p.then(x => x, (e: { code: string }) => e.code);

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  win = { closed: false, close() { this.closed = true; }, focus() {}, postMessage: m => { asked.push(m); } };
  vi.stubGlobal('window', { addEventListener: (_: string, f: typeof hear) => { hear = f; }, removeEventListener: () => {}, open: () => win });
  c = new NeuronConnect({ appName: 'x', signer: SIGNER });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const pay = () => { const p = outcome(c.request({ type: 'send', to: 'maria', amountMilli: '5' }, 'the-order-1')); says({ event: 'ready' }); return p; };
const closed = async (p: Promise<unknown>) => { win.closed = true; await vi.advanceTimersByTimeAsync(600); return p; };

describe('a window that closes', () => {
  it('is a no while the person was asked, and before the signer had the request', async () => {
    expect(await closed(pay())).toBe('USER_REJECTED');
    win.closed = false;
    const p = pay();
    says({ event: 'doing', id: 'the-order-1' });
    says({ event: 'asking', id: 'the-order-1' });
    expect(await closed(p)).toBe('USER_REJECTED');
  });

  it('is UNCERTAIN once they allowed it, and while nobody was asked: a second order would pay twice', async () => {
    const p = pay();
    says({ event: 'doing', id: 'the-order-1' });
    expect(await closed(p)).toBe('UNCERTAIN');
    win.closed = false;
    const q = pay();
    for (const event of ['doing', 'asking', 'doing']) says({ event, id: 'the-order-1' });
    expect(await closed(q)).toBe('UNCERTAIN');
  });

  it('nobody else answers for it', async () => {
    const p = pay();
    says({ id: 'the-order-1', result: 'false' }, {});
    says({ id: 'the-order-1', result: 'false' }, win, 'https://evil.example');
    says({ id: 'the-order-1', result: { hash: 'h' } });
    expect(await p).toEqual({ hash: 'h' });
  });
});
