import { describe, it, expect } from 'vitest';
import { all, mint, nftReceive, nftSend, open, pub } from '../../ledger/test-chains';
import { checkpointDue, checkpointBeforeSend, checkpointForStorage, MIN_COLLECT_MILLI, custodyIsShown, fetchCosignatures, CHECKPOINT_SOFT_BLOCKS, untilSeen } from './checkpoints';
import { testLedger } from '../../ledger/test-ledger';
import { generateKeyPair } from '../../engine/core/keys';
import { deriveCommitment } from '../../engine/core/identity';
import { attestAt, TEST_ATTESTERS } from '../../engine/core/test-identity';
import { cosign, encodeStatement, type CheckpointStatement } from '../../engine/core/checkpoint';
import { bytesToBase64 } from '../../engine/core/block-codec';
import type { Block } from '../../engine/core/block';
import { COLLECT_PERIODS, dayFee, payPeriodOf } from '../../engine/content/escrow';
import { dayOf } from '../../engine/content/checker-draw';
import { GB_BYTES } from '../../engine/content/storage-price';
import type { LockWish } from '../../engine/core/storage-lock';

/** In ten copies. */
const GB = 10 * GB_BYTES;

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

describe('money spent the moment it came', () => {
  it('a relay that has not read our last block yet is told from one that refuses or is away', async () => {
    const { l, pub, keys } = await account(), later = Date.now() + 2 * 366 * 24 * 3600_000;
    await l.createUpdate(pub, { bio: 'x' }, keys);
    const st = l.checkpointStatement(pub)!, ask = (f: typeof fetch) => checkpointBeforeSend(l, ['http://r1', 'http://r2'], pub, keys, 1n, later, f);
    expect(await ask(relays({ 'http://r1': null, 'http://r2': null }))).toMatchObject({ error: 'no cosigner answered', behind: true });
    expect(await ask(relays({ 'http://r1': { statement: st, signer: TEST_ATTESTERS[0]! }, 'http://r2': null }))).toMatchObject({ error: expect.stringMatching(/1\/2/), behind: true });
    expect(await ask((async () => new Response('{}', { status: 409 })) as unknown as typeof fetch)).toMatchObject({ behind: false });
    expect(await ask((async () => { throw new Error('away'); }) as unknown as typeof fetch)).toMatchObject({ behind: false });
  });

  it('waits for the relays and asks again, twice at most, and only for the checkpoint its payment needs', async () => {
    const run = async (answers: { behind?: boolean; reason?: string }[]) => {
      let waits = 0, asked = 0;
      const last = await untilSeen(async () => ({ r: answers[Math.min(asked++, answers.length - 1)]! }), async () => { waits++; });
      return [asked, waits, last!.r] as const;
    };
    const behind = { behind: true, reason: 'backing' }, done = { reason: 'backing' };
    expect(await run([behind, done])).toEqual([2, 1, done]);
    expect(await run([behind])).toEqual([3, 2, behind]);
    for (const other of [done, {}, { behind: false, reason: 'backing' }, { behind: true, reason: 'period' }]) expect(await run([other])).toEqual([1, 0, other]);
    expect(await untilSeen(async () => undefined)).toBeUndefined();   // our own gate is shut: nothing to wait for
  });
});

describe('pay for storing comes in with a checkpoint', () => {
  const period = payPeriodOf(dayOf(Date.now()));
  /** Both relays, paying `paid`; `asked`: how often they were asked for a checkpoint. */
  async function paying(paid: bigint) {
    const { l, pub, keys } = await account(), asked: LockWish[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { locked?: string; reserved?: number }, wish = body.locked === undefined ? undefined : { locked: BigInt(body.locked), reserved: body.reserved! };
      asked.push(wish ?? { reserved: 0, locked: 0n });
      const s = l.checkpointStatement(pub, undefined, undefined, Date.now(), { wish, paid: { paid, paidThrough: period - 1 } })!;
      return new Response(JSON.stringify({ statement: bytesToBase64(encodeStatement(s)), cosig: cosign(s, TEST_ATTESTERS[url.startsWith('http://r1') ? 0 : 1]!, Date.now()) }));
    }) as unknown as typeof fetch;
    return { l, pub, keys, asked, fetchFn, bases: ['http://r1', 'http://r2'], balance: () => BigInt(l.getAccountBalance(pub)) };
  }
  const never = async () => { throw new Error('asked'); };

  it('before a payment that needs it, and only then', async () => {
    const w = await paying(500n), had = w.balance(), send = (amount: bigint, pay: () => Promise<{ amount: bigint; oldest: number } | undefined>) =>
      checkpointBeforeSend(w.l, w.bases, w.pub, w.keys, amount, Date.now(), w.fetchFn, undefined, pay);
    expect(await send(had, never)).toEqual({});
    expect(await send(had + 501n, async () => ({ amount: 500n, oldest: period - 1 }))).toEqual({});
    expect(await send(had + 1n, async () => undefined)).toEqual({});
    expect(w.asked).toEqual([]);
    expect(await send(had + 500n, async () => ({ amount: 500n, oldest: period - 1 }))).toMatchObject({ reason: 'pay', block: { type: 'checkpoint' } });
    expect(w.balance()).toBe(had + 500n);
  });

  it('on its own only when it is about to expire and worth a block; another device of the account waits a period longer', async () => {
    const w = await paying(500n), look = (age: number, mine: boolean, amount = 500n) =>
      checkpointForStorage(w.l, w.bases, w.pub, w.keys, Date.now(), w.fetchFn, mine, async () => ({ amount, oldest: period - age }));
    expect(await look(COLLECT_PERIODS - 3, true)).toEqual({});
    expect(await look(COLLECT_PERIODS - 2, false)).toEqual({});
    expect(await look(COLLECT_PERIODS, true, MIN_COLLECT_MILLI - 1n)).toEqual({});
    expect(w.asked).toEqual([]);
    expect(await look(COLLECT_PERIODS - 2, true)).toMatchObject({ reason: 'pay', block: { type: 'checkpoint' } });
    const other = await paying(500n);
    expect(await checkpointForStorage(other.l, other.bases, other.pub, other.keys, Date.now(), other.fetchFn, false, async () => ({ amount: 500n, oldest: period - COLLECT_PERIODS + 1 }))).toMatchObject({ reason: 'pay' });
  });

  it('pays the storage fee in the same block when there is nothing else to pay it with', async () => {
    const fee = dayFee(31 * GB), w = await paying(60n * fee);
    await w.l.createStorageCommit(w.pub, w.keys, { publishRoot: 'ab'.repeat(32), fileCount: 1, storedBytes: 31 * GB });
    const to = generateKeyPair();
    w.l.registerAccount({ pub: to.pub, username: 'b' } as Parameters<typeof w.l.registerAccount>[0]);
    expect((await w.l.createSend(w.pub, to.pub, Number(w.balance()), w.keys)).error).toBeUndefined();
    expect(w.balance()).toBe(0n);
    const go = (pay?: () => Promise<{ amount: bigint; oldest: number } | undefined>) => checkpointForStorage(w.l, w.bases, w.pub, w.keys, Date.now(), w.fetchFn, true, pay);
    expect(await go()).toEqual({});
    expect(await go(async () => ({ amount: 60n * fee, oldest: period - 1 }))).toMatchObject({ reason: 'storage', block: { type: 'checkpoint' } });
    // Whole days, with room for a quarter more than is stored; less than a day's fee is left over.
    const day = dayFee(39 * GB), days = (60n * fee) / day;
    expect(w.asked[0]).toEqual({ reserved: 39 * GB, locked: days * day });
    expect(w.balance()).toBe(60n * fee - days * day);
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
