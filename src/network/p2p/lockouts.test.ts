import { describe, it, expect } from 'vitest';
import type { LockoutNotice } from '../../core/pin-crypto';
import { lockoutPayload } from '../../core/pin-crypto';
import {
  lockoutToEvict, LockoutTable, isFreshLockoutNotice, isSignedLockoutNotice, LOCKOUT_NOTICE_MAX_AGE_MS,
} from './lockouts';

const notice = (accountPub: string, lockedUntil: number, failedAttempts = 3, timestamp = 0): LockoutNotice =>
  ({ accountPub, failedAttempts, lockedUntil, timestamp });

describe('lockoutToEvict', () => {
  it('picks the earliest lockedUntil regardless of insertion order', () => {
    const m = new Map([['a', notice('a', 9)], ['b', notice('b', 1)], ['c', notice('c', 5)]]);
    expect(lockoutToEvict(m)).toBe('b');
  });

  it('has nothing to evict from an empty table', () => {
    expect(lockoutToEvict(new Map())).toBeUndefined();
  });
});

describe('LockoutTable', () => {
  it('keeps the notice with the higher-or-equal attempt count', () => {
    const t = new LockoutTable();
    expect(t.offer(notice('a', 100, 5))).toBe(true);
    expect(t.offer(notice('a', 200, 4))).toBe(false);
    expect(t.isLockedOut('a', 150)).toBe(false); // still the 5-attempt notice, until 100
    expect(t.offer(notice('a', 200, 5))).toBe(true);
    expect(t.isLockedOut('a', 150)).toBe(true);
  });

  it('stays bounded, evicting the lockout that expires first', () => {
    const t = new LockoutTable(3);
    t.offer(notice('long', 9_000));
    t.offer(notice('short', 1_000));
    t.offer(notice('mid', 5_000));
    t.offer(notice('new', 7_000));
    expect(t.size).toBe(3);
    expect(t.isLockedOut('short', 0)).toBe(false);
    expect(t.isLockedOut('long', 0)).toBe(true);
    expect(t.isLockedOut('new', 0)).toBe(true);
  });

  it('updating an existing entry when full evicts nothing', () => {
    const t = new LockoutTable(2);
    t.offer(notice('a', 10));
    t.offer(notice('b', 20));
    t.offer(notice('a', 30, 4));
    expect(t.size).toBe(2);
    expect(t.isLockedOut('b', 0)).toBe(true);
  });

  it('our own notice (set) goes through the same cap', () => {
    const t = new LockoutTable(2);
    t.offer(notice('a', 10));
    t.offer(notice('b', 20));
    t.set(notice('own', 30));
    expect(t.size).toBe(2);
    expect(t.isLockedOut('own', 0)).toBe(true);
    expect(t.isLockedOut('a', 0)).toBe(false); // expired first, so evicted
    t.set(notice('own', 40, 1)); // updating our own entry evicts nothing, whatever the count
    expect(t.size).toBe(2);
    expect(t.isLockedOut('own', 35)).toBe(true);
  });

  it('an expired lockout is not a lockout', () => {
    const t = new LockoutTable();
    t.set(notice('a', 100));
    expect(t.isLockedOut('a', 99)).toBe(true);
    expect(t.isLockedOut('a', 100)).toBe(false);
    expect(t.isLockedOut('unknown', 0)).toBe(false);
  });
});

describe('lockout notice acceptance', () => {
  it('requires every numeric field and a timestamp under five minutes old', () => {
    const now = 10_000_000;
    expect(isFreshLockoutNotice(notice('a', 1, 3, now - 1000), now)).toBe(true);
    expect(isFreshLockoutNotice(notice('a', 1, 3, now - LOCKOUT_NOTICE_MAX_AGE_MS), now)).toBe(false);
    expect(isFreshLockoutNotice({ ...notice('a', 1, 3, now), lockedUntil: '1' as never }, now)).toBe(false);
    expect(isFreshLockoutNotice({ ...notice('', 1, 3, now) }, now)).toBe(false);
  });

  it('requires the account holder\'s signature over the canonical payload', async () => {
    const n = notice('acct', 500, 4, 1);
    const verifyAs = (d: string) => async () => d;
    expect(await isSignedLockoutNotice(n)).toBe(false); // unsigned
    expect(await isSignedLockoutNotice({ ...n, signature: 'sig' }, verifyAs(lockoutPayload(n)))).toBe(true);
    // A valid signature over a different notice (e.g. fewer attempts) does not transfer.
    expect(await isSignedLockoutNotice({ ...n, signature: 'sig' }, verifyAs(lockoutPayload({ ...n, failedAttempts: 1 })))).toBe(false);
    expect(await isSignedLockoutNotice({ ...n, signature: 'sig' }, async () => undefined)).toBe(false);
  });
});
