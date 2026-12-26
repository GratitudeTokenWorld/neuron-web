import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { OPEN_WITHIN_MS, adaptPeerConnection, installRtcGlobals } from './rtc-adapter';

/** Behaves as node-datachannel 0.32.3's polyfill does where the adapter matters. */
class FakePeer extends EventTarget {
  state = 'new';
  ice = 'new';
  calls: unknown[] = [];
  constructor(readonly config?: unknown) { super(); }
  get connectionState() { return this.state; }
  get iceConnectionState() { return this.ice; }
  createDataChannel(label: string, init?: unknown) { this.calls.push([label, init]); return { label }; }
  async setLocalDescription(d?: unknown) { this.calls.push(['setLocalDescription', d]); }
  async setRemoteDescription(d: unknown) { this.calls.push(['setRemoteDescription', d]); }
  async addIceCandidate(c: unknown) { this.calls.push(['addIceCandidate', c]); }
  close() { this.state = 'closed'; }
  move(state: string, ice = this.ice) {
    this.state = state; this.ice = ice;
    this.dispatchEvent(new Event('connectionstatechange'));
  }
}
const Base = FakePeer as unknown as Parameters<typeof adaptPeerConnection>[0];
const make = (config?: RTCConfiguration, options = {}) => {
  const pc = new (adaptPeerConnection(Base, options))(config);
  return { pc, fake: pc as unknown as FakePeer };
};

describe('adaptPeerConnection', () => {
  it('asks for negotiation once, after the caller could listen', async () => {
    const { pc, fake } = make();
    const seen = vi.fn();
    const init = { ordered: true, maxRetransmits: 16 };
    expect(pc.createDataChannel('5891', init).label).toBe('5891');
    pc.addEventListener('negotiationneeded', seen);
    pc.createDataChannel('5891', init);
    await Promise.resolve();
    pc.createDataChannel('5891', init);
    await Promise.resolve();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(fake.calls[0]).toEqual(['5891', init]);
  });

  it('never asks when only answering', async () => {
    const { pc, fake } = make();
    const seen = vi.fn();
    pc.addEventListener('negotiationneeded', seen);
    fake.move('connected', 'connected');
    await Promise.resolve();
    expect(seen).not.toHaveBeenCalled();
  });

  it('does not pass setLocalDescription on', async () => {
    const { pc, fake } = make();
    await pc.setLocalDescription({ type: 'offer', sdp: '' });
    expect(fake.calls).toEqual([]);
  });

  it.each(['closed', 'failed'])('reports a %s connection as disconnected, with the event smoke waits for', (end) => {
    const { pc, fake } = make();
    const seen: string[] = [];
    pc.addEventListener('iceconnectionstatechange', () => seen.push(pc.iceConnectionState));
    fake.move('connected', 'connected');
    expect(pc.iceConnectionState).toBe('connected');
    expect(seen).toEqual([]);
    fake.move(end, 'connected');
    expect(seen).toEqual(['disconnected']);
  });

  describe('a connection that never opens', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const states = (pc: RTCPeerConnection) => {
      const seen: string[] = [];
      pc.addEventListener('iceconnectionstatechange', () => seen.push(pc.iceConnectionState));
      return seen;
    };
    const signs: [string, (pc: RTCPeerConnection) => unknown][] = [
      ['a candidate without its offer', (pc) => pc.addIceCandidate({ candidate: 'x', sdpMid: '0' })],
      ['an offer', (pc) => pc.setRemoteDescription({ type: 'offer', sdp: '' })],
      ['our own dial', (pc) => pc.createDataChannel('5891')],
    ];
    it.each(signs)('is given up after %s', (_, sign) => {
      const { pc } = make(); const seen = states(pc);
      sign(pc);
      vi.advanceTimersByTime(OPEN_WITHIN_MS - 1);
      expect(seen).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(seen).toEqual(['disconnected']);
    });

    it('is left alone when it opened, was closed, or nobody ever called', () => {
      const open = make(); const closed = make(); const idle = make();
      const seen = [open, closed, idle].map(({ pc }) => states(pc));
      for (const { pc } of [open, closed]) pc.createDataChannel('5891');
      open.fake.move('connected', 'connected');
      closed.pc.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(OPEN_WITHIN_MS * 2);
      expect(seen).toEqual([[], [], []]);
    });
  });

  it('adds the operator settings to the ICE configuration', () => {
    const iceServers = [{ urls: ['stun:relay.example:3478'] }];
    const { fake } = make({ iceServers }, { bindAddress: '127.0.0.1', portRangeBegin: 40000, portRangeEnd: 40100 });
    expect(fake.config).toEqual({ iceServers, bindAddress: '127.0.0.1', portRangeBegin: 40000, portRangeEnd: 40100 });
  });
});

describe('installRtcGlobals', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sets the class and a navigator only where there is none', () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    vi.stubGlobal('navigator', undefined);
    installRtcGlobals(Base);
    expect(new RTCPeerConnection()).toBeInstanceOf(FakePeer);
    expect(navigator.userAgent).toBe('node');
    const own = { userAgent: 'Node.js/24' };
    vi.stubGlobal('navigator', own);
    installRtcGlobals(Base);
    expect(navigator).toBe(own);
  });
});
