import './test-data-dir.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer } from 'http';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { listenOrExit } from './http.js';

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
