import { describe, it, expect } from 'vitest';
import { gossipSubAdapter, type PubsubLike } from './peers';

describe('gossipSubAdapter', () => {
  it("counts a topic's subscribers from gossipsub, so the hub can hold a signal nobody would receive", () => {
    const pubsub = {
      publish: async () => ({ recipients: [] }), subscribe: () => {},
      getSubscribers: (t: string) => (t === 'known' ? ['relay'] : []),
      addEventListener: () => {}, removeEventListener: () => {},
    } satisfies PubsubLike;
    const a = gossipSubAdapter(pubsub, 'me', 'testnet');
    expect(a.subscribers?.('known')).toBe(1);
    expect(a.subscribers?.('unknown')).toBe(0);
  });
});
