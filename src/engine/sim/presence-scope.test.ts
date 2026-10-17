import { describe, it, expect } from 'vitest';
import {
  measureMessageSizes, todayTopicCosts, recommendedTopicCosts, total, DEFAULT_TOPOLOGY,
  presenceOptions, measureDhtHops, presenceStoreUnderChurn, breakEvenUsers, relayPresenceLoad,
  type TopicCost, type TopologyAssumptions,
} from './presence-scope.js';

/**
 * Stream D (2026-09-26): presence scoping and the other gossip topics.
 * Hypotheses and falsifiers are stated in presence-scope.ts; each block below
 * is one of them, and each assertion is one the numbers could have failed.
 */

// Measured ONCE: signatures vary by a byte or two run to run, and the flatness
// assertions compare projections that must share identical constants.
const S = measureMessageSizes();
const at = (users: number, over: Partial<TopologyAssumptions> = {}): TopologyAssumptions =>
  ({ ...DEFAULT_TOPOLOGY, ...over, users });
const row = (rows: TopicCost[], prefix: string) => rows.find((r) => r.topic.startsWith(prefix))!;
const globalRows = (rows: TopicCost[]) => rows.filter((r) => r.scope === 'global');
const GB = 1e9;
const MB = 1e6;

describe('message sizes (MEASURED on real signed objects)', () => {
  it('a signed presence beacon is a few hundred bytes — the cost is the fan-out, not the message', () => {
    expect(S.beacon).toBeGreaterThan(200);
    expect(S.beacon).toBeLessThan(512);
    // A cache request carries every target's pub and a fallback address each:
    // it is the biggest storage message and grows with the replica target.
    expect(S.cacheRequest).toBeGreaterThan(3 * S.beacon);
    expect(measureMessageSizes(30).cacheRequest).toBeGreaterThan(2 * S.cacheRequest);
  });
});

describe('H-D1: today, per-client receive cost grows at least linearly in N', () => {
  it('10× the users is at least 10× the bytes', () => {
    const r = total(todayTopicCosts(at(1e6), S)) / total(todayTopicCosts(at(1e5), S));
    expect(r).toBeGreaterThanOrEqual(10);
  });

  it('a phone budget of 1 GB/day is exceeded at ~10³ users — robust across every swept input', () => {
    // Sensitivity: every input moved across its plausible range. The conclusion
    // (not phone-viable beyond ~10⁴) flips on none of them.
    const variants: Array<Partial<TopologyAssumptions>> = [
      {}, { amplification: 5 }, { onlineFraction: 0.01 }, { onlineFraction: 0.2 },
      { ownFilesPerUser: 5 }, { ownFilesPerUser: 500 }, { providerFraction: 0.01 }, { providerFraction: 0.5 },
      { sessionsPerDay: 1 }, { uploadsPerUserPerDay: 0.1 },
    ];
    const breakEvens = variants.map((v) => breakEvenUsers({ ...DEFAULT_TOPOLOGY, ...v }, S, 1 * GB));
    for (const n of breakEvens) {
      expect(n).toBeDefined();
      expect(n!).toBeLessThanOrEqual(1e4);
    }
    expect(breakEvenUsers(DEFAULT_TOPOLOGY, S, 1 * GB)).toBe(1e3);
  });

  it('dev-network prediction (5 browsers, all online) — the number to measure live', () => {
    // Predicted peer-addrs arrivals per browser per minute: 20 originals
    // (5 peers / 15 s) plus the relay's 1.5 s debounced re-broadcast of every
    // cached peer. Measure by counting `peer-addrs` messages in handleMessage.
    const dev = todayTopicCosts({ ...DEFAULT_TOPOLOGY, users: 5, onlineFraction: 1, providerFraction: 0.6, ownFilesPerUser: 5 }, S);
    const perMin = row(dev, 'peer-addrs').msgsPerDay / 1440;
    expect(perMin).toBeGreaterThan(100);
    expect(perMin).toBeLessThan(150);
    expect(row(dev, 'generation').msgsPerDay / 1440).toBeCloseTo(15, 5);   // 5 × every 20 s, all dropped unread
  });
});

describe('H-D2: presence has a QUADRATIC path (delete → every online provider re-beacons)', () => {
  it('presence cost grows super-linearly — 10× users is far more than 10× bytes', () => {
    const p5 = row(todayTopicCosts(at(1e5), S), 'storage/receipts: presence').bytesPerDay;
    const p6 = row(todayTopicCosts(at(1e6), S), 'storage/receipts: presence').bytesPerDay;
    const p7 = row(todayTopicCosts(at(1e7), S), 'storage/receipts: presence').bytesPerDay;
    expect(p6 / p5).toBeGreaterThan(50);
    expect(p7 / p6).toBeGreaterThan(90);   // the N² term has taken over
  });

  it('with no deletes the storm vanishes and presence is merely linear', () => {
    const quiet = { deletesPerUserPerDay: 0 };
    const p5 = row(todayTopicCosts(at(1e5, quiet), S), 'storage/receipts: presence').bytesPerDay;
    const p6 = row(todayTopicCosts(at(1e6, quiet), S), 'storage/receipts: presence').bytesPerDay;
    expect(p6 / p5).toBeCloseTo(10, 5);
  });
});

describe('H-D3: presence is not today\'s biggest topic — until the N² term wins', () => {
  it('at 10⁶ the global leaders are peer-addrs, spot/cache receipts and the file re-announce', () => {
    const g = globalRows(todayTopicCosts(at(1e6), S)).sort((a, b) => b.bytesPerDay - a.bytesPerDay);
    expect(g[0]!.topic).toBe('peer-addrs');
    const presenceRank = g.findIndex((r) => r.topic === 'storage/receipts: presence');
    expect(presenceRank).toBeGreaterThanOrEqual(3);
  });

  it('the shard topic\'s 20 s full re-publish outweighs every global topic at 10⁶', () => {
    const t = todayTopicCosts(at(1e6), S);
    const shard = row(t, 'engine-blocks').bytesPerDay;
    for (const r of globalRows(t)) expect(shard).toBeGreaterThan(r.bytesPerDay);
  });

  it('by 10¹⁰ presence is the largest GLOBAL topic', () => {
    const g = globalRows(todayTopicCosts(at(1e10), S)).sort((a, b) => b.bytesPerDay - a.bytesPerDay);
    expect(g[0]!.topic).toBe('storage/receipts: presence');
  });
});

describe('H-D4: the recommended topology is flat in N outside the shard residual', () => {
  it('non-shard cost at 10¹⁰ equals the cost at 10⁵', () => {
    const nonShard = (n: number) => total(recommendedTopicCosts(at(n), S), (r) => r.scope !== 'shard');
    expect(nonShard(1e10) / nonShard(1e5)).toBeCloseTo(1, 6);
    expect(nonShard(1e10)).toBeLessThan(2 * MB);
  });

  it('the shard residual is NOT solved by this — it is O(N/shards) and passes 1 GB/day at 10¹⁰', () => {
    const shard = row(recommendedTopicCosts(at(1e10), S), 'engine-blocks').bytesPerDay;
    expect(shard).toBeGreaterThan(1 * GB);
    // …but removing the 20 s full re-publish is worth ~9 orders of magnitude there.
    const before = row(todayTopicCosts(at(1e10), S), 'engine-blocks').bytesPerDay;
    expect(before / shard).toBeGreaterThan(1e9);
  });

  it('a relay holds its share of beacons, not the set, and the share does not grow with N', () => {
    const l7 = relayPresenceLoad(at(1e7), S);
    const l10 = relayPresenceLoad(at(1e10), S);
    expect(l10.beaconsStoredPerRelay / l7.beaconsStoredPerRelay).toBeCloseTo(1, 1);
    expect(l10.bytesStoredPerRelay).toBeLessThan(100 * MB);
  });
});

describe('presence options compared', () => {
  const opt = (n: number, o: string) => presenceOptions(at(n), S).find((x) => x.option === o)!;

  it('(a) shard-scoped presence is O(N/shards): > 1 GB/day per client at 10¹⁰', () => {
    expect(opt(1e10, 'a-shard').clientBytesPerDay).toBeGreaterThan(1 * GB);
  });

  it('(b) on-demand is flat, reaches other shards and serves readers', () => {
    const b5 = opt(1e5, 'b-on-demand'); const b10 = opt(1e10, 'b-on-demand');
    expect(b10.clientBytesPerDay / b5.clientBytesPerDay).toBeCloseTo(1, 6);
    expect(b10.servesReaders && b10.crossShard).toBe(true);
  });

  it('(c) point-to-point alone costs nothing and cannot serve a reader or a first contact', () => {
    const c = opt(1e10, 'c-p2p-only');
    expect(c.clientBytesPerDay).toBe(0);
    expect(c.servesReaders).toBe(false);
  });

  it('(d) a DHT costs an O(log N) multiple of (b) — within 20× at 10¹⁰', () => {
    const r = opt(1e10, 'd-dht').clientBytesPerDay / opt(1e10, 'b-on-demand').clientBytesPerDay;
    expect(r).toBeGreaterThan(5);
    expect(r).toBeLessThan(20);
  });

  it('Chord lookup hops MEASURED on the engine DHT ≈ ½·log₂(nodes)', () => {
    for (const n of [256, 1024, 4096]) {
      const h = measureDhtHops(n);
      expect(h / Math.log2(n)).toBeGreaterThan(0.4);
      expect(h / Math.log2(n)).toBeLessThan(0.6);
    }
  });
});

describe('H-D5: the shipping PresenceStore under churn', () => {
  const churn = { days: 30, liveProviders: 200, newProvidersPerDay: 20, beaconsPerDay: 6 };

  it('as wired today (sweep never called) it grows with elapsed time, not with live providers', () => {
    const r = presenceStoreUnderChurn({ ...churn, sweepEveryMs: 0 });
    expect(r.live).toBe(200);
    expect(r.size).toBeGreaterThan(3 * r.live);   // 200 live + ~600 departed
  });

  it('calling its own sweep on a TTL bounds it by the live set', () => {
    const r = presenceStoreUnderChurn({ ...churn, sweepEveryMs: 3_600_000 });
    expect(r.size).toBeLessThan(1.2 * r.live);
  });
});
