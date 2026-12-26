import { describe, expect, it, vi } from 'vitest';
import { CameraClosed, openCamera, untilClosed } from './camera-run';

const later = <T>() => { let done!: (v: T) => void, fail!: (e: unknown) => void; const p = new Promise<T>((r, j) => { done = r; fail = j; }); return { p, done, fail }; };

describe('closing the camera window', () => {
  it('ends a wait at once, whatever arrives later', async () => {
    const run = new AbortController(), w = later<string>();
    const got = untilClosed(run.signal, w.p);
    run.abort();
    await expect(got).rejects.toBeInstanceOf(CameraClosed);
    w.fail(new Error('too late'));                          // must not surface as an unhandled rejection
    await new Promise(r => setTimeout(r, 0));
  });

  it('a window already closed never starts waiting', async () => {
    const run = new AbortController(); run.abort();
    await expect(untilClosed(run.signal, Promise.resolve('x'))).rejects.toBeInstanceOf(CameraClosed);
  });

  it('left open, it passes results and errors through', async () => {
    const run = new AbortController();
    await expect(untilClosed(run.signal, Promise.resolve(7))).resolves.toBe(7);
    await expect(untilClosed(run.signal, Promise.reject(new Error('no network')))).rejects.toThrow('no network');
  });

  it('a camera that comes on after the window closed is turned off', async () => {
    const run = new AbortController(), cam = later<string>(), stop = vi.fn();
    const got = openCamera(run.signal, () => cam.p, stop);
    run.abort();
    cam.done('stream');
    await expect(got).rejects.toBeInstanceOf(CameraClosed);
    expect(stop).toHaveBeenCalledWith('stream');
  });

  it('a camera is not started for a closed window, nor stopped for an open one', async () => {
    const shut = new AbortController(); shut.abort();
    const start = vi.fn(async () => 'stream'), stop = vi.fn();
    await expect(openCamera(shut.signal, start, stop)).rejects.toBeInstanceOf(CameraClosed);
    expect(start).not.toHaveBeenCalled();
    await expect(openCamera(new AbortController().signal, start, stop)).resolves.toBe('stream');
    expect(stop).not.toHaveBeenCalled();
  });
});
