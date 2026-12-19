import { describe, it, expect } from 'vitest';
import { TopicMirror, isMirrorable } from './topic-mirror';
import { PROTOCOL_VERSION } from './config';

// The client's own topic builders are checked against this in
// src/network/smoke/hubs.test.ts (they need browser types this config lacks).
const webrtcSignalTopic = (network: string, peer: string) => `neuronchain/${network}/ws/${peer}`;

describe('relay topic mirror', () => {
  it('mirrors the per-peer topics: smoke signal, inbox, shard', () => {
    expect(isMirrorable(webrtcSignalTopic('testnet', '12D3KooWAbc'), PROTOCOL_VERSION)).toBe(true);
    expect(isMirrorable(`neuronchain/${PROTOCOL_VERSION}/testnet/inbox/deadbeef`, PROTOCOL_VERSION)).toBe(true);
    expect(isMirrorable(`neuronchain/${PROTOCOL_VERSION}/mainnet/engine-blocks/7`, PROTOCOL_VERSION)).toBe(true);
  });

  it('mirrors nothing outside the namespace', () => {
    for (const t of ['other/topic', 'neuronchain/devnet/ws/x', 'neuronchain/testnet/ws/a/b', `neuronchain/testnet/ws/${'a'.repeat(129)}`]) {
      expect(isMirrorable(t, PROTOCOL_VERSION), t).toBe(false);
    }
  });

  it('subscribes once per topic, never to a fixed one, and refuses past the cap', () => {
    const fixed = `neuronchain/${PROTOCOL_VERSION}/testnet/relays`;
    const m = new TopicMirror(PROTOCOL_VERSION, new Set([fixed]), 2);
    expect(m.add(fixed)).toBe(false);
    expect(m.add(webrtcSignalTopic('testnet', 'a'))).toBe(true);
    expect(m.add(webrtcSignalTopic('testnet', 'a'))).toBe(false);
    expect(m.add(webrtcSignalTopic('testnet', 'b'))).toBe(true);
    expect(m.add(webrtcSignalTopic('testnet', 'c'))).toBe(false);
  });

  it('drops a topic once no peer subscribes — a session\'s signal topic does not outlive it', () => {
    const m = new TopicMirror(PROTOCOL_VERSION, new Set());
    const a = webrtcSignalTopic('testnet', 'a'), b = webrtcSignalTopic('testnet', 'b');
    m.add(a); m.add(b);
    expect(m.sweep(t => (t === a ? 1 : 0))).toEqual([b]);
    expect(m.size).toBe(1);
    expect(m.add(b)).toBe(true);   // re-mirrored if a peer subscribes again
  });
});
