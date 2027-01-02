import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { EXIT_CONFIG } from './program-config';
import { exitOnSignals, exitOnUnhandled, message } from './program-process';

const undo: Array<() => void> = [];
afterEach(() => { for (const u of undo.splice(0)) u(); vi.useRealTimers(); });

function ending() {
  const exits: number[] = [], aborts: number[] = [], logs: string[] = [];
  return { exits, aborts, logs, end: { exit: (c: number) => { exits.push(c); }, abort: (c: number) => { aborts.push(c); }, log: (m: string) => { logs.push(m); } } };
}

describe('stopping on a signal', () => {
  it('SIGTERM and SIGINT each run the clean stop once, then exit 0', async () => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const { exits, end } = ending();
      const stop = vi.fn(async () => {});
      undo.push(exitOnSignals(stop, end));
      process.emit(signal);
      process.emit(signal);
      await vi.waitFor(() => expect(exits).toEqual([0]));
      expect(stop).toHaveBeenCalledTimes(1);
      undo.pop()!();
    }
  });

  it('a stop that hangs past the limit exits 1 before systemd has to kill', async () => {
    vi.useFakeTimers();
    const { exits, aborts, end } = ending();
    undo.push(exitOnSignals(() => new Promise(() => {}), end, 20_000));
    process.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(19_999);
    expect(aborts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect([aborts, exits]).toEqual([[1], []]);
  });

  it('the program\'s own reason stops it as cleanly, with its own code, which systemd does not restart on', async () => {
    const { exits, logs, end } = ending();
    const stop = vi.fn(async () => {});
    undo.push(exitOnSignals(stop, end, 20_000, { reason: Promise.resolve('another copy runs'), code: EXIT_CONFIG }));
    await vi.waitFor(() => expect(exits).toEqual([EXIT_CONFIG]));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(logs[0]).toContain('another copy runs');
  });

  it('a stop that fails exits 1', async () => {
    const { exits, end } = ending();
    undo.push(exitOnSignals(async () => { throw new Error('disk'); }, end));
    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exits).toEqual([1]));
  });
});

describe('an error nothing handled', () => {
  it('exits 1 instead of running on', () => {
    // The test runner's own listeners would fail the run on these events: set aside while they fire.
    const kept = { rej: process.listeners('unhandledRejection'), ex: process.listeners('uncaughtException') };
    process.removeAllListeners('unhandledRejection');
    process.removeAllListeners('uncaughtException');
    try {
      const { exits, aborts, logs, end } = ending();
      const off = exitOnUnhandled(end);
      process.emit('unhandledRejection', new Error('lost'), Promise.resolve());
      process.emit('uncaughtException', new Error('thrown'));
      off();
      expect([aborts, exits]).toEqual([[1, 1], []]);
      expect(logs[0]).toMatch(/^unhandled rejection: lost \(at .*\): exiting$/);
    } finally {
      for (const l of kept.rej) process.on('unhandledRejection', l as never);
      for (const l of kept.ex) process.on('uncaughtException', l as never);
    }
  });

  it('logs the message and place, never the fields an error carries', () => {
    const e = Object.assign(new Error('refused'), { answer: 'neuron-join-answer secret', request: 'neuron-join secret' });
    expect(message(e)).not.toMatch(/secret/);
    expect(message(e)).toMatch(/^refused/);
    expect(message('neuron-join-answer secret')).toBe('a non-error value was thrown');
  });
});

describe('the program itself, as systemd sees it end', () => {
  const dir = mkdtempSync(join(process.env.STORAGE_TEST_TMP ?? tmpdir(), 'program-main-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const settings = { dataDir: join(dir, 'data'), markDir: join(dir, 'marks'), offerGB: 1 };
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => {
    const clean = { ...process.env, ...env };
    for (const k of ['LOCAL_ONLY', 'TEST_FACE', 'STORAGE_TIMING', 'REQUIRED_ATTESTERS', 'RECALL_AFTER_MS']) if (!(k in env)) delete clean[k];
    const r = spawnSync(process.execPath, ['--import', 'tsx', resolve('src/storage-node/headless-program-main.ts'), ...args, '--config', config],
      { env: clean, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, err: r.stderr };
  };

  it('a development switch in the environment stops every command with the code systemd does not restart on', () => {
    writeFileSync(config, JSON.stringify(settings));
    const r = run(['status'], { LOCAL_ONLY: '1' });
    expect([r.code, r.err]).toEqual([EXIT_CONFIG, expect.stringMatching(/development switch set .*LOCAL_ONLY/)]);
    expect(run(['status']).code).toBe(3);   // the same command without it: nothing running
  }, 120_000);

  it('so does a relay address that cannot be used, which no restart puts right', () => {
    writeFileSync(config, JSON.stringify({ ...settings, relays: ['/ip4/127.0.0.1/tcp/9091/p2p/12D3KooWEzfPFtKNYrp9VegJmyPxJGUMzZqc3XyFsku6bxJzEh9Z'] }));
    const r = run(['init']);
    expect([r.code, r.err]).toEqual([EXIT_CONFIG, expect.stringMatching(/is not a WebSocket relay address: not started/)]);
  }, 120_000);
});
