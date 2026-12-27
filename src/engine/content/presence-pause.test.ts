import { describe, it, expect } from 'vitest';
import { generateKeyPair, sign, verify, type KeyPair } from '../core/keys.js';
import { presencePayload, type PresenceBeacon, type SignedPresence } from './presence.js';
import { backingsPayload, provenGroups, signBacking, type Backing } from './holder-proof.js';
import { PAUSE_GROUP, pauseEntry, pausedSinceOf, pauseStanding } from './presence-pause.js';

/**
 * A holder says it is paused (D33.3) inside what it signs, and nobody else can say it for it. Disproved by a pause
 * read from anyone's signature but the provider's, from another beacon or network, or by an envelope the deployed
 * relays and browsers would refuse, strip or read as a group.
 */

const NET = 'testnet';
const TS = 1_800_000_000_000;
const LEASE = 12 * 60 * 60 * 1000;
const alice = generateKeyPair();
const mallory = generateKeyPair();

function envelope(kp: KeyPair, backings: Backing[], ts = TS, signer = kp, network = NET): SignedPresence {
  const beacon: PresenceBeacon = { pub: kp.pub, smokeAddr: 'addr', countryCode: 'Europe/Bucharest', capacityGB: 10, storedBytes: 5, ts };
  const env: SignedPresence = { beacon, signature: sign(presencePayload(beacon), kp.priv) };
  if (backings.length === 0) return env;
  return { ...env, backings, backingsSignature: sign(backingsPayload(network, beacon, backings), signer.priv) };
}

describe('reading a pause', () => {
  it('is the provider\'s own, beside this beacon, on this network', () => {
    const since = TS - 3_600_000;
    expect(pausedSinceOf(envelope(alice, [pauseEntry(since)]), NET)).toBe(since);
    expect(pausedSinceOf(envelope(alice, [pauseEntry(since)], TS, mallory), NET)).toBeUndefined();   // a stranger cannot pause her
    expect(pausedSinceOf(envelope(alice, [pauseEntry(since)], TS, alice, 'mainnet'), NET)).toBeUndefined();
    const moved = { ...envelope(alice, []), backings: [pauseEntry(since)], backingsSignature: envelope(alice, [pauseEntry(since)], TS - 1).backingsSignature };
    expect(pausedSinceOf(moved, NET)).toBeUndefined();                                             // nor move her old pause onto a new beacon
  });

  it('is one entry, not after its own beacon, and a whole number', () => {
    expect(pausedSinceOf(envelope(alice, [pauseEntry(TS - 1), pauseEntry(TS - 2)]), NET)).toBeUndefined();
    expect(pausedSinceOf(envelope(alice, [pauseEntry(TS + 1)]), NET)).toBeUndefined();
    expect(pausedSinceOf(envelope(alice, [pauseEntry(TS)]), NET)).toBe(TS);
    expect(pausedSinceOf(envelope(alice, [{ group: PAUSE_GROUP, sig: 'f'.repeat(128) }]), NET)).toBeUndefined();
    expect(() => pauseEntry(-1)).toThrow();
    expect(() => pauseEntry(1.5)).toThrow();
  });

  it('a beacon without one — every beacon today — is serving', () => {
    expect(pausedSinceOf(envelope(alice, []), NET)).toBeUndefined();
    expect(pausedSinceOf(envelope(alice, [signBacking(generateKeyPair(), NET, alice.pub)]), NET)).toBeUndefined();
  });

  it('never proves a group, and leaves a real backing beside it proven', () => {
    const box = generateKeyPair();
    expect(provenGroups(envelope(alice, [pauseEntry(TS - 1)]), NET)).toEqual([]);
    expect(provenGroups(envelope(alice, [signBacking(box, NET, alice.pub), pauseEntry(TS - 1)]), NET)).toEqual([box.pub]);
  });
});

describe('what a pause does: measured on the holder\'s own clock', () => {
  it('up to a lease it only keeps new copies away; past one it is not counted', () => {
    expect(pauseStanding(TS, undefined, LEASE)).toBe('serving');
    expect(pauseStanding(TS, TS - LEASE, LEASE)).toBe('paused');
    expect(pauseStanding(TS, TS - LEASE - 1, LEASE)).toBe('lapsed');
  });

  it('a holder whose clock is off by any amount stands the same: both times are its own', () => {
    for (const skew of [-7 * 86_400_000, 0, 3_600_000]) {
      expect(pauseStanding(TS + skew, TS + skew - LEASE / 2, LEASE)).toBe('paused');
      expect(pauseStanding(TS + skew, TS + skew - 2 * LEASE, LEASE)).toBe('lapsed');
    }
  });
});

/**
 * The rule the relays run at f593cc6 and the browsers at 9529318, copied as it was (relay/presence.ts → wellFormed,
 * admit; engine/content/holder-proof.ts → signedBackings, provenGroups; presence.ts → presencePayload). Frozen here
 * so that a later change to the live code cannot quietly turn this into a test of itself.
 */
const deployed = {
  presencePayload: (b: PresenceBeacon) => ['presence-v1', b.pub, b.smokeAddr ?? '', b.countryCode ?? '',
    String(b.capacityGB ?? 0), String(b.storedBytes ?? 0), String(b.ts)].join('|'),
  backingsPayload(network: string, beacon: PresenceBeacon, backings: readonly Backing[]) {
    return ['presence-backings-v1', network, this.presencePayload(beacon), ...backings.flatMap(b => [b.group, b.sig])].join('|');
  },
  signedBackings(env: SignedPresence, network: string): Backing[] {
    const raw: unknown = env.backings;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) return [];
    if (typeof env.backingsSignature !== 'string' || env.backingsSignature.length > 512) return [];
    const out: Backing[] = [];
    for (const b of raw as Array<Partial<Backing> | null>) {
      if (typeof b?.group !== 'string' || !/^0[23][0-9a-f]{64}$/.test(b.group)) return [];
      if (typeof b.sig !== 'string' || !/^[0-9a-f]{128}$/.test(b.sig)) return [];
      out.push({ group: b.group, sig: b.sig });
    }
    return verify(env.backingsSignature, this.backingsPayload(network, env.beacon, out), env.beacon.pub) ? out : [];
  },
  provenGroups(env: SignedPresence, network: string): string[] | undefined {
    const signed = this.signedBackings(env, network);
    if (signed.length === 0) return undefined;
    return signed.filter(b => verify(b.sig, `backing-v1|${network}|${env.beacon.pub}`, b.group)).map(b => b.group);
  },
  /** The relay: only the signed fields are kept; backings only as the provider signed them. */
  relayKeeps(raw: SignedPresence, network: string): SignedPresence | 'malformed' | 'bad-signature' {
    const b = raw.beacon as unknown as Record<string, unknown>;
    const short = (v: unknown, max = 128) => typeof v === 'string' && v.length > 0 && v.length <= max;
    const count = (v: unknown) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
    if (!short(raw.signature, 512) || !short(b.pub) || typeof b.ts !== 'number') return 'malformed';
    if ((b.smokeAddr !== undefined && !short(b.smokeAddr)) || (b.countryCode !== undefined && !short(b.countryCode, 64))) return 'malformed';
    if (!count(b.capacityGB) || !count(b.storedBytes)) return 'malformed';
    const beacon = { pub: b.pub, ts: b.ts, smokeAddr: b.smokeAddr, countryCode: b.countryCode, capacityGB: b.capacityGB, storedBytes: b.storedBytes } as PresenceBeacon;
    if (!verify(raw.signature, this.presencePayload(beacon), beacon.pub)) return 'bad-signature';
    const env: SignedPresence = { beacon, signature: raw.signature, ...(raw.backings !== undefined ? { backings: raw.backings, backingsSignature: raw.backingsSignature } : {}) };
    const backings = this.signedBackings(env, network);
    if (backings.length > 0) env.backings = backings; else { delete env.backings; delete env.backingsSignature; }
    return env;
  },
};

describe('the deployed relays and browsers, and a paused beacon', () => {
  const box = generateKeyPair();
  const paused = envelope(alice, [signBacking(box, NET, alice.pub), pauseEntry(TS - 60_000)]);

  it('an old relay stores and serves it with the pause intact, and the new code reads it from there', () => {
    const kept = deployed.relayKeeps(structuredClone(paused), NET);
    expect(kept).toEqual(paused);
    expect(pausedSinceOf(JSON.parse(JSON.stringify(kept)) as SignedPresence, NET)).toBe(TS - 60_000);
  });

  it('an old browser routes by it and proves the real group, never the pause', () => {
    expect(verify(paused.signature, deployed.presencePayload(paused.beacon), alice.pub)).toBe(true);
    expect(deployed.provenGroups(paused, NET)).toEqual([box.pub]);
    // Pause alone: "the provider names no group", which an old browser already reads (noteBackings), not "no word".
    expect(deployed.provenGroups(envelope(alice, [pauseEntry(TS - 1)]), NET)).toEqual([]);
  });

  it('an old beacon passes the new code as serving; the beacon bytes themselves are the deployed ones', () => {
    const old = envelope(alice, [signBacking(box, NET, alice.pub)]);
    expect(pausedSinceOf(old, NET)).toBeUndefined();
    expect(presencePayload(old.beacon)).toBe(deployed.presencePayload(old.beacon));
    expect(backingsPayload(NET, old.beacon, old.backings!)).toBe(deployed.backingsPayload(NET, old.beacon, old.backings!));
  });

  it('a pause as a new beacon field would not have done: the old relay refuses or strips it', () => {
    const b = { ...paused.beacon, paused: TS - 60_000 } as PresenceBeacon;
    const signedOver = sign(deployed.presencePayload(b) + '|paused', alice.priv);
    expect(deployed.relayKeeps({ beacon: b, signature: signedOver }, NET)).toBe('bad-signature');
    const kept = deployed.relayKeeps({ beacon: b, signature: sign(deployed.presencePayload(b), alice.priv) }, NET);
    expect((kept as SignedPresence).beacon).not.toHaveProperty('paused');
  });
});
