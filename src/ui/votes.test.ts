import { describe, expect, it, vi } from 'vitest';

vi.mock('./state', () => ({ appState: {}, wallet: {} }));
import type { OpenVote } from '../api/wallet-api';
import { HOSTILE, hasInjectedMarkup } from './test-html';
import { endedHtml, gateHtml, openHtml, unanswered, waitingHtml } from './votes';

const q = { id: 'ab', name: 'Version 2', text: 'Faster.', release: 'cd', kind: 'version' as const, by: '02' }, open: OpenVote = { ...q, until: 0, answers: {} };

describe('the question', () => {
  it('goes to each person here until every one has answered each', () => {
    const [a, b] = [{ pub: 'a', username: 'a' }, { pub: 'b', username: 'b' }], other = { ...open, id: 'cd', answers: { a: true } };
    expect(unanswered([open, other], [a, b])).toEqual({ v: open, who: a });
    expect(unanswered([{ ...open, answers: { a: false } }, other], [a, b])?.who).toBe(b);
    expect(unanswered([{ ...open, answers: { a: false, b: true } }, other], [a, b])).toEqual({ v: other, who: b });
    expect(unanswered([open], [a, b], new Set(['ab a']))?.who).toBe(b);                     // no relay took it: not now
    expect([unanswered([other], [a]), unanswered([], [a]), unanswered([open], [])]).toEqual([undefined, undefined, undefined]);
  });

  it('shows what somebody wrote as text, wherever it stands', () => {
    for (const x of Object.values(HOSTILE)) {
      const bad = { ...q, name: x, text: x, release: x, id: x };
      for (const html of [gateHtml({ ...open, ...bad }, x, true), openHtml({ ...open, ...bad }, x), waitingHtml({ ...bad, backers: 1, needed: 3 }, x), endedHtml({ ...bad, endedAt: 9, result: { group: 1, yes: 1, no: 0, passed: true }, disputed: true }, x, 10)]) expect(hasInjectedMarkup(html)).toBe(false);
    }
  });

  it('says how it ended, and nothing it does not know', () => {
    const done = { ...q, endedAt: 0, result: { group: 9, yes: 5, no: 2, passed: true } };
    expect(endedHtml(done, 'p')).toMatch(/Accepted<.*5 yes, 2 no, 2 did not answer/);
    expect([endedHtml(done, 'p', 1).includes('How was I counted'), endedHtml(done, 'p').includes('How was I counted'), endedHtml(done, 'p').includes('do not agree'), endedHtml({ ...done, disputed: true }, 'p').includes('do not agree')]).toEqual([true, false, false, true]);
    expect(endedHtml({ ...q, endedAt: 0, result: { group: 9, yes: 4, no: 2, passed: false } }, 'p')).toContain('Not accepted');
    expect(endedHtml({ ...q, endedAt: 0 }, 'p')).not.toMatch(/ccepted/);
  });
});
