import { describe, it, expect } from 'vitest';
import { all, mint, nftReceive, nftSend, open, pub } from '../../ledger/test-chains';
import { checkpointDue, checkpointBeforeSend, custodyIsShown, fetchCosignatures, CHECKPOINT_SOFT_BLOCKS } from './checkpoints';
import { testLedger } from '../../ledger/test-ledger';
import { generateKeyPair } from '../../engine/core/keys';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt, TEST_ATTESTERS } from '../../engine/core/test-identity';
import { cosign, encodeStatement, type CheckpointStatement } from '../../engine/core/checkpoint';
import { bytesToBase64 } from '../../engine/core/block-codec';
import type { Block } from '../../engine/core/block';

async function account() {
  const l = testLedger();
  const keys = generateKeyPair();
  const c = deriveCommitment('a#0', keys.pub);
  await l.openAccount(keys.pub, keys, { nullifier: 'a#0', attestations: attestAt(keys.pub, c) });
  return { l, keys, pub: keys.pub };
}

/** A fake relay set: each base answers with `answer(base)` (statement, signer) or fails. */
function relays(answers: Record<string, { statement: CheckpointStatement; signer: typeof TEST_ATTESTERS[0] } | null>): typeof fetch {
  return (async (url: string) => {
    const base = Object.keys(answers).find(b => url.startsWith(b))!;
    const a = answers[base];
    if (!a) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({ statement: bytesToBase64(encodeStatement(a.statement)), cosig: cosign(a.statement, a.signer, Date.now()) }));
  }) as unknown as typeof fetch;
}

describe('when a checkpoint is due before a send', () => {
  const T = 1_766_000_000_000;
  const chain = (types: Block['type'][], balances: bigint[]) =>
    types.map((type, i) => ({ type, index: i, timestamp: T + i, balance: balances[i]!, accountId: 'x' } as Block));

  it('not at the anchor, nor for a send covered by the anchor\'s money', () => {
    expect(checkpointDue(chain(['open'], [1000n]), 10n, T, 1e12)).toBeUndefined();
    expect(checkpointDue(chain(['open', 'send'], [1000n, 900n]), 10n, T, 1e12)).toBeUndefined();
  });
  it('for a send that spends credit received since the anchor', () => {
    const c = chain(['open', 'send', 'receive'], [1000n, 100n, 600n]);
    expect(checkpointDue(c, 50n, T, 1e12)).toBeUndefined();     // 550 ≥ 500 received
    expect(checkpointDue(c, 150n, T, 1e12)).toBe('backing');
  });
  it('in a new period by the account\'s own clock, and past the soft length', () => {
    expect(checkpointDue(chain(['open', 'send'], [1000n, 900n]), 1n, T + 5000, 1000)).toBe('period');
    const long = chain(['open', ...Array<Block['type']>(CHECKPOINT_SOFT_BLOCKS).fill('update')], Array(CHECKPOINT_SOFT_BLOCKS + 1).fill(1000n));
    expect(checkpointDue(long, 1n, T, 1e12)).toBe('length');
  });
});

describe('gathering cosignatures', () => {
  it('combines distinct signers of the SAME statement; a dissenting relay is not mixed in', async () => {
    const { l, pub, keys } = await account();
    const st = l.checkpointStatement(pub)!;
    const [a, b] = TEST_ATTESTERS;
    const same = await fetchCosignatures(['http://r1', 'http://r2'], keys, 0, st.throughHash, 'testnet',
      relays({ 'http://r1': { statement: st, signer: a! }, 'http://r2': { statement: st, signer: b! } }));
    expect(same!.cosigs.map(c => c.signer).sort()).toEqual([a!.pub, b!.pub].sort());
    const split = await fetchCosignatures(['http://r1', 'http://r2'], keys, 0, st.throughHash, 'testnet',
      relays({ 'http://r1': { statement: st, signer: a! }, 'http://r2': { statement: { ...st, pending: 5n }, signer: b! } }));
    expect(split!.cosigs.length).toBe(1);
  });

  it('writes the checkpoint when due and the cosigners agree; refuses (and writes nothing) when one is missing', async () => {
    const { l, pub, keys } = await account();
    // Make a checkpoint due by period: the clock reads two years after the open.
    const later = Date.now() + 2 * 366 * 24 * 3600_000;
    const st = l.checkpointStatement(pub)!;
    const [a, b] = TEST_ATTESTERS;
    await l.createUpdate(pub, { bio: 'x' }, keys);   // give the anchor (open) a successor so a checkpoint has something to cover
    const st2 = l.checkpointStatement(pub)!;
    expect(st2.throughIndex).toBe(1);
    const one = await checkpointBeforeSend(l, ['http://r1'], pub, keys, 1n, later,
      relays({ 'http://r1': { statement: st2, signer: a! } }));
    expect(one.error).toMatch(/1\/2/);
    expect(l.getAccountHead(pub)!.index).toBe(1);
    // Cosigned at the relays' "now"; the author's clock is clamped into their window.
    const both = await checkpointBeforeSend(l, ['http://r1', 'http://r2'], pub, keys, 1n, later,
      relays({ 'http://r1': { statement: st2, signer: a! }, 'http://r2': { statement: st2, signer: b! } }));
    expect(both.reason).toBe('period');
    expect(both.block?.type).toBe('checkpoint');
    expect(st.seq).toBe(1);
  });
});

describe('an NFT sent on needs its custody cosigned first (D24)', () => {
  it('a minted token goes at once; a received one waits for a checkpoint that names it', async () => {
    const [a, b] = TEST_ATTESTERS;
    const alice = open(), bob = open();
    const t = mint(alice).tokenId!;
    const own = mint(bob).tokenId!;
    nftReceive(bob, t, nftSend(alice, bob, t).hash);
    const l = testLedger();
    l.replayPersisted(all(alice, bob));
    expect([custodyIsShown(l.getAccountChain(pub(bob)), own), custodyIsShown(l.getAccountChain(pub(bob)), t)]).toEqual([true, false]);
    const go = (statement: CheckpointStatement, tokenId: string) => checkpointBeforeSend(l, ['http://r1', 'http://r2'], pub(bob), bob.keys, 0n, Date.now(),
      relays({ 'http://r1': { statement, signer: a! }, 'http://r2': { statement, signer: b! } }), tokenId);
    expect(await go(l.checkpointStatement(pub(bob))!, own)).toEqual({});
    // Cosigners that never saw alice's chain list the receive: a checkpoint would not help, so none is written.
    const blind = testLedger();
    blind.replayPersisted(bob.blocks);
    expect(await go(blind.checkpointStatement(pub(bob))!, t)).toMatchObject({ reason: 'custody', error: expect.stringMatching(/not seen/) });
    expect(l.getAccountHead(pub(bob))!.type).toBe('nft-receive');
    const done = await go(l.checkpointStatement(pub(bob))!, t);
    expect(done).toMatchObject({ reason: 'custody', block: { type: 'checkpoint' } });
    expect(custodyIsShown(l.getAccountChain(pub(bob)), t)).toBe(true);
    expect(await go(l.checkpointStatement(pub(bob))!, t)).toEqual({});
  });
});
