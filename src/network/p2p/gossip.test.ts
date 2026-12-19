import { describe, it, expect } from 'vitest';
import { generateKeyPair, sign } from '../../engine/core/keys';
import { AccountAccumulator } from '../../engine/core/accumulator';
import { createOpenBlock, encodeBlock } from '../../engine/core/block';
import { createAttestation } from '../../engine/core/attestation';
import { deriveCommitment } from '../../engine/core/identity';
import { bytesToHex } from '../../engine/core/hash';
import {
  acceptReset, resetPayload, RESET_FRESH_MS, acceptRelayAnnouncement, relayAnnouncePayload, RELAY_ANNOUNCE_SKEW_MS,
  parseEngineBlockMessage, parseDeltaRequest, parseConflictMessage, isCommitteeVoteMessage,
  isStorableAccountGossip, parsePeerAddrs, encode, decode,
} from './gossip';
import { MAX_ADDRS_PER_PEER } from './bounded';

const RELAY = '/dns4/relay.example/tcp/9090/ws/p2p/12D3KooWAbc';

describe('acceptReset', () => {
  const op = generateKeyPair();
  const now = 1_000_000_000;
  const signed = (generation: number, resetAt: number, priv = op.priv) =>
    ({ generation, resetAt, operatorPub: op.pub, signature: sign(resetPayload(generation, resetAt), priv) });
  const ctx = { network: 'testnet', generation: 4, operators: [op.pub], now };

  it('adopts a fresh, operator-signed, newer testnet reset', () => {
    expect(acceptReset(signed(5, now - 1000), ctx)).toBe(5);
  });

  it('rejects a reset signed by a key that is not an operator', () => {
    const other = generateKeyPair();
    const msg = { generation: 5, resetAt: now, operatorPub: other.pub, signature: sign(resetPayload(5, now), other.priv) };
    expect(acceptReset(msg, ctx)).toBeNull();
  });

  it('rejects a forged signature under an operator pub', () => {
    const forger = generateKeyPair();
    expect(acceptReset(signed(5, now, forger.priv), ctx)).toBeNull();
    expect(acceptReset({ ...signed(5, now), signature: undefined }, ctx)).toBeNull();
  });

  it('rejects a signature over a different generation or time (no splicing)', () => {
    const msg = signed(5, now);
    expect(acceptReset({ ...msg, generation: 6 }, ctx)).toBeNull();
    expect(acceptReset({ ...msg, resetAt: now - 1 }, ctx)).toBeNull();
  });

  it('rejects a stale or undated reset', () => {
    expect(acceptReset(signed(5, now - RESET_FRESH_MS), ctx)).toBeNull();
    const { resetAt: _r, ...undated } = signed(5, now);
    expect(acceptReset(undated, ctx)).toBeNull();
  });

  it('rejects a future-dated reset beyond the skew (it would otherwise stay fresh forever)', () => {
    expect(acceptReset(signed(5, now + 60_000), ctx)).toBe(5);              // ordinary clock skew
    expect(acceptReset(signed(5, now + RESET_FRESH_MS), ctx)).toBeNull();
    expect(acceptReset(signed(5, now + 365 * 86_400_000), ctx)).toBeNull(); // replayable a year on
  });

  it('is testnet-only', () => {
    expect(acceptReset(signed(5, now), { ...ctx, network: 'mainnet' })).toBeNull();
  });

  it('never moves the generation backwards or sideways', () => {
    expect(acceptReset(signed(4, now), ctx)).toBeNull();
    expect(acceptReset(signed(3, now), ctx)).toBeNull();
    expect(acceptReset({ generation: '9' } as never, ctx)).toBeNull();
  });

  it('does not call the verifier unless every cheap check passed', () => {
    let calls = 0;
    const spy = () => { calls++; return true; };
    acceptReset(signed(5, now), { ...ctx, network: 'mainnet' }, spy);
    acceptReset(signed(5, now - RESET_FRESH_MS), ctx, spy);
    acceptReset(signed(5, now), { ...ctx, operators: [] }, spy);
    expect(calls).toBe(0);
  });
});

describe('acceptRelayAnnouncement', () => {
  const okVerify = async (signed: string) => signed;

  it('never yields a signing key or face-verify URL, even when gossip carries them (SCREENING §15)', async () => {
    const out = await acceptRelayAnnouncement({
      addr: RELAY, peerId: 'x', timestamp: 0, pub: 'announcer', signature: '',
      signingPub: 'ATTACKER-KEY', faceVerifyUrl: 'https://evil.example',
    });
    // Unsigned, so the claimed announcer is dropped too.
    expect(out).toEqual({ addr: RELAY, announcerPub: '' });
    expect(Object.keys(out!).sort()).toEqual(['addr', 'announcerPub']);
  });

  it('checks the signature when one is present', async () => {
    const payload = relayAnnouncePayload(RELAY, 42);
    expect(await acceptRelayAnnouncement({ addr: RELAY, timestamp: 42, pub: 'p', signature: payload }, okVerify, 42))
      .toEqual({ addr: RELAY, announcerPub: 'p' });
    expect(await acceptRelayAnnouncement({ addr: RELAY, timestamp: 42, pub: 'p', signature: 'other' }, okVerify, 42)).toBeNull();
    expect(await acceptRelayAnnouncement({ addr: RELAY, timestamp: 42, pub: 'p', signature: 'x' }, async () => undefined, 42)).toBeNull();
  });

  it('a validly signed announcement outside ±RELAY_ANNOUNCE_SKEW_MS is a replay and is rejected', async () => {
    const now = 1_000_000_000;
    const at = (ts: number) => ({ addr: RELAY, timestamp: ts, pub: 'p', signature: relayAnnouncePayload(RELAY, ts) });
    expect(await acceptRelayAnnouncement(at(now - 60_000), okVerify, now)).toEqual({ addr: RELAY, announcerPub: 'p' });
    expect(await acceptRelayAnnouncement(at(now - RELAY_ANNOUNCE_SKEW_MS - 1), okVerify, now)).toBeNull();
    expect(await acceptRelayAnnouncement(at(now + RELAY_ANNOUNCE_SKEW_MS + 1), okVerify, now)).toBeNull();
    const { timestamp: _t, ...undated } = at(now);
    expect(await acceptRelayAnnouncement(undated, okVerify, now)).toBeNull();
  });

  it('accepts an unsigned announcement as an address only — a claimed pub is not attribution', async () => {
    expect(await acceptRelayAnnouncement({ addr: RELAY })).toEqual({ addr: RELAY, announcerPub: '' });
    expect(await acceptRelayAnnouncement({ addr: RELAY, pub: 'VICTIM', timestamp: 1 })).toEqual({ addr: RELAY, announcerPub: '' });
  });

  it('rejects addresses without a trailing /p2p/<id>, and non-strings', async () => {
    expect(await acceptRelayAnnouncement({ addr: '/dns4/relay.example/tcp/9090/ws' })).toBeNull();
    expect(await acceptRelayAnnouncement({ addr: `${RELAY}/extra` })).toBeNull();
    expect(await acceptRelayAnnouncement({ addr: 7 as never })).toBeNull();
    expect(await acceptRelayAnnouncement({})).toBeNull();
  });
});

describe('engine gossip parsing', () => {
  function openBlock() {
    const account = generateKeyPair();
    const attester = generateKeyPair();
    const commitment = deriveCommitment(account.pub.slice(0, 16), account.pub);
    return createOpenBlock(
      { accountId: account.pub, identityCommitment: commitment, attestations: [createAttestation('personhood', commitment, attester)], timestamp: 1000 },
      account.priv, new AccountAccumulator(),
    );
  }

  it('accepts a verified block and drops older generations, garbage and tampering', () => {
    const block = openBlock();
    const blockHex = bytesToHex(encodeBlock(block));
    expect(parseEngineBlockMessage({ blockHex, _gen: 2 }, 2)?.hash).toBe(block.hash);
    expect(parseEngineBlockMessage({ blockHex }, 2)?.hash).toBe(block.hash); // unstamped = current
    expect(parseEngineBlockMessage({ blockHex, _gen: 1 }, 2)).toBeNull();
    expect(parseEngineBlockMessage({}, 0)).toBeNull();
    expect(parseEngineBlockMessage({ blockHex: 'zz' }, 0)).toBeNull();
    const tampered = bytesToHex(encodeBlock({ ...block, balance: block.balance + 1n }));
    expect(parseEngineBlockMessage({ blockHex: tampered }, 0)).toBeNull();
  });

  it('delta requests need an account and a numeric shard; haveIndex defaults to -1', () => {
    expect(parseDeltaRequest({ accountId: 'a', shard: 3 })).toEqual({ accountId: 'a', haveIndex: -1, shard: 3 });
    expect(parseDeltaRequest({ accountId: 'a', shard: 3, haveIndex: 7 })?.haveIndex).toBe(7);
    expect(parseDeltaRequest({ accountId: 'a' })).toBeNull();
    expect(parseDeltaRequest({ shard: 1 })).toBeNull();
  });

  it('conflict evidence needs two decodable blocks', () => {
    const hex = bytesToHex(encodeBlock(openBlock()));
    expect(parseConflictMessage({ a: hex, b: hex })).not.toBeNull();
    expect(parseConflictMessage({ a: hex })).toBeNull();
    expect(parseConflictMessage({ a: hex, b: 'nothex' })).toBeNull();
  });

  it('committee votes need every field, with numeric seats', () => {
    const v = { blockHash: 'h', accountId: 'a', pi: 'p', sig: 's', seats: 0 };
    expect(isCommitteeVoteMessage(v)).toBe(true);
    expect(isCommitteeVoteMessage({ ...v, seats: '1' as never })).toBe(false);
    expect(isCommitteeVoteMessage({ ...v, pi: '' })).toBe(false);
    expect(isCommitteeVoteMessage(null)).toBe(false);
  });
});

describe('shape rules', () => {
  it('account gossip needs pub + username and a current generation', () => {
    expect(isStorableAccountGossip({ pub: 'p', username: 'u' }, 3)).toBe(true);
    expect(isStorableAccountGossip({ pub: 'p', username: 'u', _gen: 3 }, 3)).toBe(true);
    expect(isStorableAccountGossip({ pub: 'p', username: 'u', _gen: 2 }, 3)).toBe(false);
    expect(isStorableAccountGossip({ pub: 'p', username: null }, 0)).toBe(false);
    expect(isStorableAccountGossip({ pub: 'p' }, 0)).toBe(false);
  });

  const noRelay = () => false;

  // What broadcastPeerAddrs publishes: libp2p's circuit addrs, each ending in /p2p/<self>.
  const circuit = (peer: string, relay = '12D3KooWRelay') => `/dns4/relay.example/tcp/9090/ws/p2p/${relay}/p2p-circuit/p2p/${peer}`;
  const webrtc = (peer: string) => `/dns4/relay.example/tcp/9090/ws/p2p/12D3KooWRelay/p2p-circuit/webrtc/p2p/${peer}`;
  // What survives: the relay hop alone (bounded.ts → circuitHop).
  const hop = (peer: string, relay = '12D3KooWRelay') => `/p2p/${relay}/p2p-circuit/p2p/${peer}`;

  it('peer-addrs from ourselves or without addrs are dropped', () => {
    expect(parsePeerAddrs({ peerId: 'me', addrs: [circuit('me')] }, 'me', 'me', noRelay)).toBeNull();
    expect(parsePeerAddrs({ peerId: 'them', addrs: [] }, 'me', 'them', noRelay)).toBeNull();
    expect(parsePeerAddrs({ peerId: 'them', addrs: 'x' as never }, 'me', 'them', noRelay)).toBeNull();
    expect(parsePeerAddrs(null, 'me', 'them', noRelay)).toBeNull();
  });

  it("an honest payload passes: its circuit addrs reduced to their relay hop, and its smoke address, which is its peerId", () => {
    const honest = { peerId: 'them', addrs: [circuit('them'), webrtc('them')], smokeAddr: 'them' };
    expect(parsePeerAddrs(honest, 'me', 'them', noRelay))
      .toEqual({ peerId: 'them', addrs: [hop('them'), '/p2p/12D3KooWRelay/p2p-circuit/webrtc/p2p/them'], smokeAddr: 'them' });
    expect(parsePeerAddrs({ peerId: 'them', addrs: [circuit('them')] }, 'me', 'them', noRelay))
      .toEqual({ peerId: 'them', addrs: [hop('them')] });
  });

  it("peer-addrs naming someone other than the gossip sender are dropped (spoofed dial targets)", () => {
    const spoof = { peerId: 'victim', addrs: [circuit('victim')], smokeAddr: 'victim' };
    expect(parsePeerAddrs(spoof, 'me', 'mallory', noRelay)).toBeNull();
    // No authenticated sender (unsigned gossip) is never the named peer.
    expect(parsePeerAddrs(spoof, 'me', '', () => true)).toBeNull();
  });

  it("a self-named sender still cannot aim the fetch-fallback set elsewhere: another smoke address is dropped", () => {
    expect(parsePeerAddrs({ peerId: 'mallory', addrs: [circuit('mallory')], smokeAddr: 'honest-provider' }, 'me', 'mallory', noRelay))
      .toEqual({ peerId: 'mallory', addrs: [hop('mallory')] });
  });

  it("nor the dialer at other hosts: only its own circuit addrs survive, capped, and none left is no payload", () => {
    const foreign = [
      '/dns4/victim.example/tcp/443/wss/p2p/mallory',            // a direct address, not a circuit
      circuit('someone-else'),                                    // a circuit to another peer
      `${circuit('mallory')}/p2p/someone-else`,
      42 as never,
    ];
    expect(parsePeerAddrs({ peerId: 'mallory', addrs: [...foreign, circuit('mallory')] }, 'me', 'mallory', noRelay))
      .toEqual({ peerId: 'mallory', addrs: [hop('mallory')] });
    expect(parsePeerAddrs({ peerId: 'mallory', addrs: foreign }, 'me', 'mallory', noRelay)).toBeNull();
    const many = Array.from({ length: MAX_ADDRS_PER_PEER * 50 }, (_, i) => circuit('mallory', `12D3KooWHop${i}`));
    expect(parsePeerAddrs({ peerId: 'mallory', addrs: many }, 'me', 'mallory', noRelay)?.addrs)
      .toEqual(Array.from({ length: MAX_ADDRS_PER_PEER }, (_, i) => hop('mallory', `12D3KooWHop${i}`)));
    // A circuit through a hop of her choosing, behind a transport aimed at someone else's host.
    const aimed = parsePeerAddrs({ peerId: 'mallory', addrs: ['/dns4/victim.example/tcp/443/wss/p2p/12D3KooWX/p2p-circuit/p2p/mallory'] },
      'me', 'mallory', noRelay);
    expect(aimed?.addrs).toEqual([hop('mallory', '12D3KooWX')]);
    expect(aimed!.addrs.some(a => a.includes('victim.example'))).toBe(false);
  });

  it("a pinned relay's replay of another peer's addrs is accepted (the late-joiner replay, relay/p2p.ts)", () => {
    const replay = { peerId: 'them', addrs: [hop('them')] };
    expect(parsePeerAddrs(replay, 'me', 'relay-1', id => id === 'relay-1')).toEqual(replay);
    expect(parsePeerAddrs(replay, 'me', 'relay-2', id => id === 'relay-1')).toBeNull();
    // The replay is held to the same rules as the peer's own publish.
    expect(parsePeerAddrs({ peerId: 'them', addrs: ['/ip4/6.6.6.6/tcp/1/ws'] }, 'me', 'relay-1', id => id === 'relay-1')).toBeNull();
  });

  it('codec round-trips JSON and throws on garbage (the handler logs and drops)', () => {
    expect(decode(encode({ a: 1, b: ['x'] }))).toEqual({ a: 1, b: ['x'] });
    expect(() => decode(new TextEncoder().encode('{nope'))).toThrow();
  });
});
