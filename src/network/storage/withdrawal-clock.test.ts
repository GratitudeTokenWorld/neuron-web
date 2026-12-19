import { describe, it, expect } from 'vitest';
import { WithdrawalClock, staleWithdrawal, staleCacheRequest, MAX_WITHDRAWAL_RECORDS } from './withdrawal-clock';

describe('WithdrawalClock', () => {
  it('keeps the newest record per (CID, owner) — an older one never lowers it', () => {
    const c = new WithdrawalClock();
    c.note(['cid'], 'alice', 3_000, 'publish');
    c.note(['cid'], 'alice', 1_000, 'publish');
    expect(c.newest('cid', 'alice')).toBe(3_000);
  });

  it('keeps publish and withdrawal apart; `newest` is the later of the two', () => {
    const c = new WithdrawalClock();
    c.note(['cid'], 'alice', 1_000, 'publish');
    c.note(['cid'], 'alice', 2_000, 'withdrawal');
    c.note(['cid'], 'alice', 3_000, 'publish');
    expect(c.newestWithdrawal('cid', 'alice')).toBe(2_000);
    expect(c.newest('cid', 'alice')).toBe(3_000);
  });

  it('never compares across owners: another signer\'s time is not this one\'s', () => {
    const c = new WithdrawalClock();
    c.note(['cid'], 'bob', 9_000, 'withdrawal');
    expect(c.newest('cid', 'alice')).toBeUndefined();
    expect(staleWithdrawal(c, 'cid', 'alice', 2_000)).toBeUndefined();
    expect(staleCacheRequest(c, ['cid'], 'alice', 2_000)).toBeUndefined();
  });

  it('ignores a record with no usable timestamp or owner', () => {
    const c = new WithdrawalClock();
    c.note(['cid'], 'alice', Number.NaN, 'publish');
    c.note(['cid'], '', 5, 'withdrawal');
    expect(c.size).toBe(0);
  });

  it('is bounded: past the cap the least recently NOTED record goes first', () => {
    const c = new WithdrawalClock(3);
    c.note(['a'], 'o', 1, 'publish');
    c.note(['b'], 'o', 1, 'publish');
    c.note(['c'], 'o', 1, 'publish');
    c.note(['a'], 'o', 2, 'withdrawal'); // re-noted: now the most recent
    c.note(['d'], 'o', 1, 'publish');    // evicts b, not a
    expect(c.size).toBe(3);
    expect(c.newest('a', 'o')).toBe(2);
    expect(c.newest('b', 'o')).toBeUndefined();
    expect(MAX_WITHDRAWAL_RECORDS).toBeGreaterThan(0);
  });
});

describe('staleWithdrawal', () => {
  const clock = new WithdrawalClock();
  clock.note(['cid'], 'alice', 2_000, 'publish');

  it('refuses a withdrawal signed at or before the owner\'s newest record — equal is the exact replay', () => {
    expect(staleWithdrawal(clock, 'cid', 'alice', 1_999)).toMatch(/replay/);
    expect(staleWithdrawal(clock, 'cid', 'alice', 2_000)).toMatch(/replay/);
  });

  it('allows one signed after it, and one for a CID with no record', () => {
    expect(staleWithdrawal(clock, 'cid', 'alice', 2_001)).toBeUndefined();
    expect(staleWithdrawal(clock, 'other', 'alice', 1)).toBeUndefined();
  });

  it('refuses a timestamp that is not a finite number', () => {
    for (const ts of ['2001', Number.POSITIVE_INFINITY, Number.NaN, undefined]) {
      expect(staleWithdrawal(clock, 'other', 'alice', ts)).toBe('no valid timestamp');
    }
  });

  it('weighs the publish time persisted with the copy — the memory a restart leaves', () => {
    const empty = new WithdrawalClock();
    expect(staleWithdrawal(empty, 'cid', 'alice', 2_000, { owner: 'alice', publishedAt: 3_000 })).toMatch(/replay/);
    expect(staleWithdrawal(empty, 'cid', 'alice', 4_000, { owner: 'alice', publishedAt: 3_000 })).toBeUndefined();
    // The larger of memory and record decides.
    expect(staleWithdrawal(clock, 'cid', 'alice', 1_500, { owner: 'alice', publishedAt: 1_000 })).toMatch(/replay/);
  });

  it('ignores a persisted publish time that is not this owner\'s (PROPOSALS T3)', () => {
    const empty = new WithdrawalClock();
    expect(staleWithdrawal(empty, 'cid', 'alice', 2_000, { owner: 'bob', publishedAt: 9_000 })).toBeUndefined();
  });
});

describe('staleCacheRequest', () => {
  const clock = new WithdrawalClock();
  clock.note(['meta', 'content'], 'alice', 1_000, 'publish');
  clock.note(['content'], 'alice', 2_000, 'withdrawal');

  it('refuses a request signed at or before the owner\'s withdrawal of any CID in it', () => {
    expect(staleCacheRequest(clock, ['meta', 'content'], 'alice', 1_000)).toMatch(/replay/);
    expect(staleCacheRequest(clock, ['content'], 'alice', 2_000)).toMatch(/replay/);
  });

  it('a publish record alone never refuses: re-sending an older request is not a withdrawal', () => {
    expect(staleCacheRequest(clock, ['meta'], 'alice', 500)).toBeUndefined();
  });

  it('allows one signed after the withdrawal — the owner re-publishing', () => {
    expect(staleCacheRequest(clock, ['meta', 'content'], 'alice', 2_001)).toBeUndefined();
  });

  it('refuses a timestamp that is not a finite number', () => {
    expect(staleCacheRequest(clock, ['meta'], 'alice', '3000')).toBe('no valid timestamp');
  });
});
