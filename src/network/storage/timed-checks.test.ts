import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PeerBusy, type TimedAnswer } from '../smoke-store';
import { TimedShelf, type TimedQuestion } from '../smoke/timed';
import { runTimedChecks, TIMED_A_SWEEP, TIMED_RESULTS, TIMED_SWEEPS, TimedMemory, type TimedCheckDeps } from './timed-checks';
import type { TrackedCid } from './types';

const HOUR = 3_600_000, NONCE = 'ab'.repeat(16);
const bytes = new Uint8Array(200_000).map((_, i) => (i * 7 + (i >> 8)) & 255);
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => { log = vi.spyOn(console, 'log').mockImplementation(() => {}); });

async function answer(q: TimedQuestion, has = bytes): Promise<TimedAnswer> {
  const shelf = new TimedShelf(q.blocks, q.blocks.map(() => has.byteLength));
  const got = (await shelf.walk(NONCE, async (_, a, b) => has.slice(a, b)))!;
  return { shelf, nonce: NONCE, ...got, ms: 300, pingMs: 20 };
}
function owner(holders: number, over: Partial<TimedCheckDeps> = {}, askTimed = (_: string, q: TimedQuestion) => answer(q)) {
  const pubs = Array.from({ length: holders }, (_, i) => `h${i}`), asked: string[] = [];
  const deps = {
    ledger: { providerLedger: { get: (pub: string) => ({ smokeAddr: `at-${pub}` }) } },
    store: { isStarted: () => true, askTimed: async (a: string, q: TimedQuestion) => { asked.push(a); return askTimed(a, q); }, localRange: async (_: string, a: number, b: number) => bytes.slice(a, b) },
    trackedCids: new Map([['f1', { ownerPub: 'me', confirmedProviders: new Set(pubs), additionalCids: ['p1'] } as unknown as TrackedCid]]),
    pauseStandingOf: () => 'serving', isMine: (o: string) => o === 'me', sign: (q: object) => ({ ...q, sig: 's' }), memory: new TimedMemory(), ...over,
  } as unknown as TimedCheckDeps;
  return { deps, asked };
}

describe('the owner times its holders', () => {
  it('each once a day, spread over the hours', async () => {
    let seed = 1;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;   // fixed draws: with chance ones an hour passed the limit once in some 50 runs
    const { deps, asked } = owner(100, { random }), each: number[] = [];
    for (let h = 0; h < TIMED_SWEEPS; h++) { const n = asked.length; await runTimedChecks(deps, h * HOUR); each.push(asked.length - n); }
    expect(new Set(asked).size).toBe(100);
    expect(asked.length).toBeLessThan(115);   // due after 23 hours: the sweeps are not exact
    expect(Math.max(...each)).toBeLessThan(15);
    for (let h = TIMED_SWEEPS; h < 2 * TIMED_SWEEPS; h++) await runTimedChecks(deps, h * HOUR);
    expect(asked.length).toBeGreaterThanOrEqual(195);
  });

  it('at most so many a sweep; the rest first in the next; the results kept are bounded', async () => {
    const { deps, asked } = owner(60, { random: () => 0.999 });
    await runTimedChecks(deps, 0);
    expect(asked.length).toBe(TIMED_A_SWEEP);
    await runTimedChecks(deps, HOUR);
    await runTimedChecks(deps, 2 * HOUR);
    expect(new Set(asked).size).toBe(60);
    for (let d = 1; d < 5; d++) for (let h = 0; h < 4; h++) await runTimedChecks(deps, (d * 24 + h) * HOUR);
    expect(asked.length).toBeGreaterThan(TIMED_RESULTS);
    expect(deps.memory.results).toHaveLength(TIMED_RESULTS);
  });

  it('a busy one again in the next sweep, one that is not there tomorrow, a paused one not at all', async () => {
    const busy = owner(1, { random: () => 0.999 }, async () => { throw new PeerBusy('503'); });
    await runTimedChecks(busy.deps, 0); await runTimedChecks(busy.deps, HOUR);
    expect(busy.asked).toHaveLength(2);
    const away = owner(1, { random: () => 0.999 }, async () => { throw new Error('timeout'); });
    await runTimedChecks(away.deps, 0); await runTimedChecks(away.deps, HOUR);
    expect(away.asked).toHaveLength(1);
    const paused = owner(1, { random: () => 0.999, pauseStandingOf: () => 'paused' as never });
    await runTimedChecks(paused.deps, 0);
    expect(paused.asked).toHaveLength(0);
    expect([...busy.deps.memory.results, ...away.deps.memory.results]).toEqual([]);
  });

  it('forgets the holders it no longer has, and does not start twice', async () => {
    const { deps, asked } = owner(3, { random: () => 0.999 });
    await Promise.all([runTimedChecks(deps, 0), runTimedChecks(deps, 0)]);
    expect(asked).toHaveLength(3);
    deps.trackedCids.clear();
    await runTimedChecks(deps, HOUR);
    expect(deps.memory.last.size).toBe(0);
  });

  it('says what was measured: right bytes, wrong ones, and pieces that do not fit the answer', async () => {
    const wrong = bytes.map(b => b ^ 1);
    const run = async (a: (q: TimedQuestion) => Promise<TimedAnswer>, over: Partial<TimedCheckDeps> = {}) => {
      const { deps } = owner(1, { random: () => 0.999, ...over }, (_, q) => a(q));
      await runTimedChecks(deps, 0);
      return deps.memory.results[0];
    };
    expect(await run(q => answer(q))).toMatchObject({ honestWalk: true, compared: 100, wrong: 0, ms: 300, pingMs: 20, asked: 2, blocks: 2, bytes: 400_000 });
    expect(await run(q => answer(q, wrong))).toMatchObject({ honestWalk: true, compared: 100, wrong: 100 });
    expect(await run(async q => ({ ...await answer(q), pieces: new Uint8Array(100 * 1024) }))).toMatchObject({ honestWalk: false, compared: 0 });
    expect(log.mock.calls.at(-1)![0]).toContain('do not lead to its answer');
  });
});
