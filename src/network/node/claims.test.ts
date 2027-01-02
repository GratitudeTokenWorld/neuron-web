import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from 'vitest';

// Counting fakes for the archive queries Claims makes.
const archive = vi.hoisted(() => ({
  pendingCalls: 0,
  named: [] as string[][],
  headProofCalls: 0,
  headIndex: -1,
  whole: undefined as number | undefined,
  sends: [] as Array<{ sender: string; blockHash: string; shard: number; type: 'send' }>,
}));
vi.mock('../account-resolver', () => ({
  SENDS_NAMED_MAX: 50,
  fetchPendingSends: async (_bases: string[], _pub: string, _net: string, _fetch: unknown, _ms: unknown, named: string[] = []) => {
    archive.pendingCalls++;
    archive.named.push(named);
    return { headIndex: archive.headIndex, whole: archive.whole, sends: [...archive.sends, ...named.map(h => ({ sender: `of-${h}`, blockHash: h, shard: 0, type: 'send' as const }))] };
  },
  fetchHeadProof: async () => { archive.headProofCalls++; return null; },   // ⇒ fall back to the chain pull
  fetchMintProof: async () => null,
}));

import { Claims, type ClaimHost } from './claims';
import { generateKeyPair } from '../../core/crypto';

function host(settled: ReadonlySet<string> = new Set(), unshown: string[] = []) {
  const resynced: string[] = [];
  const h = {
    ledger: {
      network: 'testnet',
      transferSettled: (hash: string) => settled.has(hash),
      getAccountHead: () => undefined,
      unshownClaims: () => unshown,
    },
    net: {},
    localKeys: new Map(),
    bases: () => ['http://r1:9092'],
    resync: (id: string) => { resynced.push(id); },
    emit: () => {},
    later: () => {},
  } as unknown as ClaimHost;
  return { h, resynced };
}

describe('checkPendingInbound — one archive round trip for the own-head gate', () => {
  beforeEach(() => {
    archive.pendingCalls = 0;
    archive.headProofCalls = 0;
    archive.headIndex = -1;
    archive.sends = [1, 2, 3].map((i) => ({ sender: `s${i}`, blockHash: `h${i}`, shard: 0, type: 'send' as const }));
  });

  it('claims every pending send on the one /pending-sends answer it already fetched', async () => {
    const { h, resynced } = host();
    await new Claims(h).checkPendingInbound('me');
    expect(archive.headProofCalls).toBe(3);   // each send was attempted…
    expect(archive.pendingCalls).toBe(1);     // …without re-asking /pending-sends per claim
    expect(resynced).toEqual(['s1', 's2', 's3']);
  });

  it('a recovered device asks by name for the payments it claimed, page by page, a thousand at most', async () => {
    archive.sends = []; archive.named = [];
    const { h, resynced } = host(new Set(), Array.from({ length: 120 }, (_, i) => `c${i}`));
    await new Claims(h).checkPendingInbound('me');
    expect(archive.named.map(x => x.length)).toEqual([50, 50, 20]);
    expect([archive.headProofCalls, resynced[119]]).toEqual([120, 'of-c119']);
    archive.named = [];
    await new Claims(host(new Set(), Array.from({ length: 5_000 }, (_, i) => `c${i}`)).h).checkPendingInbound('me');
    expect(new Set(archive.named.flat()).size).toBe(1_000);
  });

  it('skips a send already claimed or on offer, and proves one merely held (D16: it may spend pending credit)', async () => {
    const { h, resynced } = host(new Set(['h2']));
    await new Claims(h).checkPendingInbound('me');
    expect(archive.headProofCalls).toBe(2);
    expect(resynced).toEqual(['s1', 's3']);
  });

  it('still refuses to claim when that answer says our own head is behind', async () => {
    archive.headIndex = 5;
    const { h, resynced } = host();
    await new Claims(h).checkPendingInbound('me');
    expect(archive.headProofCalls).toBe(0);
    expect(resynced).toEqual(['me']);
  });

  it('a claim with no answer in hand (an inbox signal) still asks the archive', async () => {
    const { h } = host();
    await new Claims(h).claimViaProof('me', 's1', 'h1');
    expect(archive.pendingCalls).toBe(1);
  });
});

describe('a block of our own that a relay never got', () => {
  afterEach(() => { archive.whole = undefined; });
  const sent: number[] = [];
  const claims = () => {
    const { h } = host();
    Object.assign(h.ledger, { getAccountHead: () => ({ index: 3 }), getAccountChain: () => [0, 1, 2, 3].map(index => ({ index })) });
    Object.assign(h.net, { publishEngineBlock: (b: { index: number }) => { sent.push(b.index); } });
    (h.localKeys as Map<string, unknown>).set('me', {});
    return new Claims(h);
  };
  beforeEach(() => { sent.length = 0; archive.sends = []; archive.headIndex = 3; });

  it('is sent again from the gap on, though the relay has later ones', async () => {
    archive.whole = -1;
    const c = claims();
    await c.checkPendingInbound('me');
    expect(sent).toEqual([0, 1, 2, 3]);
    archive.whole = 3; sent.length = 0;
    await c.checkPendingInbound('me');
    expect(sent).toEqual([]);
  });

  it('three times and no more to one that goes on saying so; again once it has got further', async () => {
    archive.whole = 2;
    const c = claims();
    for (let i = 0; i < 10; i++) await c.checkPendingInbound('me');
    expect(sent).toEqual([3, 3, 3]);
    archive.whole = 1; sent.length = 0;
    await c.checkPendingInbound('me');
    expect(sent).toEqual([2, 3]);
  });

  it('nothing for somebody else\'s account, or a relay that does not say', async () => {
    archive.whole = undefined;
    await claims().checkPendingInbound('me');
    archive.whole = -1;
    await claims().checkPendingInbound('other');
    expect(sent).toEqual([]);
  });
});

describe('a server\'s gate over every claim path (own-writes.ts)', () => {
  beforeEach(() => {
    archive.pendingCalls = 0;
    archive.headProofCalls = 0;
    archive.headIndex = -1;
    archive.sends = [{ sender: 's1', blockHash: 'h1', shard: 0, type: 'send' }];
  });

  /** A host whose ledger offers three payments and three NFTs; the gate lets `allow` writes through. */
  let appKeys: Awaited<ReturnType<typeof generateKeyPair>>;
  beforeAll(async () => { appKeys = await generateKeyPair(); });

  /** The sweep that finds the challenge windows over, after the one that began them. */
  async function sweepLate(h: ClaimHost): Promise<void> {
    const claims = new Claims(h);
    await claims.sweepUnclaimedReceives();
    vi.useFakeTimers({ now: Date.now() + 5_001, toFake: ['Date'] });
    try { await claims.sweepUnclaimedReceives(); } finally { vi.useRealTimers(); }
  }

  function gatedHost(o: { relayHead?: number; allow?: number } = {}) {
    const created: string[] = [];
    let runs = 0, allowed = o.allow ?? 0, heads = 0;
    const gate = {
      run: async <T>(_pub: string, write: () => Promise<T>) => { runs++; return allowed-- > 0 ? write() : undefined; },
      relayHeadIndex: async () => { heads++; return o.relayHead; },
    };
    const { h, resynced } = host();
    Object.assign(h, {
      localKeys: new Map([['me', appKeys]]),
      ownWriteGate: () => gate,
      net: { publishEngineBlock: () => {}, saveEngineBlock: async () => {}, watchEngineShard: () => {} },
    });
    Object.assign(h.ledger, {
      isEquivocated: () => false, getBlock: () => undefined, getShardOf: () => 0,
      getUnclaimedForAccount: () => [1, 2, 3].map(i => ({ sendBlockHash: `p${i}`, fromPub: 'x', amount: 1 })),
      getUnclaimedNftsForAccount: () => [1, 2, 3].map(i => ({ nftSendHash: `n${i}`, fromPub: 'x', tokenId: `t${i}` })),
      createReceive: async (_p: string, hash: string) => { created.push(hash); return { block: { hash: `r-${hash}` } }; },
      createReceiveNft: async (_p: string, hash: string) => { created.push(hash); return { block: { hash: `r-${hash}` } }; },
      addBlock: () => ({ success: true }),
    });
    return { h, created, resynced, runs: () => runs, heads: () => heads };
  }

  it('no relay answering: a server claims nothing (the browser stays permissive, above)', async () => {
    const { h, heads } = gatedHost({ relayHead: undefined, allow: 9 });
    const claims = new Claims(h);
    expect(await claims.ownChainIsCurrent('me')).toBe(false);
    await claims.checkPendingInbound('me');
    expect(archive.headProofCalls).toBe(0);
    expect(heads()).toBe(2);                     // one each: the pending sends are not tried one by one
  });

  it('offline discovery: one counted answer for every send, its head checked against the current local one', async () => {
    archive.sends = [1, 2, 3].map((i) => ({ sender: `s${i}`, blockHash: `h${i}`, shard: 0, type: 'send' as const }));
    const { h, heads } = gatedHost({ relayHead: -1 });
    await new Claims(h).checkPendingInbound('me');
    expect([archive.headProofCalls, heads()]).toEqual([3, 1]);
    const behind = gatedHost({ relayHead: 2 });
    await new Claims(behind.h).checkPendingInbound('me');
    expect([archive.headProofCalls, behind.resynced]).toEqual([3, ['me']]);
  });

  it('offline discovery with nothing pending asks the gate nothing', async () => {
    archive.sends = [];
    const { h, heads } = gatedHost({ relayHead: -1 });
    await new Claims(h).checkPendingInbound('me');
    expect(heads()).toBe(0);
  });

  it('a server behind the relays resyncs and refuses, whatever answer is in hand', async () => {
    const { h, resynced } = gatedHost({ relayHead: 4 });
    expect(await new Claims(h).ownChainIsCurrent('me', { headIndex: -1, sends: [] })).toBe(false);
    expect(resynced).toEqual(['me']);
  });

  it('the sweep writes through the gate, and stops asking once it refuses', async () => {
    const { h, created, runs } = gatedHost({ relayHead: -1, allow: 1 });
    await sweepLate(h);
    expect(created).toEqual(['p1']);
    expect(runs()).toBe(2);                      // the refusal ends this account's sweep: the next sweep retries
  });

  it('the sweep leaves every payment and NFT to its challenge window, whoever began it, and no longer', async () => {
    const { h, created, heads } = gatedHost({ relayHead: -1, allow: 99 }), claims = new Claims(h);
    const began = (claims as unknown as { windows: Map<string, number> }).windows, sweep = () => claims.sweepUnclaimedReceives();
    const t = Date.now();
    vi.useFakeTimers({ now: t });
    try {
      await claims.autoReceiveEngine({ type: 'send', recipient: 'me', hash: 'p1', accountId: 'x' } as never);
      vi.setSystemTime(t + 2_000);
      await sweep();                                     // the first to see the other five
      vi.setSystemTime(t + 4_999);
      await claims.autoReceiveEngine({ type: 'send', recipient: 'me', hash: 'p1', accountId: 'x' } as never);   // heard again: not anew
      await sweep();
      expect([created, heads()]).toEqual([[], 0]);       // nor is a relay asked about nothing
      vi.setSystemTime(t + 5_000);
      await sweep();
      expect(created).toEqual(['p1']);
      vi.setSystemTime(t - 60_000);                      // a clock set back holds nothing
      await sweep();
      expect(created).toEqual(['p1', 'p1', 'p2', 'p3', 'n1', 'n2', 'n3']);
      Object.assign(h.ledger, { getUnclaimedForAccount: () => [], getUnclaimedNftsForAccount: () => [] });
      await sweep();
      expect(began.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('what nobody began a window for: its payer is heard and pulled once, only where held behind; a stop begins all anew', async () => {
    const { h, created, resynced } = gatedHost({ relayHead: -1, allow: 99 }), claims = new Claims(h), later: number[] = [], heard: number[] = [];
    Object.assign(h, { later: (_: () => void, ms: number) => { later.push(ms); } });
    Object.assign(h.net, { watchEngineShard: (shard: number) => { heard.push(shard); } });
    const behind: Record<string, number> = { x: 4, y: 9 };
    Object.assign(h.ledger, {
      getShardOf: (pub: string) => pub.charCodeAt(0), getBlock: (hash: string) => ({ index: Number(hash[1]) + 4 }),
      getAccountHead: (pub: string) => (pub in behind ? { index: behind[pub] } : undefined),
      getUnclaimedForAccount: () => [['p1', 'x'], ['p2', 'x'], ['p3', 'y'], ['p4', 'z']].map(([sendBlockHash, fromPub]) => ({ sendBlockHash, fromPub, amount: 1 })),
    });
    const all = ['x', 'y', 'z'].map(p => p.charCodeAt(0));
    await claims.sweepUnclaimedReceives(); await claims.sweepUnclaimedReceives();
    expect([resynced, heard, later, created]).toEqual([['x'], all, [5_000], []]);
    vi.useFakeTimers({ now: Date.now() + 5_001, toFake: ['Date'] });
    try { claims.stopped(); await claims.sweepUnclaimedReceives(); } finally { vi.useRealTimers(); }
    expect([resynced, heard, later, created]).toEqual([['x', 'x'], [...all, ...all], [5_000, 5_000], []]);
  });

  it('the sweep\'s NFT claims go through the gate too', async () => {
    const { h, created } = gatedHost({ relayHead: -1, allow: 0 });
    Object.assign(h.ledger, { getUnclaimedForAccount: () => [] });
    await sweepLate(h);
    expect(created).toEqual([]);
  });

  it('a claim the gate refuses costs no request: the head is asked for only inside the gate', async () => {
    const refused = gatedHost({ relayHead: -1, allow: 0 });
    await sweepLate(refused.h);
    expect([refused.runs(), refused.heads()]).toEqual([1, 0]);
    const allowed = gatedHost({ relayHead: -1, allow: 2 });
    await sweepLate(allowed.h);
    expect(allowed.heads()).toBe(1);             // asked once for the sweep, not once per claim
  });

  it('inside the gate, a server behind or unanswered claims nothing', async () => {
    const silent = gatedHost({ relayHead: undefined, allow: 9 });
    await sweepLate(silent.h);
    expect([silent.created, silent.runs()]).toEqual([[], 1]);
    const behind = gatedHost({ relayHead: 4, allow: 9 });
    await sweepLate(behind.h);
    expect([behind.created, behind.resynced]).toEqual([[], ['me']]);
  });

  it('a claim that throws never rejects from its timer: on a server that would end the process', async () => {
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { h } = gatedHost({ relayHead: -1, allow: 9 });
      Object.assign(h.ledger, { createReceive: async () => { throw new Error('EIO'); } });
      await sweepLate(h);
      expect(said.mock.calls.flat()).toEqual([expect.stringMatching(/sweep failed: EIO/)]);
      vi.useFakeTimers();
      await new Claims(h).autoReceiveEngine({ type: 'send', recipient: 'me', hash: 'p9', accountId: 'x' } as never);
      await vi.runAllTimersAsync();
      vi.useRealTimers();
      // A rejection left unhandled would fail this run by itself.
      expect(said.mock.calls.flat().at(-1)).toMatch(/not claimed yet: EIO/);
    } finally { vi.useRealTimers(); said.mockRestore(); }
  });

  it('the challenge-window claim goes through the gate; refused, it writes nothing', async () => {
    vi.useFakeTimers();
    try {
      const { h, created, heads } = gatedHost({ relayHead: -1, allow: 0 });
      await new Claims(h).autoReceiveEngine({ type: 'send', recipient: 'me', hash: 'p9', accountId: 'x' } as never);
      await vi.runAllTimersAsync();
      expect([created, heads()]).toEqual([[], 0]);   // refused before any request
      const behind = gatedHost({ relayHead: 4, allow: 1 });
      await new Claims(behind.h).autoReceiveEngine({ type: 'send', recipient: 'me', hash: 'p9', accountId: 'x' } as never);
      await vi.runAllTimersAsync();
      expect([behind.created, behind.resynced]).toEqual([[], ['me']]);   // let in, the head still checked
    } finally { vi.useRealTimers(); }
  });
});
