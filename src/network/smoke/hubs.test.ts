import { describe, it, expect } from 'vitest';
import { GossipSubHub, webrtcSignalTopic, type GossipSubAdapter } from './hubs';

function fakeAdapter(peerId: string) {
  const target = new EventTarget();
  const published: { topic: string; data: Uint8Array }[] = [];
  const subscribed: string[] = [];
  const adapter: GossipSubAdapter = {
    peerId, networkId: 'testnet',
    publish: (topic, data) => { published.push({ topic, data }); },
    subscribe: (topic) => { subscribed.push(topic); },
    addEventListener: (e, h) => target.addEventListener(e, h),
    removeEventListener: (e, h) => target.removeEventListener(e, h),
  };
  const deliver = (topic: string, body: unknown) =>
    target.dispatchEvent(new CustomEvent('message', { detail: { topic, data: new TextEncoder().encode(JSON.stringify(body)) } }));
  return { adapter, published, subscribed, deliver };
}

describe('GossipSubHub signalling', () => {
  it('subscribes to its own topic and publishes to the target peer topic', () => {
    const { adapter, published, subscribed } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    expect(subscribed).toEqual([webrtcSignalTopic('testnet', 'me')]);
    hub.send({ to: 'them', data: { sdp: 1 } });
    expect(published[0].topic).toBe('neuronchain/testnet/ws/them');
    expect(JSON.parse(new TextDecoder().decode(published[0].data))).toEqual({ from: 'me', to: 'them', data: { sdp: 1 } });
  });

  it('delivers only messages on its topic addressed to it, and stops after dispose', () => {
    const { adapter, deliver } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    const got: unknown[] = [];
    hub.receive(m => got.push(m.data));
    const mine = webrtcSignalTopic('testnet', 'me');
    deliver(mine, { from: 'x', to: 'me', data: 1 });
    deliver(mine, { from: 'x', to: 'someone-else', data: 2 });
    deliver(webrtcSignalTopic('testnet', 'other'), { from: 'x', to: 'me', data: 3 });
    deliver(mine, 'not json-object');
    hub.dispose();
    deliver(mine, { from: 'x', to: 'me', data: 4 });
    expect(got).toEqual([1]);
  });
});
