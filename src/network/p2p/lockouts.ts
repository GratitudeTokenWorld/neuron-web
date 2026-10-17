/** Decentralised PIN lockout notices: acceptance rules and the bounded table. */

import { verifySignature } from '../../core/crypto';
import { lockoutPayload, type LockoutNotice } from '../../core/pin-crypto';

export const MAX_LOCKOUTS = 10_000;
export const LOCKOUT_NOTICE_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Which lockout to drop when the table is full: the one expiring first — it
 * protects least, and an expired one protects nothing. Not insertion order,
 * which dropped long lockouts to make room for short ones.
 */
export function lockoutToEvict(notices: ReadonlyMap<string, LockoutNotice>): string | undefined {
  let key: string | undefined;
  let earliest = Infinity;
  for (const [k, n] of notices) {
    if (n.lockedUntil < earliest) { earliest = n.lockedUntil; key = k; }
  }
  return key;
}

/** Well-formed and fresh (notices older than 5 min are rejected). */
export function isFreshLockoutNotice(notice: LockoutNotice, now: number): boolean {
  return !!(
    notice.accountPub &&
    typeof notice.failedAttempts === 'number' &&
    typeof notice.lockedUntil === 'number' &&
    typeof notice.timestamp === 'number' &&
    now - notice.timestamp < LOCKOUT_NOTICE_MAX_AGE_MS
  );
}

/** Must be signed by the account holder, or any peer could fake lockouts. */
export async function isSignedLockoutNotice(
  notice: LockoutNotice,
  verify: (signed: string, pub: string) => Promise<string | undefined> = verifySignature,
): Promise<boolean> {
  if (!notice.signature) return false;
  const verified = await verify(notice.signature, notice.accountPub);
  return verified === lockoutPayload(notice);
}

/** accountPub → latest LockoutNotice, capped at `max`. */
export class LockoutTable {
  private notices: Map<string, LockoutNotice> = new Map();
  constructor(private readonly max = MAX_LOCKOUTS) {}

  get size(): number { return this.notices.size; }

  /** A received, verified notice. Keeps the higher-or-equal attempt count; true if stored. */
  offer(notice: LockoutNotice): boolean {
    const existing = this.notices.get(notice.accountPub);
    if (existing && notice.failedAttempts < existing.failedAttempts) return false;
    this.store(notice);
    return true;
  }

  /**
   * Our own notice: stored whatever the attempt count (it is the newest word on
   * our own account), but through the same cap as everything else — "our own"
   * is not a size exemption.
   */
  set(notice: LockoutNotice): void {
    this.store(notice);
  }

  private store(notice: LockoutNotice): void {
    if (!this.notices.has(notice.accountPub) && this.notices.size >= this.max) {
      const evict = lockoutToEvict(this.notices);
      if (evict) this.notices.delete(evict);
    }
    this.notices.set(notice.accountPub, notice);
  }

  isLockedOut(accountPub: string, now: number): boolean {
    const notice = this.notices.get(accountPub);
    return !!notice && notice.lockedUntil > now;
  }
}
