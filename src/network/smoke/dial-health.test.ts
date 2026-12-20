import { describe, it, expect } from 'vitest';
import { DialHealth, DIAL_TIMEOUT_MS, STALE_FAILURE_MS, isDialTimeout } from './dial-health';

describe('DialHealth — dropping a connection that never opened', () => {
  it("recognises smoke's dial timeout and nothing else", () => {
    expect(isDialTimeout(new Error("Connection to '12D3KooWAbc:5891' timed out"))).toBe(true);
    expect(isDialTimeout(new Error('A timeout occured reading the http response signal'))).toBe(false);
    expect(isDialTimeout(new Error('push timeout after 20000ms'))).toBe(false);
  });

  it('drops only when a dial begun a whole window after the first failure fails too', () => {
    const h = new DialHealth();
    // One burst (five parallel fetches on one negotiating connection): never a drop.
    for (let i = 0; i < 5; i++) expect(h.timedOut('p', 1_000 + i, 5_000 + i)).toBe(false);
    // Begun inside the first window: still the same negotiation.
    expect(h.timedOut('p', 1_000 + DIAL_TIMEOUT_MS - 1, 9_000)).toBe(false);
    // Begun a window later and still nothing: dead.
    expect(h.timedOut('p', 1_000 + DIAL_TIMEOUT_MS, 9_500)).toBe(true);
    // Stragglers of the dropped connection do not drop the fresh one.
    expect(h.timedOut('p', 9_000, 13_000)).toBe(false);
  });

  it('a channel that opens clears the failure; other peers are independent', () => {
    const h = new DialHealth();
    expect(h.timedOut('p', 0, DIAL_TIMEOUT_MS)).toBe(false);
    expect(h.timedOut('q', 0, DIAL_TIMEOUT_MS)).toBe(false);
    h.opened('p');
    expect(h.timedOut('p', 10_000, 14_000)).toBe(false);   // a first failure again
    expect(h.timedOut('q', 10_000, 14_000)).toBe(true);
  });

  it('forgets: a failure goes after STALE_FAILURE_MS, a drop once its dials are done', () => {
    const h = new DialHealth();
    h.timedOut('p', 0, DIAL_TIMEOUT_MS);
    h.timedOut('q', 0, DIAL_TIMEOUT_MS);
    expect(h.timedOut('q', DIAL_TIMEOUT_MS, 2 * DIAL_TIMEOUT_MS)).toBe(true);
    expect(h.tracked).toBe(2);
    h.timedOut('r', STALE_FAILURE_MS + DIAL_TIMEOUT_MS + 1, STALE_FAILURE_MS + 2 * DIAL_TIMEOUT_MS + 1);
    expect(h.tracked).toBe(1);   // only r
  });
});
