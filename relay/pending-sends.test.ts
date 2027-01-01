import './test-data-dir.js';
import { describe, expect, it } from 'vitest';
import type { Block } from '../src/engine/core/block.js';
import { encodeBlock } from '../src/engine/core/block.js';
import { blockToBase64 } from '../src/engine/core/block-codec.js';
import { generateKeyPair } from '../src/engine/core/keys.js';
import { testIdentity } from '../src/engine/core/test-identity.js';
import { testLedger } from '../src/ledger/test-ledger.js';
import { fetchHeadProof, fetchPendingSends, fetchTakenSends, SENDS_NAMED_MAX } from '../src/network/account-resolver.js';
import { buildHeadProof, findClaims, findPendingSends, MAX_PENDING_SENDS, MAX_SENDS_NAMED } from './block-queries.js';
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

describe('a sender asks which of its payments were taken', () => {
  const world = async () => {
    const ledger = testLedger(), ann = generateKeyPair(), bob = generateKeyPair(), eve = generateKeyPair(), s = new EngineRowStore(() => true);
    for (const [k, nid] of [[ann, 'a'], [bob, 'b'], [eve, 'e']] as const) {
      await ledger.openAccount(k.pub, k, testIdentity(k.pub, `nid-${nid}`));
      ledger.registerAccount({ pub: k.pub, username: nid, balance: 0, nonce: 0, createdAt: 1, faceMapHash: '' });
    }
    return { ledger, ann, bob, eve, s };
  };
  const row = (b: Block) => ({ hash: b.hash, accountId: b.accountId, index: b.index, shard: b.shard, network: NET, block: encodeBlock(b), type: b.type, recipient: b.recipient, sourceHash: b.sourceHash });
  const asked = (claims: string[]) => ((async () => ({ ok: true, json: async () => ({ claims }) })) as unknown as typeof fetch);

  it('its own receipt is shown for one taken, nothing for one that waits, and the sender stops listing it', async () => {
    const { ledger, ann, bob, s } = await world();
    const [taken, waits] = [(await ledger.createSend(ann.pub, bob.pub, 5, ann)).block!, (await ledger.createSend(ann.pub, bob.pub, 7, ann)).block!];
    const got = (await ledger.createReceive(bob.pub, taken!.hash, bob)).block!;
    for (const b of [taken!, waits!, got]) s.put(row(b));
    const claims = findClaims(s, NET, [taken!.hash, waits!.hash, 'unknown']);
    expect(claims).toHaveLength(1);
    expect(await fetchTakenSends(['a', 'b'], [taken!, waits!], NET, asked(claims))).toEqual(new Set([taken!.hash]));

    // The sender's own ledger, which never saw bob's receive.
    const own = testLedger();
    for (const b of ledger.getAccountChain(ann.pub)) own.addBlock(b);
    expect(own.ownUnclaimedSends(ann.pub).map(b => b.hash)).toEqual([taken!.hash, waits!.hash]);
    own.shownTaken.add(taken!.hash);
    expect(own.ownUnclaimedSends(ann.pub).map(b => b.hash)).toEqual([waits!.hash]);
  });

  it('a relay cannot pass off another person\'s receive, another payment\'s, an altered one, or rubbish', async () => {
    const { ledger, ann, bob, eve } = await world();
    const asks = (await ledger.createSend(ann.pub, bob.pub, 5, ann)).block!, other = (await ledger.createSend(ann.pub, bob.pub, 6, ann)).block!, toEve = (await ledger.createSend(ann.pub, eve.pub, 5, ann)).block!;
    const ofOther = (await ledger.createReceive(bob.pub, other.hash, bob)).block!, eves = (await ledger.createReceive(eve.pub, toEve.hash, eve)).block!;
    const lies = [ofOther, eves, { ...ofOther, sourceHash: asks.hash }, { ...eves, sourceHash: asks.hash, accountId: bob.pub }, asks].map(b => blockToBase64(b as Block));
    expect(await fetchTakenSends(['a'], [asks], NET, asked([...lies, 'rubbish']))).toEqual(new Set());
    expect(await fetchTakenSends(['a'], [other], NET, asked(lies))).toEqual(new Set([other.hash]));   // the honest one among them counts
  });

  it('names no more than a relay answers, and an account nobody paid asks nothing', async () => {
    const s = store(), sends = Array.from({ length: 60 }, () => put(s, 'alice', 'send', { recipient: ME }));
    for (const h of sends) put(s, ME, 'receive', { sourceHash: h });
    expect(findClaims(s, NET, sends)).toHaveLength(MAX_SENDS_NAMED);
    let urls = 0;
    await fetchTakenSends(['a'], [], NET, (async () => { urls++; }) as unknown as typeof fetch);
    expect(urls).toBe(0);
  });
});
