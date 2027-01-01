import { describe, it, expect, afterEach, vi } from 'vitest';
import { relayHeads, onQuorum, answeredHeadIndex } from './headless-relay-heads';
import { blockToBase64 } from '../engine/core/block-codec';
import { generateKeyPair } from '../engine/core/keys';
import { testIdentity } from '../engine/core/test-identity';
import { testLedger } from '../ledger/test-ledger';

const RELAY = '/ip4/10.0.0.1/tcp/9090/ws/p2p/12D3KooWEuyNR7DkZiP5Li7CBtnhBBiHBfnU2YpBAS3h6Rw3sZEW';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function twoBlocks() {
  const ledger = testLedger();
  const a = generateKeyPair(), b = generateKeyPair();
  await ledger.openAccount(a.pub, a, testIdentity(a.pub, 'nid-a#0'));
  await ledger.openAccount(b.pub, b, testIdentity(b.pub, 'nid-b#0'));
  return { ours: ledger.getAccountHead(a.pub)!, other: ledger.getAccountHead(b.pub)! };
}

/** A relay whose /pending-sends answers `pending` and whose /block answers `block`. */
const relayAnswering = (pending: () => Response, block: () => Response | Promise<Response>) =>
  (async (input: string | URL | Request) => new URL(String(input)).pathname === '/block' ? block() : pending()) as typeof fetch;

afterEach(() => { vi.restoreAllMocks(); });

describe('relayHeads', () => {
  it('a relay answering a bare array (no headIndex) is unreached: it confirms nothing, not even a fresh key', async () => {
    const fetchFn = relayAnswering(() => json([]), () => json({}, 404));
    expect(await relayHeads([RELAY], 'testnet', 'ab', { index: -1, hashAt: () => undefined }, { fetchFn })).toEqual([{ reached: false }]);
  });

  it('a 200 carrying another block does not count as holding ours', async () => {
    const { ours, other } = await twoBlocks();
    const fetchFn = relayAnswering(() => json({ headIndex: 0 }), () => json({ block: blockToBase64(other) }));
    const local = { index: 0, hashAt: (i: number) => i === 0 ? ours.hash : undefined };
    expect(await relayHeads([RELAY], 'testnet', ours.accountId, local, { fetchFn })).toEqual([{ reached: true, headIndex: 0, at: 0, hashes: [] }]);
  });

  it('a /block that times out is unreached, never "another block"', async () => {
    const { ours } = await twoBlocks();
    const fetchFn = relayAnswering(() => json({ headIndex: 0 }), () => { throw new DOMException('timed out', 'TimeoutError'); });
    const local = { index: 0, hashAt: (i: number) => i === 0 ? ours.hash : undefined };
    expect(await relayHeads([RELAY], 'testnet', ours.accountId, local, { fetchFn })).toEqual([{ reached: false }]);
  });
});

describe('onQuorum', () => {
  it('gives up on time when the wall clock steps back (monotonic deadline)', async () => {
    const real = Date.now.bind(Date);
    const t0 = performance.now();
    vi.spyOn(Date, 'now').mockImplementation(() => real() - 3_600_000 * (performance.now() > t0 + 100 ? 1 : 0));
    const fetchFn = (async () => json({}, 404)) as typeof fetch;
    expect(await onQuorum([RELAY], 'testnet', 'ab', 1, 400, { fetchFn, pollMs: 50 })).toBe(false);
    expect(performance.now() - t0).toBeLessThan(3_000);
  }, 10_000);
});

describe('answeredHeadIndex', () => {
  const OTHER = '/ip4/10.0.0.2/tcp/9090/ws/p2p/12D3KooWPwJt9efkgxNH4SCoWdqqWkez7PebEiZW9sGk5rL6kS4Y';
  const oneAnswers = (async (input: string | URL | Request) => {
    if (new URL(String(input)).hostname === '10.0.0.1') return json({ headIndex: 3, sends: [] });
    throw new TypeError('fetch failed');
  }) as typeof fetch;

  it('counts only when enough relays answered: one of two is not two', async () => {
    expect(await answeredHeadIndex([RELAY, OTHER], 'testnet', 'ab', 2, { fetchFn: oneAnswers })).toBeUndefined();
    expect(await answeredHeadIndex([RELAY, OTHER], 'testnet', 'ab', 1, { fetchFn: oneAnswers })).toBe(3);
  });

  it('silence, a bare array or a bad index is no answer, even when one is needed', async () => {
    for (const body of [[], { headIndex: 'x' }, { headIndex: -2 }]) {
      const fetchFn = (async () => json(body)) as typeof fetch;
      expect(await answeredHeadIndex([RELAY], 'testnet', 'ab', 0, { fetchFn })).toBeUndefined();
    }
  });
});
