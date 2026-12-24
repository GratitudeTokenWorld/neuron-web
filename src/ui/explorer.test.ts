import { describe, it, expect, vi, beforeEach } from 'vitest';
import { accountDetailHtml, numOrDash, renderExplorerRow, unitOrDash } from './explorer.js';
import { HOSTILE, callRecorder, handlersOf, hasInjectedMarkup, runHandler } from './test-html.js';

// The explorer reads the live node through ./state; replace it with a plain
// fake so the builders run in Node without libp2p.
const fake = vi.hoisted(() => {
  const ledger = {
    accounts: new Map<string, { pub: string; username: string }>(),
    contracts: new Map<string, { name: string; owner: string; state: Record<string, unknown>; deployedAt: number; code: string }>(),
    storageProviders: new Map<string, Record<string, unknown>>(),
    chains: new Map<string, unknown[]>(),
    nfts: [] as Array<{ tokenId: string; contentRef: string; meta: Record<string, unknown> }>,
    known: true,
    balance: 0,
    getAccountByPub(pub: string) { return [...this.accounts.values()].find(a => a.pub === pub); },
    knowsAccountBalance() { return this.known; },
    getAccountBalance() { return this.balance; },
    getAccountChain(pub: string) { return this.chains.get(pub) ?? []; },
    getNftsOwnedBy() { return this.nfts; },
    pendingNfts: [] as Array<{ tokenId: string }>,
    getPendingNftsForAccount() { return this.pendingNfts; },
    getBlockStatus() { return 'final'; },
    getBlock() { return undefined; },
  };
  return { node: { ledger }, appState: { localAccounts: [] as Array<{ pub: string; username: string }> } };
});
vi.mock('./state', () => fake);

type Row = Parameters<typeof renderExplorerRow>[0];

const PUB = 'cd'.repeat(32);
beforeEach(() => {
  const l = fake.node.ledger;
  l.accounts.clear(); l.contracts.clear(); l.storageProviders.clear(); l.chains.clear();
  l.nfts = []; l.pendingNfts = []; l.known = true; l.balance = 0;
});

describe('renderExplorerRow — block fields are network data', () => {
  const block = (over: Record<string, unknown>) => ({
    hash: 'ab'.repeat(32), type: 'send', accountId: PUB, timestamp: 0, ...over,
  }) as unknown as Row;

  it('a send to a hostile recipient renders it as escaped text inside data-pub, not markup', () => {
    const html = renderExplorerRow(block({ recipient: HOSTILE.attrBreak, amount: 1500n }));
    expect(html).not.toContain(HOSTILE.attrBreak);
    expect(html).toContain('1.5');
  });

  it('a receive shows the sender snapshot name escaped', () => {
    const html = renderExplorerRow(block({ type: 'receive', senderName: HOSTILE.tag, amount: 1000n }));
    expect(hasInjectedMarkup(html)).toBe(false);
  });

  it('an unknown block type is escaped in the badge', () => {
    expect(hasInjectedMarkup(renderExplorerRow(block({ type: HOSTILE.tag })))).toBe(false);
  });

  it('a storage deregister with a markup capacity renders "-"', () => {
    const html = renderExplorerRow(block({ type: 'storage-deregister', storage: { capacityGB: HOSTILE.tag } }));
    expect(hasInjectedMarkup(html)).toBe(false);
  });

  it('legacy contract-call args are escaped (they were interpolated raw)', () => {
    fake.node.ledger.contracts.set('c1', { name: 'Tok', owner: PUB, state: { symbol: 'T', balances: {} }, deployedAt: 0, code: '' });
    const html = renderExplorerRow(block({ type: 'call', contractData: JSON.stringify({ contractId: 'c1', method: 'transfer', args: ['x', HOSTILE.tag] }) }));
    expect(hasInjectedMarkup(html)).toBe(false);
    fake.node.ledger.contracts.set('c2', { name: 'Nft', owner: PUB, state: { tokens: {} }, deployedAt: 0, code: '' });
    const nft = renderExplorerRow(block({ type: 'call', contractData: JSON.stringify({ contractId: 'c2', method: 'transfer', args: [HOSTILE.tag, 'y'] }) }));
    expect(hasInjectedMarkup(nft)).toBe(false);
  });

  it('the copy buttons copy the exact hash and account and run nothing', () => {
    const { calls, globals } = callRecorder('writeText');
    const html = renderExplorerRow(block({ accountId: HOSTILE.jsBreak }));
    for (const h of handlersOf(html)) runHandler(h, { navigator: { clipboard: { writeText: globals.writeText } } });
    expect(calls.map(c => c.args[0])).toEqual(['ab'.repeat(32), HOSTILE.jsBreak]);
  });
});

describe('accountDetailHtml', () => {
  it('a balance we cannot know is "—", never "0 UNIT" (SCREENING.md §5)', () => {
    fake.node.ledger.known = false;
    const html = accountDetailHtml(PUB);
    expect(html).toContain('&mdash;');
    expect(html).not.toContain('0 UNIT');
    fake.node.ledger.known = true;
    expect(accountDetailHtml(PUB)).toContain('0 UNIT');
  });

  it('escapes NFT names, metadata keys/values and content refs', () => {
    fake.node.ledger.nfts = [{ tokenId: HOSTILE.attrBreak, contentRef: HOSTILE.jsUrl, meta: { name: HOSTILE.tag, [HOSTILE.tag]: HOSTILE.attrBreak } }];
    const html = accountDetailHtml(PUB);
    expect(hasInjectedMarkup(html)).toBe(false);
    expect(html).not.toContain(HOSTILE.attrBreak);
    expect(html).not.toMatch(/href="javascript:/);
  });

  it('a received NFT whose transfer is not shown is listed as not owned, its id escaped (D24)', () => {
    fake.node.ledger.pendingNfts = [{ tokenId: HOSTILE.attrBreak }];
    const html = accountDetailHtml(PUB);
    expect(html).toContain('so not owned');
    expect(html).not.toContain(HOSTILE.attrBreak);
  });

  it('escapes the username and a hostile generation value', () => {
    fake.node.ledger.accounts.set(PUB, { pub: PUB, username: HOSTILE.tag, generation: HOSTILE.tag } as never);
    expect(hasInjectedMarkup(accountDetailHtml(PUB))).toBe(false);
  });

  it('a discovered provider with markup fields shows "—" instead of injecting', () => {
    fake.node.ledger.storageProviders.set(PUB, { capacityGB: HOSTILE.tag, score: 'x', avgLatencyMs: HOSTILE.tag });
    const html = accountDetailHtml(PUB);
    expect(hasInjectedMarkup(html)).toBe(false);
    expect(html).toContain('Storage Provider');
  });

  it('renders a real provider’s figures', () => {
    fake.node.ledger.storageProviders.set(PUB, { capacityGB: 5, score: 0.5, avgLatencyMs: 12 });
    const html = accountDetailHtml(PUB);
    expect(html).toContain('5 GB');
    expect(html).toContain('0.50');
    expect(html).toContain('12 ms');
  });
});

describe('archive-block fields (explorer search, network fallback)', () => {
  it('balance: "—" for missing/garbled, never "NaN UNIT"', () => {
    for (const v of [undefined, null, 'abc', '', NaN, -1, {}]) expect(unitOrDash(v)).toBe('&mdash;');
    expect(unitOrDash('1500')).toBe('1.5 UNIT');
    expect(unitOrDash(1500)).toBe('1.5 UNIT');
    expect(unitOrDash(1500n)).toBe('1.5 UNIT');
    expect(unitOrDash(0)).toBe('0 UNIT');
  });
  it('index/shard: "—" rather than "NaN"', () => {
    expect(numOrDash(undefined)).toBe('&mdash;');
    expect(numOrDash('x')).toBe('&mdash;');
    expect(numOrDash(HOSTILE.tag)).toBe('&mdash;');
    expect(numOrDash('7')).toBe('7');
    expect(numOrDash(0)).toBe('0');
  });
});
