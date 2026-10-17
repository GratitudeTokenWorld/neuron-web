import { describe, it, expect } from 'vitest';
import { lockoutToEvict } from './libp2p-network';
import type { LockoutNotice } from '../core/pin-crypto';

const notice = (accountPub: string, lockedUntil: number): LockoutNotice =>
  ({ accountPub, failedAttempts: 3, lockedUntil, timestamp: 0 });

describe('lockout table eviction', () => {
  it('drops the lockout that expires first, not the first inserted', () => {
    const m = new Map<string, LockoutNotice>([
      ['long', notice('long', 9_000)],          // inserted first, protects longest
      ['short', notice('short', 1_000)],
      ['mid', notice('mid', 5_000)],
    ]);
    expect(lockoutToEvict(m)).toBe('short');
  });

  it('has nothing to evict from an empty table', () => {
    expect(lockoutToEvict(new Map())).toBeUndefined();
  });
});
