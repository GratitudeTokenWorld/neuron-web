import './test-data-dir.js';
import { describe, expect, it } from 'vitest';
import type { Block } from '../src/engine/core/block.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { testIdentity } from '../src/engine/core/test-identity.js';
import { testLedger } from '../src/ledger/test-ledger.js';
import { fetchHeadProof, fetchPendingSends, SENDS_NAMED_MAX } from '../src/network/account-resolver.js';
import { buildHeadProof, findPendingSends, MAX_PENDING_SENDS, MAX_SENDS_NAMED } from './block-queries.js';
import { EngineRowStore } from './engine-row-store.js';

/** Who is owed what, as relays say it (S5): bounded, and no sender's flood hides another's payment. */
const NET = 'testnet', ME = 'me';
const store = () => new EngineRowStore(() => true);
let n = 0;
const put = (s: EngineRowStore, accountId: string, type: string, o: { recipient?: string; sourceHash?: string } = {}) => {
  const hash = `h${n++}`;
  s.put({ hash, accountId, index: n, shard: 0, network: NET, block: new Uint8Array(), type, ...o });
  return hash;
};
const hashes = (s: EngineRowStore, o?: Parameters<typeof findPendingSends>[3]) => findPendingSends(s, NET, ME, o).sends.map(x => x.blockHash);

describe('what a relay lists as unclaimed', () => {
  it('a claimed payment is listed no more, whichever block came first; claimed by a stranger it stays', () => {
    const s = store(), a = put(s, 'alice', 'send', { recipient: ME }), b = put(s, 'alice', 'nft-send', { recipient: ME });
    put(s, 'mallory', 'receive', { sourceHash: a });
    expect(hashes(s)).toEqual([a, b]);
    put(s, ME, 'receive', { sourceHash: a }); put(s, ME, 'nft-receive', { sourceHash: b });
    const early = `h${n + 1}`;
    put(s, ME, 'receive', { sourceHash: early });
    expect(put(s, 'bob', 'send', { recipient: ME })).toBe(early);
    expect(hashes(s)).toEqual([]);
    expect(s.hasInbound(NET, ME)).toBe(true);
  });

  it('one person with thousands of payments, on all their devices, leaves room for everybody else\'s', () => {
    const s = store();
    for (let i = 0; i < 3_000; i++) put(s, `flood-${i % 17}`, 'send', { recipient: ME });
    const real = Array.from({ length: 50 }, (_, i) => put(s, `friend-${i % 25}`, 'send', { recipient: ME }));
    const rootOf = (p: string) => p.startsWith('flood') ? 'flood' : p, got = hashes(s, { rootOf });
    expect(got).toHaveLength(MAX_PENDING_SENDS);
    expect(real.filter(h => !got.includes(h))).toEqual([]);
    // Alone, the same sender may fill the whole answer: nobody waits for room nobody else uses.
    expect(hashes(s, { max: 2_000 })).toHaveLength(2_000);
  });

  it('with more people than room, everybody is listed in time; what is closed takes no room', () => {
    const s = store(), all = Array.from({ length: 60 }, (_, i) => put(s, `p${i}`, 'send', { recipient: ME })), seen = new Set<string>();
    for (let i = 0; i < 400 && seen.size < 60; i++) for (const h of hashes(s, { max: 5 })) seen.add(h);
    expect(seen.size).toBe(60);
    expect(hashes(s, { max: 60, closed: h => h !== all[7] })).toEqual([all[7]]);
  });

  it('names only the asker\'s own, and no more than it may be asked', () => {
    const s = store(), mine = Array.from({ length: 70 }, () => put(s, 'alice', 'send', { recipient: ME })), theirs = put(s, 'alice', 'send', { recipient: 'bob' });
    for (const h of mine) put(s, ME, 'receive', { sourceHash: h });
    expect(hashes(s, { named: [theirs, 'nothing', mine[3]!] })).toEqual([mine[3]]);
    expect(hashes(s, { named: [mine[3]!], closed: () => true })).toEqual([]);
    expect(hashes(s, { named: mine })).toHaveLength(MAX_SENDS_NAMED);
    expect(SENDS_NAMED_MAX).toBe(MAX_SENDS_NAMED);
  });
});

it('a recovered device has the payments it claimed long ago shown again, through the relay\'s own answers', async () => {
  const s = store(), here = testLedger(), alice = generateKeyPair(), bob = generateKeyPair(), blocks: Block[] = [];
  const keep = (b: Block | undefined) => {
    blocks.push(b!);
    s.put({ hash: b!.hash, accountId: b!.accountId, index: b!.index, shard: b!.shard, network: NET, block: encodeBlock(b!), type: b!.type, recipient: b!.recipient, sourceHash: b!.sourceHash });
    return b!;
  };
  keep(await here.openAccount(alice.pub, alice, testIdentity(alice.pub, 'a'))); keep(await here.openAccount(bob.pub, bob, testIdentity(bob.pub, 'b')));
  here.registerAccount({ pub: bob.pub, username: 'bob', balance: 0, nonce: 0, createdAt: 1, faceMapHash: '' } as never);
  const sent = (await here.createSend(alice.pub, bob.pub, 5_000, alice)).block!;
  here.addBlock(sent); keep(sent);
  const got = (await here.createReceive(bob.pub, sent.hash, bob)).block!;
  here.addBlock(got); keep(got);
  const full = here.getAccountBalance(bob.pub);

  const fresh = testLedger();
  for (const b of blocks.filter(x => x.accountId === bob.pub)) expect(fresh.addBlock(b).success).toBe(true);
  expect(fresh.unshownClaims(bob.pub)).toEqual([sent.hash]);
  const relay = (async (url: string) => {
    const u = new URL(url), q = u.searchParams;
    if (u.pathname === '/pending-sends') return new Response(JSON.stringify(findPendingSends(s, NET, q.get('pub')!, { named: q.getAll('of') })));
    const p = buildHeadProof(s, NET, q.get('pub')!, q.get('send')!);
    return new Response(JSON.stringify(p.ok ? p.body : p), { status: p.ok ? 200 : 404 });
  }) as typeof fetch;
  expect((await fetchPendingSends(['http://r'], bob.pub, NET, relay)).sends).toEqual([]);          // claimed: not listed by itself
  const { sends } = await fetchPendingSends(['http://r'], bob.pub, NET, relay, undefined, fresh.unshownClaims(bob.pub));
  expect(sends).toMatchObject([{ sender: alice.pub, blockHash: sent.hash }]);
  const proof = await fetchHeadProof(['http://r'], alice.pub, sent.hash, NET, relay);
  expect(fresh.registerVerifiedSend(proof!, bob.pub)).toEqual({ ok: true });
  expect([fresh.unshownClaims(bob.pub), fresh.getAccountBalance(bob.pub)]).toEqual([[], full]);
});
