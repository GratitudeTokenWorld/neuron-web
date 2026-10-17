import { describe, it, expect, vi, afterEach } from 'vitest';
import { publishBlocks, PublishScheduler } from './publish';

type B = { hash: string };
const blocks = (...hs: string[]): B[] => hs.map((hash) => ({ hash }));

describe('publishBlocks', () => {
  it('incremental passes send each block exactly once', () => {
    const held = blocks('a', 'b');
    const published = new WeakSet<B>();
    const sent: string[] = [];
    publishBlocks(held, published, false, (b) => sent.push(b.hash));
    publishBlocks(held, published, false, (b) => sent.push(b.hash));
    held.push({ hash: 'c' });
    publishBlocks(held, published, false, (b) => sent.push(b.hash));
    expect(sent).toEqual(['a', 'b', 'c']);
  });

  it('a full pass sends every held block, already-published or not', () => {
    const held = blocks('a', 'b', 'c');
    const published = new WeakSet<B>();
    publishBlocks(held.slice(0, 2), published, false, () => {});
    const sent: string[] = [];
    expect(publishBlocks(held, published, true, (b) => sent.push(b.hash))).toBe(3);
    expect(sent).toEqual(['a', 'b', 'c']);
    // …and marks them, so the next incremental pass sends nothing.
    expect(publishBlocks(held, published, false, () => { throw new Error('resent'); })).toBe(0);
  });

  it('a block whose publish throws is not marked, so the next pass retries it', () => {
    const held = blocks('a');
    const published = new WeakSet<B>();
    expect(() => publishBlocks(held, published, false, () => { throw new Error('down'); })).toThrow();
    const sent: string[] = [];
    publishBlocks(held, published, false, (b) => sent.push(b.hash));
    expect(sent).toEqual(['a']);
  });
});

describe('PublishScheduler', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('debounces to one run, and stays full if ANY caller asked for full', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const s = new PublishScheduler(run);
    s.schedule(500, true);
    s.schedule(500, false);
    vi.advanceTimersByTime(499);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(true);
  });

  it('the full flag resets after a run', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const s = new PublishScheduler(run);
    s.schedule(10, true);
    vi.advanceTimersByTime(10);
    s.schedule(10, false);
    vi.advanceTimersByTime(10);
    expect(run.mock.calls).toEqual([[true], [false]]);
  });

  it('cancel drops the pending run', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const s = new PublishScheduler(run);
    s.schedule(10, false);
    s.cancel();
    vi.advanceTimersByTime(100);
    expect(run).not.toHaveBeenCalled();
  });
});
