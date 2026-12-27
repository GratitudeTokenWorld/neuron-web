import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  GossipSubHub, RelayHub, webrtcSignalTopic, SIGNAL_GAP_MS, MAX_HELD_SIGNALS, SUBSCRIBER_WAIT_MS, MAX_WAITING_TARGETS, MAX_WAITING_SIGNALS, MAX_WAITING_BYTES,
  type GossipSubAdapter,
} from './hubs';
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
    expect(JSON.parse(new TextDecoder().decode(published[0].data))).toMatchObject({ from: 'me', to: 'them', seq: 0, data: { sdp: 1 } });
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

describe('GossipSubHub — the sender\'s order survives gossip reordering', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** What `sender` published to `me`, as the envelopes it put on the wire. */
  function sentBy(sender: string, me: string, signals: unknown[]) {
    const { adapter, published } = fakeAdapter(sender);
    const hub = new GossipSubHub(adapter);
    for (const data of signals) hub.send({ to: me, data });
    return published.map(p => JSON.parse(new TextDecoder().decode(p.data)) as Record<string, unknown>);
  }

  it('a candidate that overtakes its description on the wire is still handed on after it', async () => {
    // MEASURED in T9 (2026-12-20): through the relay the answer and the
    // candidate behind it arrived in the same millisecond, candidate first, and
    // smoke dropped the candidate ("remote description was null").
    const wire = sentBy('a', 'me', [{ type: 'description' }, { type: 'candidate', n: 1 }, { type: 'candidate', n: 2 }]);
    const { adapter, deliver } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    const got: unknown[] = [];
    hub.receive(m => { got.push(m.data); });
    const mine = webrtcSignalTopic('testnet', 'me');
    deliver(mine, wire[2], 'a');
    deliver(mine, wire[1], 'a');
    await flush();
    expect(got).toEqual([]);                       // nothing may go before the description
    expect(hub.heldSignals).toBe(2);
    deliver(mine, wire[0], 'a');
    await flush();
    expect(got).toEqual([{ type: 'description' }, { type: 'candidate', n: 1 }, { type: 'candidate', n: 2 }]);
    expect(hub.heldSignals).toBe(0);
    // The envelope fields are the hub's: smoke never sees them.
    expect(Object.keys(wire[0]).sort()).toEqual(['data', 'from', 'seq', 'sid', 'to']);
  });

  it('a signal that never arrives holds the rest back for SIGNAL_GAP_MS, not forever; a straggler still goes', async () => {
    vi.useFakeTimers();
    const wire = sentBy('a', 'me', ['lost', 'b', 'c', 'd']);
    const { adapter, deliver } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    const got: unknown[] = [];
    hub.receive(m => { got.push(m.data); });
    const mine = webrtcSignalTopic('testnet', 'me');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    deliver(mine, wire[2], 'a');
    deliver(mine, wire[1], 'a');
    await vi.advanceTimersByTimeAsync(SIGNAL_GAP_MS - 1);
    expect(got).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual(['b', 'c']);
    expect(warn).toHaveBeenCalledTimes(1);
    deliver(mine, wire[3], 'a');                    // in order after the gap: at once
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toEqual(['b', 'c', 'd']);
    deliver(mine, wire[0], 'a');                    // the lost one, late: handed on, not dropped
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toEqual(['b', 'c', 'd', 'lost']);
    warn.mockRestore();
  });

  it('a restarted sender (new sid) starts its count again; unsequenced signals go as they come; senders do not wait on each other', async () => {
    const first = sentBy('a', 'me', ['a0', 'a1']);
    const restarted = sentBy('a', 'me', ['r0', 'r1']);
    const fromB = sentBy('b', 'me', ['b0', 'b1']);
    const { adapter, deliver } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    const got: unknown[] = [];
    hub.receive(m => { got.push(m.data); });
    const mine = webrtcSignalTopic('testnet', 'me');
    deliver(mine, first[0], 'a');
    deliver(mine, first[1], 'a');
    deliver(mine, fromB[1], 'b');                   // held: b0 not here yet
    deliver(mine, restarted[1], 'a');               // a's new incarnation: held behind r0
    deliver(mine, { from: 'a', to: 'me', data: 'legacy' }, 'a');
    await flush();
    expect(got).toEqual(['a0', 'a1', 'legacy']);
    deliver(mine, restarted[0], 'a');
    deliver(mine, fromB[0], 'b');
    await flush();
    // Each sender in its own order; two senders' chains may interleave.
    expect(got.filter(x => String(x).startsWith('r'))).toEqual(['r0', 'r1']);
    expect(got.filter(x => String(x).startsWith('b'))).toEqual(['b0', 'b1']);
    expect(got).toHaveLength(7);
  });

  it('a sender cannot make the hub hold without bound: past MAX_HELD_SIGNALS arrivals go as they come', async () => {
    vi.useFakeTimers();
    const { adapter, deliver } = fakeAdapter('me');
    const hub = new GossipSubHub(adapter);
    const got: unknown[] = [];
    hub.receive(m => { got.push(m.data); });
    const mine = webrtcSignalTopic('testnet', 'me');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 1; i <= MAX_HELD_SIGNALS + 10; i++) deliver(mine, { from: 'm', to: 'me', sid: 'x', seq: i, data: i }, 'm');
    await vi.advanceTimersByTimeAsync(0);
    expect(hub.heldSignals).toBe(MAX_HELD_SIGNALS);
    expect(got).toHaveLength(10);
    await vi.advanceTimersByTimeAsync(SIGNAL_GAP_MS);
    expect(hub.heldSignals).toBe(0);
    expect(got).toHaveLength(MAX_HELD_SIGNALS + 10);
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

describe('GossipSubHub — a first signal waits until gossip knows someone forwards the topic', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** An adapter whose gossip knows `subs` subscribers per topic; `learn` is the relay's subscription arriving. */
  function gossip(peerId = 'me') {
    const base = fakeAdapter(peerId);
    const target = new EventTarget();
    const subs = new Map<string, number>();
    const listening = new Set<EventListener>();   // subscription-change listeners still attached
    const adapter: GossipSubAdapter = {
      ...base.adapter,
      subscribers: (topic) => subs.get(topic) ?? 0,
      addEventListener: (e, h) => {
        if (e === 'subscription-change') { listening.add(h); target.addEventListener(e, h); } else base.adapter.addEventListener(e, h);
      },
      removeEventListener: (e, h) => {
        if (e === 'subscription-change') { listening.delete(h); target.removeEventListener(e, h); } else base.adapter.removeEventListener(e, h);
      },
    };
    const learn = (topic: string) => { subs.set(topic, 1); target.dispatchEvent(new Event('subscription-change')); };
    const seqs = () => base.published.map(p => (JSON.parse(new TextDecoder().decode(p.data)) as { data: unknown }).data);
    return { adapter, published: base.published, learn, seqs, subs, listening };
  }
  const them = webrtcSignalTopic('testnet', 'them');

  it('holds the offer and what follows it, then publishes them in order the moment the subscription is known', async () => {
    vi.useFakeTimers();
    const { adapter, learn, seqs } = gossip();
    const hub = new GossipSubHub(adapter);
    hub.send({ to: 'them', data: 'offer' });
    hub.send({ to: 'them', data: 'cand1' });
    hub.send({ to: 'them', data: 'cand2' });
    expect(seqs()).toEqual([]);                    // published now, these would reach nobody
    expect(hub.waitingTargets).toBe(1);
    await vi.advanceTimersByTimeAsync(40);
    learn(webrtcSignalTopic('testnet', 'other'));  // another topic: still waiting
    expect(seqs()).toEqual([]);
    learn(them);
    expect(seqs()).toEqual(['offer', 'cand1', 'cand2']);
    expect(hub.waitingTargets).toBe(0);
    expect(vi.getTimerCount()).toBe(0);            // the release took its fallback timer with it
    hub.send({ to: 'them', data: 'cand3' });       // known now: at once
    expect(seqs()).toEqual(['offer', 'cand1', 'cand2', 'cand3']);
  });

  it('a target nobody forwards gets its signals after SUBSCRIBER_WAIT_MS, as today, and leaves no state behind', async () => {
    vi.useFakeTimers();
    const { adapter, seqs } = gossip();
    const hub = new GossipSubHub(adapter);
    hub.send({ to: 'them', data: 'offer' });
    await vi.advanceTimersByTimeAsync(SUBSCRIBER_WAIT_MS - 1);
    expect(seqs()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(seqs()).toEqual(['offer']);
    expect(hub.waitingTargets).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is bounded: past MAX_WAITING_TARGETS a new target goes at once; MAX_WAITING_SIGNALS for one target releases them', () => {
    vi.useFakeTimers();
    const { adapter, published } = gossip();
    const hub = new GossipSubHub(adapter);
    for (let i = 0; i < MAX_WAITING_TARGETS; i++) hub.send({ to: `t${i}`, data: i });
    expect(hub.waitingTargets).toBe(MAX_WAITING_TARGETS);
    expect(published).toHaveLength(0);
    hub.send({ to: 'one-more', data: 'x' });
    expect(published).toHaveLength(1);
    for (let i = 1; i < MAX_WAITING_SIGNALS; i++) hub.send({ to: 't0', data: i });
    expect(published).toHaveLength(1 + MAX_WAITING_SIGNALS);
    expect(hub.waitingTargets).toBe(MAX_WAITING_TARGETS - 1);
  });

  it('dispose drops what waits and its timers; an adapter that cannot tell subscribers never holds', async () => {
    vi.useFakeTimers();
    const { adapter, published, learn, listening } = gossip();
    const hub = new GossipSubHub(adapter);
    hub.send({ to: 'them', data: 'offer' });
    expect(listening.size).toBe(1);
    hub.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(hub.waitingTargets).toBe(0);
    expect(listening.size).toBe(0);                // else pubsub keeps a dead hub and calls it on every change
    learn(them);
    await vi.advanceTimersByTimeAsync(SUBSCRIBER_WAIT_MS);
    expect(published).toHaveLength(0);
    const plain = fakeAdapter('me');
    new GossipSubHub(plain.adapter).send({ to: 'them', data: 'offer' });
    expect(plain.published).toHaveLength(1);
  });

  it('an adapter whose subscriber count throws is treated as served: nothing is held', () => {
    vi.useFakeTimers();
    const { adapter, published } = gossip();
    const hub = new GossipSubHub({ ...adapter, subscribers: () => { throw new Error('not started'); } });
    hub.send({ to: 'them', data: 'offer' });
    expect(published).toHaveLength(1);
    expect(hub.waitingTargets).toBe(0);
  });

  it('caps the bytes held: 64 KB storage messages stop waiting past MAX_WAITING_BYTES, in order, and the cap frees on release', async () => {
    vi.useFakeTimers();
    const { adapter, seqs } = gossip();
    const hub = new GossipSubHub(adapter);
    const big = (i: number) => ({ i, pad: 'x'.repeat(64_000) });
    const n = Math.floor(MAX_WAITING_BYTES / 64_100);       // whole messages that fit under the cap
    for (let i = 0; i < n; i++) hub.send({ to: `t${i}`, data: big(i) });
    expect(seqs()).toHaveLength(0);
    hub.send({ to: 'over', data: big(n) });                  // a new target past the cap: at once
    expect(seqs()).toHaveLength(1);
    hub.send({ to: 't0', data: big(n + 1) });                // an existing one past the cap: released with what it held, in order
    expect(seqs().slice(1).map(d => (d as { i: number }).i)).toEqual([0, n + 1]);
    hub.send({ to: 'fresh', data: big(n + 2) });             // room again
    expect(seqs()).toHaveLength(3);
    expect(hub.waitingTargets).toBe(n);
    await vi.advanceTimersByTimeAsync(SUBSCRIBER_WAIT_MS);
    expect(hub.waitingTargets).toBe(0);
  });
});
