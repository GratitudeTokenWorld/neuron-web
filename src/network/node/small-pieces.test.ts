import { describe, it, expect, vi, afterEach } from 'vitest';
import { regionHintFrom, getRegionHint, MAX_REGION_HINT_LENGTH } from './device';
import { PendingBlocks, BoundedSeen, inboxSignalPayload, PENDING_BLOCK_TTL_MS } from './ingest';
import { dialOrder } from './peers';
import { discoveryRetryDelay, PROVIDER_DISCOVERY_RETRIES_MS } from './discovery';
import { legacyConflictApproval } from './votes';
import { ledgerAccountFrom, ownAccountRecord, accountRecordPayload } from './account-records';

describe('region hint', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('is at most 64 characters or undefined', () => {
    expect(MAX_REGION_HINT_LENGTH).toBe(64);
    expect(regionHintFrom('Europe/Bucharest')).toBe('Europe/Bucharest');
    expect(regionHintFrom('x'.repeat(64))).toBe('x'.repeat(64));
    expect(regionHintFrom('x'.repeat(65))).toBeUndefined();
    expect(regionHintFrom('')).toBeUndefined();
    expect(regionHintFrom(undefined)).toBeUndefined();
    expect(regionHintFrom(42)).toBeUndefined();
  });

  it('getRegionHint applies the bound to what Intl reports, and survives Intl throwing', () => {
    const fake = (timeZone: unknown) => ({ resolvedOptions: () => ({ timeZone }) }) as unknown as Intl.DateTimeFormat;
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => fake('y'.repeat(200)));
    expect(getRegionHint()).toBeUndefined();
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => fake('Asia/Tokyo'));
    expect(getRegionHint()).toBe('Asia/Tokyo');
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => { throw new Error('no Intl'); });
    expect(getRegionHint()).toBeUndefined();
  });
});

describe('PendingBlocks', () => {
  const b = (hash: string, previousHash: string) => ({ hash, previousHash });

  it('releases the children of a parent once, in arrival order', () => {
    const q = new PendingBlocks<ReturnType<typeof b>>();
    q.add(b('c1', 'p'), 0);
    q.add(b('c2', 'p'), 1);
    expect(q.take('p')?.map((x) => x.hash)).toEqual(['c1', 'c2']);
    expect(q.take('p')).toBeUndefined();
  });

  it('expires entries older than the TTL on the next enqueue', () => {
    const q = new PendingBlocks<ReturnType<typeof b>>();
    q.add(b('old', 'p1'), 0);
    q.add(b('new', 'p2'), PENDING_BLOCK_TTL_MS + 1);
    expect(q.take('p1')).toBeUndefined();
    expect(q.size).toBe(1);
  });
});

describe('BoundedSeen', () => {
  it('forgets the oldest key past its cap', () => {
    const s = new BoundedSeen(3);
    for (const k of ['a', 'b', 'c', 'd']) s.add(k);
    expect(s.size).toBe(3);
    expect(s.has('a')).toBe(false);
    expect(s.has('d')).toBe(true);
  });
});

describe('inboxSignalPayload', () => {
  it('is the exact string signer and verifier agree on', () => {
    expect(inboxSignalPayload('h', 's', 'r', 5)).toBe('inbox:h:s:r:5');
  });
});

describe('dialOrder', () => {
  it('circuit addrs via each OTHER connection first, then the received addrs', () => {
    expect(dialOrder('peer', ['r1', 'peer', 'r2'], ['/addr'])).toEqual([
      '/p2p/r1/p2p-circuit/p2p/peer', '/p2p/r2/p2p-circuit/p2p/peer', '/addr',
    ]);
  });
});

describe('discoveryRetryDelay', () => {
  it('retries on the schedule while nothing is found, then stops', () => {
    expect(PROVIDER_DISCOVERY_RETRIES_MS.map((_, i) => discoveryRetryDelay(0, i))).toEqual(PROVIDER_DISCOVERY_RETRIES_MS);
    expect(discoveryRetryDelay(0, PROVIDER_DISCOVERY_RETRIES_MS.length)).toBeUndefined();
    expect(discoveryRetryDelay(1, 0)).toBeUndefined();
  });
});

describe('legacyConflictApproval', () => {
  const blocks: Record<string, { timestamp: number }> = { early: { timestamp: 1 }, tie: { timestamp: 5 } };
  it('locked is rejected; an earlier sibling wins; ties go to the lower hash', () => {
    expect(legacyConflictApproval({ hash: 'm', timestamp: 5 }, true, [], () => undefined)).toBe(false);
    expect(legacyConflictApproval({ hash: 'm', timestamp: 5 }, false, ['early'], (h) => blocks[h])).toBe(false);
    expect(legacyConflictApproval({ hash: 'z', timestamp: 5 }, false, ['tie'], (h) => blocks[h])).toBe(false);
    expect(legacyConflictApproval({ hash: 'a', timestamp: 5 }, false, ['tie', 'missing'], (h) => blocks[h])).toBe(true);
  });
});

describe('account records', () => {
  it('our published record carries no balance or nonce — balance is chain state', () => {
    const rec = ownAccountRecord({ username: 'u', pub: 'p', balance: 9, nonce: 3, createdAt: 1, faceMapHash: 'f' });
    expect('balance' in rec).toBe(false);
    expect('nonce' in rec).toBe(false);
    expect(accountRecordPayload(rec)).toBe('account:p:u:1:f');
  });

  it('a stored record maps with defaults and only truthy optionals', () => {
    expect(ledgerAccountFrom({ pqPub: 'q', pinSalt: '' }, 'u', 'p')).toEqual({
      username: 'u', pub: 'p', balance: 0, nonce: 0, createdAt: 0, faceMapHash: '',
      linkedAnchor: undefined, pqPub: 'q', pqKemPub: undefined, pinSalt: undefined, pinVerifier: undefined,
    });
  });
});
