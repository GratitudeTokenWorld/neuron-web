import { describe, it, expect, vi, beforeEach } from 'vitest';

// Counting fakes for the archive queries Claims makes.
const archive = vi.hoisted(() => ({
  pendingCalls: 0,
  headProofCalls: 0,
  headIndex: -1,
  sends: [] as Array<{ sender: string; blockHash: string; shard: number; type: 'send' }>,
}));
vi.mock('../account-resolver', () => ({
  fetchPendingSends: async () => {
    archive.pendingCalls++;
    return { headIndex: archive.headIndex, sends: archive.sends };
  },
  fetchHeadProof: async () => { archive.headProofCalls++; return null; },   // ⇒ fall back to the chain pull
  fetchMintProof: async () => null,
}));

import { Claims, type ClaimHost } from './claims';

function host(settled: ReadonlySet<string> = new Set()) {
  const resynced: string[] = [];
  const h = {
    ledger: {
      network: 'testnet',
      transferSettled: (hash: string) => settled.has(hash),
      getAccountHead: () => undefined,
    },
    net: {},
    localKeys: new Map(),
    bases: () => ['http://r1:9092'],
    resync: (id: string) => { resynced.push(id); },
    emit: () => {},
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
