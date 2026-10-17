import { describe, it, expect } from 'vitest';
import { selectAttesterCandidates, attesterBases, type RelayLike } from './attester-candidates';

const ORIGIN = 'app.example';
const deps = {
  peerIdOf: (addr: string) => addr.match(/\/p2p\/([A-Za-z0-9]+)/)?.[1] ?? '',
  // Mirrors account-resolver.relayHttpBase: our own hostname → '' (relative).
  httpBaseOf: (addr: string) => {
    const dns = addr.match(/\/dns4\/([^/]+)\//);
    if (dns) return dns[1] === ORIGIN ? '' : `https://${dns[1]}`;
    const ip = addr.match(/\/ip4\/([^/]+)\/tcp\/(\d+)\/ws/);
    return ip ? `http://${ip[1]}:${Number(ip[2]) + 2}` : '';
  },
};
const rec = (addr: string, extra: Partial<RelayLike> = {}): RelayLike =>
  ({ addr, peerId: deps.peerIdOf(addr), lastSeen: 1, failCount: 0, announcerPub: '', ...extra });

const BAKED_A = '/ip4/10.0.0.1/tcp/9090/ws/p2p/PeerA';
const BAKED_B = '/ip4/10.0.0.2/tcp/9090/ws/p2p/PeerB';
const ORIGIN_RELAY = `/dns4/${ORIGIN}/tcp/443/wss/http-path/relay-ws/p2p/PeerO`;

describe('selectAttesterCandidates', () => {
  it('never offers a gossip-learned relay as an attester', () => {
    const attacker = rec('/ip4/6.6.6.6/tcp/9090/ws/p2p/Evil', { signingPub: 'evil-key' });
    const out = selectAttesterCandidates([attacker], [BAKED_A, BAKED_B], deps);
    expect(out.map(r => r.addr)).toEqual([BAKED_A, BAKED_B]);
  });

  it('rebuilds baked records from the baked address, not a gossiped one with the same peerId', () => {
    // An attacker announces a BAKED peerId on its own address: the HTTP base
    // follows the address, so taking this record would leak the descriptor.
    const spoof = rec('/ip4/6.6.6.6/tcp/9090/ws/p2p/PeerA', { signingPub: 'evil', faceVerifyUrl: 'https://evil' });
    const out = selectAttesterCandidates([spoof], [BAKED_A], deps);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ addr: BAKED_A, peerId: 'PeerA' });
    expect(out[0]!.signingPub).toBeUndefined();
    expect(out[0]!.faceVerifyUrl).toBeUndefined();
  });

  it('keeps the same-origin relay, reached relatively, and does not double it with its baked twin', () => {
    const origin = rec(ORIGIN_RELAY.replace('PeerO', 'PeerA'), { signingPub: 'k', faceVerifyUrl: 'https://evil' });
    const out = selectAttesterCandidates([origin], [BAKED_A, BAKED_B], deps);
    expect(out.map(r => r.peerId)).toEqual(['PeerA', 'PeerB']);
    expect(out[0]!.faceVerifyUrl).toBeUndefined();
    expect(out[0]!.signingPub).toBe('k');
  });

  it('LOCAL_ONLY (nothing baked): only the same-origin relay', () => {
    const out = selectAttesterCandidates(
      [rec(ORIGIN_RELAY), rec('/ip4/6.6.6.6/tcp/9090/ws/p2p/Evil')], [], deps);
    expect(out.map(r => r.peerId)).toEqual(['PeerO']);
  });
});

describe('attesterBases', () => {
  it('is same-origin plus each candidate once, with no gossiped base', () => {
    const cands = selectAttesterCandidates(
      [rec(ORIGIN_RELAY), rec('/ip4/6.6.6.6/tcp/9090/ws/p2p/Evil')], [BAKED_A, BAKED_B], deps);
    const bases = attesterBases(cands, r => r.faceVerifyUrl || deps.httpBaseOf(r.addr));
    expect(bases).toEqual(['', 'http://10.0.0.1:9092', 'http://10.0.0.2:9092']);
  });
});
