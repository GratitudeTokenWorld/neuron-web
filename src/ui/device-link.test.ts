import { describe, expect, it, vi } from 'vitest';

vi.mock('./state', () => ({ appState: {}, wallet: {} }));
vi.mock('./account-tab', () => ({}));
vi.mock('./devices', () => ({}));
vi.mock('./person', () => ({}));
import { approveHtml, codeHtml, freeName, joinHtml, qrSvg, waitHtml } from './device-link';
import { HOSTILE, hasInjectedMarkup } from './test-html';

describe('adding a device, on screen', () => {
  it('shows what the other side says as text', () => {
    for (const x of Object.values(HOSTILE)) for (const html of [approveHtml({ name: x, code: x, request: x }, x), joinHtml(x, x, x), waitHtml(x)]) expect(hasInjectedMarkup(html)).toBe(false);
  });
  it('says so where another device cannot open the link', () => {
    for (const [host, no] of [['localhost:5173', true], ['127.0.0.1', true], ['1-2-3-4.nip.io', false], ['[::1]:5173', true], ['localhost.example.org', false]] as const) expect(codeHtml('https://x/#link=a', 0, host).includes('only on this computer')).toBe(no);
  });
  it('offers a name that is free', () => {
    expect([freeName('phone', []), freeName('phone', ['phone', 'phone-2', 'computer'])]).toEqual(['phone', 'phone-3']);
  });
  it('draws the code with the margin a camera needs', () => {
    const svg = qrSvg('x'.repeat(110)), size = Number(/viewBox="0 0 (\d+)/.exec(svg)![1]), xs = [...svg.matchAll(/M(\d+) (\d+)h/g)].flatMap(m => [Number(m[1]), Number(m[2])]);
    expect([Math.min(...xs), Math.max(...xs), (size - 8 - 17) % 4]).toEqual([4, size - 5, 0]);
  });
});
