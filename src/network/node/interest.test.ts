import { describe, expect, it } from 'vitest';
import type { Block } from '../../engine/core/block';
import { ASKED_MS, HUMAN_QUESTIONS, Interest, MAX_ASKED } from './interest';

const block = (fields: Partial<Block>) => ({ accountId: 'stranger', index: 3, type: 'update', hash: 'h', ...fields }) as Block;
const interest = (held: string[] = []) => new Interest({ isLocal: p => p === 'me', isHeld: p => held.includes(p) });

describe('which gossiped blocks a node takes', () => {
  it('its own, held and asked accounts\', its own devices\', and transfers to it as a wake-up only', () => {
    const i = interest(['friend']);
    i.ask('asked', 0);
    expect(i.wants(block({}), 1)).toBeUndefined();
    for (const accountId of ['me', 'friend', 'asked']) expect(i.wants(block({ accountId }), 1)).toBe('chain');
    expect(i.wants(block({ type: 'sub-open', index: 0, parent: 'me' }), 1)).toBe('chain');
    expect(i.wants(block({ type: 'sub-open', index: 0, parent: 'friend' }), 1)).toBeUndefined();
    for (const type of ['send', 'nft-send'] as const) {
      expect(i.wants(block({ type, recipient: 'me' }), 1)).toBe('inbound');
      expect(i.wants(block({ type, recipient: 'friend' }), 1)).toBeUndefined();
      expect(i.wants(block({ type, recipient: 'me', accountId: 'asked' }), 1)).toBe('chain');
    }
    expect(i.wants(block({ type: 'receive', recipient: 'me' }), 1)).toBeUndefined();
  });

  it('asked accounts end by time and by number, the oldest first; asking again renews', () => {
    const i = interest();
    for (let n = 0; n < 10_000; n++) i.ask(`a${n}`, 0);
    expect(i.size).toBe(MAX_ASKED);
    expect(i.wants(block({ accountId: 'a0' }), 1)).toBeUndefined();
    i.ask(`a${10_000 - MAX_ASKED}`, 1);      // the oldest left: now the youngest
    i.ask('one more', 1);
    expect(i.wants(block({ accountId: `a${10_000 - MAX_ASKED}` }), 2)).toBe('chain');
    expect(i.wants(block({ accountId: `a${10_001 - MAX_ASKED}` }), 2)).toBeUndefined();
    expect(i.wants(block({ accountId: 'a9999' }), ASKED_MS)).toBeUndefined();
    i.ask('late', 2 * ASKED_MS);
    expect(i.size).toBe(1);
  });

  it('our own and held accounts take no place', () => {
    const i = interest(['friend']);
    i.ask('me'); i.ask('friend');
    expect(i.size).toBe(0);
  });

  it('who is behind an account is asked a few times a pull, and never for one not asked for', () => {
    const i = interest();
    expect(i.mayQuestion('a')).toBe(false);
    i.ask('a', 0);
    expect(Array.from({ length: 9 }, () => i.mayQuestion('a')).filter(Boolean)).toHaveLength(HUMAN_QUESTIONS);
    i.ask('a', 1);
    expect(i.mayQuestion('a')).toBe(true);
  });
});
