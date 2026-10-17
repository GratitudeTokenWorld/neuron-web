import { describe, it, expect } from 'vitest';
import type { Block } from '../../engine/core/block.js';
import { GB_BYTES, FREE_TIER_BYTES } from '../../engine/content/storage-settlement.js';
import { buildSettlePayload, settlePayable, storageEventFor, publishFeasibility } from './storage-blocks.js';

const credit = (payableBytes: number) => ({ payableBytes, distinctReaders: 3, reason: 'r' });

describe('buildSettlePayload', () => {
  it('clamps and floors storedBytes, omits empty roots', () => {
    const p = buildSettlePayload([], 7, { storedBytes: -5.5, publishRoot: '' });
    expect(p).toEqual({ periodIndex: 7, receipts: [], storedBytes: 0 });
    expect(buildSettlePayload([], 1, { storedBytes: 10.9, serviceRoot: 's' })).toEqual(
      { periodIndex: 1, receipts: [], serviceRoot: 's', storedBytes: 10 });
  });
});

describe('settlePayable', () => {
  it('nothing credited → the credit reason', () => {
    expect(settlePayable({ payableBytes: 0, distinctReaders: 0, reason: 'no readers' }, buildSettlePayload([], 0), 0))
      .toEqual({ error: 'Nothing payable: no readers' });
  });

  it('pays milli-UNIT per GB, never bytes', () => {
    expect(settlePayable(credit(GB_BYTES), buildSettlePayload([], 0), 0)).toEqual({ amount: 1000n });
  });

  it('burn above the free tier exceeding the mint writes nothing', () => {
    const r = settlePayable(credit(GB_BYTES), buildSettlePayload([], 0, { storedBytes: FREE_TIER_BYTES + GB_BYTES }), 0);
    expect(r).toEqual({ error: 'Nothing payable: storage burn 10000 exceeds service credit 1000' });
  });
});

describe('storageEventFor', () => {
  const b = (x: Partial<Block>) => ({ accountId: 'p', ...x }) as Block;
  it('maps each storage type, ignores the rest', () => {
    expect(storageEventFor(b({ type: 'storage-register', storage: { capacityGB: 4 } as never })))
      .toEqual(['storage:registered', { pub: 'p', capacityGB: 4 }]);
    expect(storageEventFor(b({ type: 'storage-deregister' }))).toEqual(['storage:deregistered', { pub: 'p' }]);
    expect(storageEventFor(b({ type: 'storage-settle', amount: 9n, storage: { periodIndex: 2, receipts: [1, 2] } as never })))
      .toEqual(['storage:settled', { pub: 'p', amount: 9, periodIndex: 2, readers: 2 }]);
    expect(storageEventFor(b({ type: 'send' }))).toBeNull();
  });
});

describe('publishFeasibility', () => {
  it('counts live providers with room, warns below minCopies', () => {
    const free: Record<string, number> = { a: 100, b: 10, c: 100 };
    const live = [{ pub: 'a' }, { pub: 'b' }, { pub: 'c' }];
    expect(publishFeasibility(live, p => free[p]!, 50, 2)).toEqual(
      { feasible: true, providersWithCapacity: 2, activeProviders: 3, warning: undefined });
    const r = publishFeasibility(live, p => free[p]!, 50, 3);
    expect(r.feasible).toBe(false);
    expect(r.warning).toContain('Only 2 live provider(s)');
  });
});
