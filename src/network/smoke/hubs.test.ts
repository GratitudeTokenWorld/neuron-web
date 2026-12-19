import { describe, it, expect, vi, afterEach } from 'vitest';
import { GossipSubHub, RelayHub, webrtcSignalTopic, type GossipSubAdapter } from './hubs';
import { verifyHubRegister } from './hub-register';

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
  /** `publisher`: the gossip message's authenticated `from` (absent = unsigned). */
  const deliver = (topic: string, body: unknown, publisher?: string) =>
    target.dispatchEvent(new CustomEvent('message', { detail: {
      topic, data: new TextEncoder().encode(JSON.stringify(body)),
      ...(publisher === undefined ? {} : { type: 'signed', from: { toString: () => publisher } }),
    } }));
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

  it('delivers only messages on its topic addressed to it, and stops after dispose', async () => {
    const { adapter, deliver } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    const got: unknown[] = [];
    hub.receive(m => got.push(m.data));
    const mine = webrtcSignalTopic('testnet', 'me');
    deliver(mine, { from: 'x', to: 'me', data: 1 }, 'x');
    deliver(mine, { from: 'x', to: 'someone-else', data: 2 }, 'x');
    deliver(webrtcSignalTopic('testnet', 'other'), { from: 'x', to: 'me', data: 3 }, 'x');
    deliver(mine, 'not json-object', 'x');
    await flush();
    hub.dispose();
    deliver(mine, { from: 'x', to: 'me', data: 4 }, 'x');
    await flush();
    expect(got).toEqual([1]);
  });

  it("drops a signal whose `from` is not the gossip's authenticated publisher (an answer in another peer's name)", async () => {
    const { adapter, deliver } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    const got: unknown[] = [];
    hub.receive(m => got.push(m.data));
    const mine = webrtcSignalTopic('testnet', 'me');
    deliver(mine, { from: 'provider', to: 'me', data: 'spoofed-answer' }, 'mallory');
    deliver(mine, { from: 'provider', to: 'me', data: 'unsigned' });
    deliver(mine, { from: 'provider', to: 'me', data: 'real-answer' }, 'provider');
    await flush();
    expect(got).toEqual(['real-answer']);
  });

  it('hands one sender\'s signals on in order, each after the last settled — a candidate never overtakes its description (D8)', async () => {
    const { adapter, deliver } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    const events: string[] = [];
    let release!: () => void;
    const descriptionApplied = new Promise<void>(r => { release = r; });
    hub.receive(async (m) => {
      const d = m.data as { type: string };
      events.push(`start ${m.from}:${d.type}`);
      if (d.type === 'description' && m.from === 'a') await descriptionApplied;   // setRemoteDescription, slow
      if (d.type === 'bad') throw new Error('smoke threw');
      events.push(`end ${m.from}:${d.type}`);
    });
    const mine = webrtcSignalTopic('testnet', 'me');
    deliver(mine, { from: 'a', to: 'me', data: { type: 'description' } }, 'a');
    deliver(mine, { from: 'a', to: 'me', data: { type: 'candidate' } }, 'a');
    deliver(mine, { from: 'b', to: 'me', data: { type: 'candidate' } }, 'b');     // another sender is not held up
    await flush();
    expect(events).toEqual(['start a:description', 'start b:candidate', 'end b:candidate']);
    expect(hub.pendingSenders).toBe(1);   // a's candidate waits behind its description
    release();
    await flush();
    expect(events.slice(3)).toEqual(['end a:description', 'start a:candidate', 'end a:candidate']);
    // A handler that throws neither surfaces as an unhandled rejection nor stops the chain.
    deliver(mine, { from: 'a', to: 'me', data: { type: 'bad' } }, 'a');
    deliver(mine, { from: 'a', to: 'me', data: { type: 'candidate' } }, 'a');
    await flush();
    expect(events.slice(-2)).toEqual(['start a:candidate', 'end a:candidate']);
    expect(hub.pendingSenders).toBe(0);   // drained chains are removed
  });
});

const flush = () => new Promise(r => setTimeout(r, 0));

/** The relay's /smoke-hub as the client sees it (relay/smoke-hub.test.ts drives the real one). */
class FakeHubSocket {
  static readonly OPEN = 1;
  static last: FakeHubSocket | null = null;
  readyState = 0;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeHubSocket.last = this;
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
  /** A frame from the hub. */
  deliver(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

describe('RelayHub — proving its address to /smoke-hub', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("registers only in answer to the hub's challenge, signed by the address's own key over that nonce", async () => {
    vi.stubGlobal('WebSocket', FakeHubSocket);
    const hub = new RelayHub('ws://hub/smoke-hub');
    const sock = FakeHubSocket.last!;
    await new Promise(r => setTimeout(r, 0));          // open fired
    sock.deliver({ type: 'challenge', nonce: 'nonce-1' });
    const address = await hub.address();
    expect(address).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(sock.sent).toHaveLength(1);
    const reg = JSON.parse(sock.sent[0]) as { type: string; address: string; signature: string };
    expect(reg).toMatchObject({ type: 'register', address });
    expect(verifyHubRegister(address, 'nonce-1', reg.signature)).toBe(true);
    expect(verifyHubRegister(address, 'nonce-2', reg.signature)).toBe(false);

    const got: unknown[] = [];
    hub.receive(m => got.push(m.data));
    sock.deliver({ to: address, from: 'peer', data: 'offer' });
    expect(got).toEqual(['offer']);
  });

  it('mints a fresh address per connection', async () => {
    vi.stubGlobal('WebSocket', FakeHubSocket);
    const addrs: string[] = [];
    for (let i = 0; i < 2; i++) {
      const hub = new RelayHub('ws://hub/smoke-hub');
      FakeHubSocket.last!.deliver({ type: 'challenge', nonce: `n${i}` });
      addrs.push(await hub.address());
    }
    expect(addrs[0]).not.toBe(addrs[1]);
  });
});

describe('the signal topic crosses the relays', () => {
  it('is one the relay mirrors — since D8 deleted the peer dials it has no other path', async () => {
    const { isMirrorable } = await import('../../../relay/topic-mirror');
    const { PROTOCOL_VERSION } = await import('../p2p/topics');
    expect(isMirrorable(webrtcSignalTopic('testnet', '12D3KooWAbc'), PROTOCOL_VERSION)).toBe(true);
    expect(isMirrorable(webrtcSignalTopic('mainnet', '12D3KooWAbc'), PROTOCOL_VERSION)).toBe(true);
  });
});
