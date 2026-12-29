import { describe, it, expect, vi } from 'vitest';
import { RelayBases, checkRelayLivenessWith, RELAY_LIVENESS_INTERVAL_MS, type RelayLivenessDeps } from './relays';

const httpBase = (a: string) => (a.startsWith('/ip4/') ? `http://${a.split('/')[2]}:9092` : '');

function bases(known: string[], baked: string[]) {
  const sink = { recordRelaySeen: vi.fn(), markRelayFailed: vi.fn(async () => {}) };
  const rb = new RelayBases({
    knownRelayAddrs: () => known, bootstrapAddrs: () => baked, httpBase,
  }, sink);
  return { rb, sink };
}

describe('RelayBases', () => {
  it('same-origin first, known + baked deduplicated', () => {
    const { rb } = bases(['/ip4/1.1.1.1/tcp/9090', ''], ['/ip4/1.1.1.1/tcp/9090', '/ip4/2.2.2.2/tcp/9090']);
    expect(rb.bases()).toEqual(['', 'http://1.1.1.1:9092', 'http://2.2.2.2:9092']);
  });

  it('those the app was built with come before those somebody announced, when it matters', () => {
    const { rb } = bases(['/ip4/3.3.3.3/tcp/9090', '/ip4/2.2.2.2/tcp/9090'], ['/ip4/1.1.1.1/tcp/9090', '/ip4/2.2.2.2/tcp/9090']);
    expect(rb.bakedFirst()).toEqual(['', 'http://1.1.1.1:9092', 'http://2.2.2.2:9092', 'http://3.3.3.3:9092']);
  });

  it('reports a base outcome against the multiaddr it came from', () => {
    const { rb, sink } = bases(['/ip4/1.1.1.1/tcp/9090'], []);
    rb.bases();
    rb.report('http://1.1.1.1:9092', true);
    rb.report('http://1.1.1.1:9092', false);
    expect(sink.recordRelaySeen).toHaveBeenCalledWith('/ip4/1.1.1.1/tcp/9090');
    expect(sink.markRelayFailed).toHaveBeenCalledWith('/ip4/1.1.1.1/tcp/9090');
  });

  it('never reports the same-origin base, or one it did not hand out', () => {
    const { rb, sink } = bases(['/ip4/1.1.1.1/tcp/9090'], []);
    rb.bases();
    rb.report('', false);
    rb.report('http://9.9.9.9:9092', false);
    expect(sink.markRelayFailed).not.toHaveBeenCalled();
  });
});

describe('checkRelayLivenessWith', () => {
  function deps(connected: string[], dialOk: (addr: string) => boolean) {
    const log: string[] = [];
    const d: RelayLivenessDeps = {
      relays: () => [
        { addr: 'a', peerId: 'pa', announcerPub: 'x' },
        { addr: 'b', peerId: 'pb', announcerPub: 'y' },
      ],
      connectedPeerIds: () => connected,
      dial: async (addr) => { log.push(`dial:${addr}`); if (!dialOk(addr)) throw new Error('no'); },
      upsert: async (addr) => { log.push(`up:${addr}`); },
      markFailed: async (addr) => { log.push(`fail:${addr}`); },
    };
    return { d, log };
  }

  it('confirms connected relays without dialling; dials the rest', async () => {
    const { d, log } = deps(['pa'], () => true);
    await checkRelayLivenessWith(d);
    expect(log).toEqual(['up:a', 'dial:b', 'up:b']);
  });

  it('a failed dial counts a failure and never confirms', async () => {
    const { d, log } = deps([], (a) => a === 'a');
    await checkRelayLivenessWith(d);
    expect(log).toEqual(['dial:a', 'up:a', 'dial:b', 'fail:b']);
  });

  it('runs every five minutes', () => {
    expect(RELAY_LIVENESS_INTERVAL_MS).toBe(5 * 60 * 1000);
  });
});
