import { describe, it, expect } from 'vitest';
import { MAX_REPLICA_TARGET } from '../../engine/content/custody';
import { admitConfirmedHolder, MAX_CONFIRMED_PER_CID } from './confirmed-holders';
import { requestCids } from './payloads';

describe('admitConfirmedHolder', () => {
  const live = (...pubs: string[]) => (p: string) => pubs.includes(p);

  it('the cap is twice the replica cap — every holder that can count, plus as many lapsed', () => {
    expect(MAX_CONFIRMED_PER_CID).toBe(2 * MAX_REPLICA_TARGET);
  });

  it('admits freely below the cap, and a known holder is a no-op', () => {
    const s = new Set(['a']);
    expect(admitConfirmedHolder(s, 'a', live(), 2)).toEqual({ admitted: true, evicted: [] });
    expect(admitConfirmedHolder(s, 'b', live(), 2)).toEqual({ admitted: true, evicted: [] });
    expect([...s]).toEqual(['a', 'b']);
  });

  it('when full, a live newcomer replaces the OLDEST lapsed holder', () => {
    const s = new Set(['old-lapsed', 'live-1', 'new-lapsed']);
    const r = admitConfirmedHolder(s, 'fresh', live('live-1', 'fresh'), 3);
    expect(r).toEqual({ admitted: true, evicted: ['old-lapsed'] });
    expect([...s]).toEqual(['live-1', 'new-lapsed', 'fresh']);
  });

  it('when full, a lapsed newcomer displaces nothing', () => {
    const s = new Set(['lapsed', 'live-1']);
    expect(admitConfirmedHolder(s, 'junk', live('live-1'), 2)).toEqual({ admitted: false, evicted: [] });
    expect([...s]).toEqual(['lapsed', 'live-1']);
  });

  it('when full of live holders, the newcomer is refused — surplus is shed newest-first', () => {
    const s = new Set(['live-1', 'live-2']);
    expect(admitConfirmedHolder(s, 'live-3', live('live-1', 'live-2', 'live-3'), 2))
      .toEqual({ admitted: false, evicted: [] });
    expect([...s]).toEqual(['live-1', 'live-2']);
  });

  it('a set already over the cap (persisted before it) is brought back under it by lapsed holders only', () => {
    const s = new Set(['l1', 'l2', 'live-1', 'l3']);
    const r = admitConfirmedHolder(s, 'fresh', live('live-1', 'fresh'), 2);
    expect(r).toEqual({ admitted: true, evicted: ['l1', 'l2', 'l3'] });
    expect([...s]).toEqual(['live-1', 'fresh']);
  });
});

describe('requestCids — the CID list a cache/replace request signs over', () => {
  it('is [primary, ...additional], and undefined when any entry is not a non-empty string', () => {
    expect(requestCids('a', undefined)).toEqual(['a']);
    expect(requestCids('a', ['b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(requestCids('', ['b'])).toBeUndefined();
    expect(requestCids('a', 'b')).toBeUndefined();
    expect(requestCids('a', ['b', 42])).toBeUndefined();
    expect(requestCids('a', [''])).toBeUndefined();
  });
});
