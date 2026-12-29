import { describe, it, expect } from 'vitest';
import type { Block } from '../../engine/core/block.js';
import { storageEventFor, publishFeasibility } from './storage-blocks.js';

describe('storageEventFor', () => {
  const b = (x: Partial<Block>) => ({ accountId: 'p', ...x }) as Block;
  it('maps each storage type, ignores the rest', () => {
    expect(storageEventFor(b({ type: 'storage-register', storage: { capacityGB: 4 } as never })))
      .toEqual(['storage:registered', { pub: 'p', capacityGB: 4 }]);
    expect(storageEventFor(b({ type: 'storage-deregister' }))).toEqual(['storage:deregistered', { pub: 'p' }]);
    expect(storageEventFor(b({ type: 'storage-commit', storedBytes: 5 })))
      .toEqual(['storage:committed', { pub: 'p', storedBytes: 5 }]);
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
